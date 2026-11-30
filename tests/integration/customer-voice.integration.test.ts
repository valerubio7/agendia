import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createRuntimePools, tenantContext } from "@agendia/db";
import type { AiProvider, ToolConversationProvider } from "@agendia/domain";
import { PostgresInboundHandler, type InboundWhatsAppEvent } from "../../apps/whatsapp-manager/src/inbound.ts";
import { PostgresWhatsAppManager } from "../../apps/whatsapp-manager/src/connection.ts";
import { PostgresOutboundDispatcher } from "../../apps/whatsapp-manager/src/outbound.ts";
import { PostgresAiJobProcessor } from "../../apps/message-worker/src/jobs/ai-job.ts";
import { applyPostgresMigrations, startTestPostgres, type TestPostgres } from "../support/postgres.ts";

let db: TestPostgres, pools: ReturnType<typeof createRuntimePools>;
beforeAll(async () => {
  db = await startTestPostgres();
  await applyPostgresMigrations(db.sql, join(import.meta.dir, "../../packages/db/migrations"));
  pools = createRuntimePools(db.container.getConnectionUri());
}, 120_000);
afterAll(async () => {
  await pools?.end();
  await db?.stop();
});

const reply = "No pude entender tu nota de voz. ¿Podés reenviarla o escribir tu consulta?";
const transcript = "Quiero un turno el martes";
const bytes = new Uint8Array([7, 8, 9]);
async function setup(agent = true, status = "active", state = "CONNECTED") {
  const business = randomUUID(), connection = randomUUID(), session = randomUUID(), ownership = randomUUID();
  await db.sql`insert into businesses(id,name,status) values(${business},'Voice test','active')`;
  await db.sql`insert into agent_configs(business_id,active) values(${business},${agent})`;
  await db.sql`insert into whatsapp_connections(id,business_id,session_public_id,state,owner_id,ownership_token)
    values(${connection},${business},${session},${state},'voice-test',${ownership})`;
  if (status !== "active") await db.sql`update businesses set status=${status} where id=${business}`;
  const event = (overrides: Partial<InboundWhatsAppEvent> = {}) => ({
    sessionPublicId: session, providerMessageId: randomUUID(), remoteJid: "54911@s.whatsapp.net",
    chatType: "individual", fromMe: false, kind: "audio", text: null, receivedAt: Date.now(),
    ...overrides,
  } satisfies InboundWhatsAppEvent);
  const messages = async () => [...await db.sql`select provider_message_id,sequence::int,direction,raw_text from messages where business_id=${business} order by sequence`];
  const jobs = () => db.sql<{ payload: { messageId: string } }[]>`select payload from outbox_events where business_id=${business} and topic='ai.generate'`;
  async function due() {
    await db.sql`update conversations set reply_due_at=now()-interval '1 second' where business_id=${business}`;
  }
  return { business, connection, session, ownership, event, messages, jobs, due };
}
const mockAgent = (converse: ToolConversationProvider["converse"]): AiProvider & ToolConversationProvider => ({
  generate: async () => { throw new Error("Unexpected legacy generation"); }, converse,
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

test("voice checks session, business, agent, ownership and duplicate before touching media; text still follows it in order", async () => {
  const live = await setup(), inactive = await setup(false), suspended = await setup(true, "suspended"), disconnected = await setup(true, "active", "DISCONNECTED");
  let loads = 0, transcriptions = 0;
  const handler = new PostgresInboundHandler(pools, async (input: Uint8Array) => {
    expect(input).toEqual(bytes);
    transcriptions++;
    return transcript;
  });
  const loadVoice = async () => { loads++; return bytes; };
  expect(await handler.handle(live.event({ sessionPublicId: randomUUID(), loadVoice }))).toEqual({ outcome: "unknown_session" });
  expect(await handler.handle(disconnected.event({ loadVoice }), disconnected.ownership)).toEqual({ outcome: "unknown_session" });
  expect(await handler.handle(inactive.event({ loadVoice }), inactive.ownership)).toEqual({ outcome: "automation_inactive" });
  expect(await handler.handle(suspended.event({ loadVoice }), suspended.ownership)).toEqual({ outcome: "automation_inactive" });
  const voice = live.event({ loadVoice });
  expect(await handler.handle(voice, randomUUID())).toEqual({ outcome: "unknown_session" });
  expect(await handler.handle(live.event({ fromMe: true, loadVoice }), live.ownership)).toEqual({ outcome: "ignored_non_text" });
  expect(await handler.handle(live.event({ chatType: "group", loadVoice }), live.ownership)).toEqual({ outcome: "ignored_group" });
  expect(loads).toBe(0);
  expect(transcriptions).toBe(0);
  for (const tenant of [live, inactive, suspended, disconnected]) {
    expect(await tenant.messages()).toHaveLength(0);
    expect(await tenant.jobs()).toHaveLength(0);
  }

  expect(await handler.handle(voice, live.ownership)).toEqual({ outcome: "accepted", sequence: 1 });
  expect(await handler.handle(voice, live.ownership)).toEqual({ outcome: "duplicate" });
  expect(loads).toBe(1);
  expect(transcriptions).toBe(1);
  expect(await live.messages()).toEqual([{ provider_message_id: voice.providerMessageId, sequence: 1, direction: "inbound", raw_text: transcript }]);
  const [job] = await live.jobs();
  await live.due();
  let calls = 0;
  await new PostgresAiJobProcessor(pools, mockAgent(async input => {
    calls++;
    expect(JSON.stringify(input.messages)).toContain(transcript);
    return { message: { role: "assistant", content: '{"text":"¿A qué hora preferís?"}', toolCalls: [] }, providerId: "test", usageTokens: 1 };
  })).process({ businessId: live.business, messageId: job!.payload.messageId, correlationId: "voice-transcript" });
  expect(calls).toBe(1);
  expect([...await db.sql`select text from outbound_commands where business_id=${live.business}`]).toEqual([{ text: "¿A qué hora preferís?" }]);
  expect(await handler.handle(live.event({ kind: "text", text: "Por la tarde" }), live.ownership)).toEqual({ outcome: "accepted", sequence: 2 });
});

test("pending voice is not paid twice or used after newer text, manual reply or deactivation", async () => {
  for (const interruption of ["newer", "manual", "inactive"] as const) {
    const h = await setup(), downloading = deferred(), resume = deferred();
    let loads = 0, transcriptions = 0;
    const handler = new PostgresInboundHandler(pools, async () => { transcriptions++; return transcript; });
    const loadVoice = async () => { loads++; downloading.resolve(); await resume.promise; return bytes; };
    const voice = h.event({ loadVoice });
    const pending = handler.handle(voice, h.ownership);
    // Race the first outcome so a broken admission fails instead of hanging the test.
    expect(await Promise.race([pending, downloading.promise])).toBeUndefined();
    expect(await h.messages()).toEqual([{ provider_message_id: voice.providerMessageId, sequence: 1, direction: "inbound", raw_text: "" }]);
    expect(await h.jobs()).toHaveLength(0);
    try {
      expect(await handler.handle(voice, h.ownership)).toEqual({ outcome: "duplicate" });
      if (interruption === "inactive") await db.sql`update agent_configs set active=false where business_id=${h.business}`;
      else {
        const newer = h.event({ kind: "text", text: "Mensaje posterior", fromMe: interruption === "manual", receivedAt: voice.receivedAt + 1 });
        expect(await handler.handle(newer, h.ownership)).toEqual({ outcome: interruption === "manual" ? "accepted_business" : "accepted", sequence: 2 });
        expect(await handler.handle(h.event({ loadVoice, receivedAt: voice.receivedAt }), h.ownership)).toEqual({ outcome: "voice_superseded" });
      }
    } finally {
      resume.resolve();
      await pending;
    }
    expect(loads).toBe(1);
    expect(transcriptions).toBe(0);
    expect((await h.messages()).map(m => m.raw_text)).toEqual(interruption === "inactive" ? [""] : ["", "Mensaje posterior"]);
    expect(await h.jobs()).toHaveLength(interruption === "newer" ? 1 : 0);
  }
});

test("unowned PTT has no receipt and a current lease can process the same ID", async () => {
  const h = await setup();
  let loads = 0, transcriptions = 0;
  const handler = new PostgresInboundHandler(pools, async () => { transcriptions++; return transcript; });
  const voice = h.event({ loadVoice: async () => { loads++; return bytes; } });
  expect(await handler.handle(voice)).toEqual({ outcome: "unknown_session" });
  expect([loads, transcriptions]).toEqual([0, 0]);
  expect(await h.messages()).toEqual([]);
  expect(await h.jobs()).toHaveLength(0);
  expect(await handler.handle(voice, h.ownership)).toEqual({ outcome: "accepted", sequence: 1 });
  expect([loads, transcriptions]).toEqual([1, 1]);
});

test("a stale lease cannot claim an inactive voice event before the current socket sees it", async () => {
  const h = await setup(false);
  let loads = 0;
  const handler = new PostgresInboundHandler(pools, async () => transcript);
  const voice = h.event({ loadVoice: async () => { loads++; return bytes; } });
  expect(await handler.handle(voice, randomUUID())).toEqual({ outcome: "unknown_session" });
  expect(loads).toBe(0);
  expect(await h.messages()).toEqual([]);
  expect(await h.jobs()).toHaveLength(0);
  await db.sql`update agent_configs set active=true where business_id=${h.business}`;
  expect(await handler.handle(voice, h.ownership)).toEqual({ outcome: "accepted", sequence: 1 });
  expect(loads).toBe(1);
});

test.each([[false], [true]])("lease changes fence same-second voice behind customer/manual text (fromMe=%s)", async (fromMe) => {
  const h = await setup();
  const handler = new PostgresInboundHandler(pools, async () => transcript);
  const time = Math.floor(Date.now() / 1000) * 1000;
  const text = h.event({ kind: "text", text: "Consulta anterior", receivedAt: time, fromMe });
  expect(await handler.handle(text, h.ownership)).toEqual({ outcome: fromMe ? "accepted_business" : "accepted", sequence: 1 });

  const ownership = randomUUID();
  const context = tenantContext({ businessId: h.business, actorId: "voice-restart", role: "internal_worker", requestId: "voice-restart" });
  await pools.manager.run(context, r => r.takeOverWhatsApp(h.connection, "voice-restart", ownership, new Date()));
  let loads = 0;
  const loadVoice = async () => { loads++; return bytes; };
  const lateVoice = h.event({ receivedAt: time, loadVoice });
  expect(await handler.handle(lateVoice, ownership)).toEqual({ outcome: "voice_superseded" });
  expect(await handler.handle(lateVoice, ownership)).toEqual({ outcome: "voice_superseded" });
  expect(loads).toBe(0);
  expect(await h.messages()).toEqual([{
    provider_message_id: text.providerMessageId, sequence: 1, direction: fromMe ? "outbound" : "inbound", raw_text: text.text,
  }]);
  expect(await h.jobs()).toHaveLength(fromMe ? 0 : 1);

  const freshText = h.event({ kind: "text", text: "Consulta nueva", receivedAt: time });
  expect(await handler.handle(freshText, ownership)).toEqual({ outcome: "accepted", sequence: 2 });
  for (const sequence of [3, 4]) {
    const freshVoice = h.event({ receivedAt: freshText.receivedAt, loadVoice });
    expect(await handler.handle(freshVoice, ownership)).toEqual({ outcome: "accepted", sequence });
  }
  expect(loads).toBe(2);
  expect((await h.messages()).map(message => [message.sequence, message.raw_text])).toEqual([
    [1, text.text], [2, freshText.text], [3, transcript], [4, transcript],
  ]);
  expect(await h.jobs()).toHaveLength(fromMe ? 3 : 4);
});

test("a paid transcript is discarded if the source becomes ineligible before it returns", async () => {
  const h = await setup(), transcribing = deferred(), resume = deferred();
  const handler = new PostgresInboundHandler(pools, async () => { transcribing.resolve(); await resume.promise; return transcript; });
  const voice = h.event({ loadVoice: async () => bytes });
  const pending = handler.handle(voice, h.ownership);
  expect(await Promise.race([pending, transcribing.promise])).toBeUndefined();
  try {
    await db.sql`update agent_configs set active=false where business_id=${h.business}`;
  } finally {
    resume.resolve();
  }
  expect(await pending).toEqual({ outcome: "automation_inactive" });
  expect((await h.messages()).map(m => m.raw_text)).toEqual([""]);
  expect(await h.jobs()).toHaveLength(0);
});

test("unreadable voice and abandoned reservation ask for resend once, with no AI call or fabricated customer text", async () => {
  for (const interrupted of [false, true]) {
    const h = await setup(), downloading = deferred(), resume = deferred();
    const handler = new PostgresInboundHandler(pools, async () => null);
    const voice = h.event({ loadVoice: async () => { downloading.resolve(); if (interrupted) await resume.promise; return bytes; } });
    const pending = handler.handle(voice, h.ownership);
    let owner = "voice-test", tokens: string[] = [h.ownership];
    if (interrupted) {
      expect(await Promise.race([pending, downloading.promise])).toBeUndefined();
      const restarted = new PostgresInboundHandler(pools, async () => { throw new Error("Unexpected transcription on restart"); });
      owner = "voice-restart";
      let close!: () => void;
      const closed = new Promise<void>(resolve => { close = resolve; });
      const manager = new PostgresWhatsAppManager(pools, owner, () => ({
        connect: async (id, onEvent) => {
          if (id !== h.connection) throw new Error("Only restore the test connection");
          await onEvent({ type: "open", linkedNumber: "54911" });
          await onEvent({ type: "open", linkedNumber: "54911" });
          return { closed, close };
        },
      }), undefined, undefined, undefined, (session, ownership) => restarted.recoverVoice(session, ownership));
      try {
        await db.sql`update whatsapp_connections set state='LINK_REQUIRED' where id<>${h.connection}`;
        expect(await manager.restart()).toEqual([h.connection]);
        tokens = manager.ownershipTokens();
      } finally {
        // Release the in-flight callback only after restart reconciled the abandoned source.
        resume.resolve();
        await pending;
        await manager.stop();
        await db.sql`update whatsapp_connections set owner_id=${owner},ownership_token=${tokens[0]!} where id=${h.connection}`;
      }
    } else await pending;
    expect(await h.messages()).toEqual([{ provider_message_id: voice.providerMessageId, sequence: 1, direction: "inbound", raw_text: "" }]);
    const jobs = await h.jobs();
    expect(jobs).toHaveLength(1);
    await h.due();
    const worker = new PostgresAiJobProcessor(pools, mockAgent(async () => { throw new Error("Unexpected AI call"); }), 0);
    const job = { businessId: h.business, messageId: jobs[0]!.payload.messageId, correlationId: "voice-resend" };
    expect(await worker.planSummary(job)).toBeNull();
    await worker.process(job);
    await worker.process(job);
    const sent: { remoteJid: string; text: string }[] = [];
    const outbound = new PostgresOutboundDispatcher(pools, { send: async command => {
      sent.push({ remoteJid: command.remoteJid, text: command.text });
      return { outcome: "ack", providerMessageId: randomUUID() };
    } }, owner, () => tokens);
    expect(await outbound.dispatchNext()).toBe(true);
    expect(await outbound.dispatchNext()).toBe(false);
    expect(sent).toEqual([{ remoteJid: voice.remoteJid, text: reply }]);
  }
});
