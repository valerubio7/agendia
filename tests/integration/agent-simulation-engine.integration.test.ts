import { afterAll, beforeAll, expect, describe, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createRuntimePools, tenantContext } from "@agendia/db";
import { AGENT_SYSTEM_PROMPT, type ConversationSummarizer, type ConversationSummaryContent, type ConversationSummaryRequest,
  type ConversationToolCall, type ToolConversationProvider, type ToolConversationRequest } from "@agendia/domain";
import { AgentSimulation, postgresSimulationReads, type SimulationAgendaReads } from "../../apps/message-worker/src/agent/simulation.ts";
import { PostgresWhatsAppAgenda } from "../../apps/message-worker/src/agent/adapters/agenda.ts";
import type { AgentToolResult } from "../../apps/message-worker/src/agent/tools.ts";
import { receivedSenderEvidence } from "../../packages/domain/src/whatsapp/agenda.ts";
import { applyPostgresMigrations, startTestPostgres, type TestPostgres } from "../support/postgres.ts";

const day = "2035-04-02";
const start = `${day}T10:00:00-03:00`;
const busy = `${day}T11:00:00-03:00`;
const clock = () => "2035-04-01T08:00:00-03:00";
type Call = Omit<ConversationToolCall, "id">;
function chat(reads: SimulationAgendaReads, summarizer?: ConversationSummarizer) {
  let script: (request: ToolConversationRequest) => Call | string = () => { throw new Error("No script"); };
  let sequence = 0;
  const provider: ToolConversationProvider = { converse: async request => {
    const step = script(request);
    return { providerId: "simulation-test", usageTokens: 0, message: { role: "assistant",
      content: typeof step === "string" ? step : null,
      toolCalls: typeof step === "string" ? [] : [{ id: `call_${++sequence}`, ...step }] } };
  } };
  const simulation = new AgentSimulation(reads, provider, clock, summarizer);
  return (text: string, next: typeof script) => { script = next; return simulation.turn(text, randomUUID()); };
}
const call = (name: string, args: Call["arguments"] = {}): Call => ({ name, arguments: args });
const result = (request: ToolConversationRequest) => JSON.parse(request.messages.at(-1)!.content!);
const reply = (text: string | null) => JSON.stringify({ text });
const prepare = (serviceId: string, startsAt = start) => call("prepare_booking", { serviceId, startsAt });
const proposal = (request: ToolConversationRequest) => {
  const quote = result(request);
  expect(quote.status).toBe("prepared_quote");
  return JSON.stringify({ text: "Este es el horario propuesto.", presentedQuoteReference: quote.presentationReference });
};

const demoReads = (): SimulationAgendaReads => ({
  businessId: randomUUID(),
  loadContext: async () => ({ profile: { display_name: "Local simulado" }, agent: { style: "amable" } }),
  listServices: async () => [], listResources: async () => [], getResource: async () => null,
  getBusinessCalendar: async () => ({ weeklySchedule: null }), listBusinessClosures: async () => [],
  listAppointmentAvailability: async () => [],
});

test("simulation reuses the production prompt and exact final format; only committed history is visible", async () => {
  const reads = demoReads(), run = chat(reads);
  expect(await run("¿Cómo se llama?", req => {
    if (req.messages.at(-1)!.role !== "tool") {
      expect(req.messages[0]).toEqual({ role: "system", content: AGENT_SYSTEM_PROMPT });
      expect(req.messages.at(-1)).toEqual({ role: "user", content: "¿Cómo se llama?" });
      return call("read_business");
    }
    expect(result(req)).toMatchObject({ status: "data", data: { displayName: "Local simulado" } });
    return reply("  Se llama Local simulado.\n");
  })).toEqual({ text: "  Se llama Local simulado.\n" });
  await expect(run("mensaje fallido", () => '{"text":"oculto","kind":"reply"}')).rejects.toThrow();
  expect(await run("gracias", req => {
    expect(req.messages.slice(-3)).toEqual([
      { role: "user", content: "¿Cómo se llama?" },
      { role: "assistant", content: "  Se llama Local simulado.\n", toolCalls: [] },
      { role: "user", content: "gracias" },
    ]);
    return reply(null);
  })).toEqual({ text: null });
  expect(await chat(reads)("nueva conversación", req => {
    expect(JSON.stringify(req.messages)).not.toContain("¿Cómo se llama?");
    return reply("Hola.");
  })).toEqual({ text: "Hola." });
});

test("long chats carry a rolling production-format summary instead of losing early context", async () => {
  const requests: ConversationSummaryRequest[] = [];
  const initial: ConversationSummaryContent = { facts: ["Prefiere un turno después del trabajo."],
    requests: [], commitments: [], preferences: [], openItems: [] };
  const refreshed = { ...initial, openItems: ["Falta elegir la fecha."] };
  const summarizer: ConversationSummarizer = { summarize: async request => {
    requests.push(structuredClone(request));
    if (requests.length === 1) return initial;
    if (requests.length === 2) throw new Error("Summary provider unavailable");
    return refreshed;
  } };
  const reads = demoReads(), run = chat(reads, summarizer);
  const first = "Sólo puedo después del trabajo.";
  const large = "x".repeat(3100);
  const prior = [first, ...Array.from({ length: 10 }, (_, index) => `${index}: ${"detalle ".repeat(70)}`), large];
  for (const text of prior) await run(text, () => reply("Entiendo."));
  expect(requests).toHaveLength(0);

  expect(await run("¿Qué preferencia te dije?", req => {
    expect(JSON.parse(req.messages[1]!.content!).summary).toEqual(initial);
    expect(req.messages.slice(2)).toEqual([{ role: "user", content: "¿Qué preferencia te dije?" }]);
    return reply("Después del trabajo.");
  })).toEqual({ text: "Después del trabajo." });
  expect(requests[0]).toEqual({ prior: null, correlationId: expect.stringMatching(/^summary:.+:24$/),
    messages: prior.flatMap((text, index) => [
      { sequence: 2 * index + 1, role: "customer", text },
      { sequence: 2 * index + 2, role: "agent", text: "Entiendo." },
    ]) });

  await expect(run("mensaje fallido", req => {
    expect(JSON.parse(req.messages[1]!.content!).summary).toEqual(initial);
    expect(req.messages.slice(2)).toEqual([
      { role: "user", content: "¿Qué preferencia te dije?" },
      { role: "assistant", content: "Después del trabajo.", toolCalls: [] },
      { role: "user", content: "mensaje fallido" },
    ]);
    return '{"text":"inválido","kind":"reply"}';
  })).rejects.toThrow();
  await run("¿Y la fecha?", req => {
    expect(JSON.parse(req.messages[1]!.content!).summary).toEqual(refreshed);
    expect(req.messages.slice(2)).toEqual([{ role: "user", content: "¿Y la fecha?" }]);
    return reply("Falta elegirla.");
  });
  expect(requests.slice(1)).toEqual(Array.from({ length: 2 }, () => ({
    prior: initial, correlationId: requests[1]!.correlationId,
    messages: [{ sequence: 25, role: "customer", text: "¿Qué preferencia te dije?" },
      { sequence: 26, role: "agent", text: "Después del trabajo." }],
  })));
  await chat(reads, summarizer)("Nueva conversación", req => {
    expect(JSON.parse(req.messages[1]!.content!).summary).toBeNull();
    expect(req.messages.slice(2)).toEqual([{ role: "user", content: "Nueva conversación" }]);
    return reply(null);
  });
  expect(requests).toHaveLength(3);
});

describe("simulation on PostgreSQL", () => {
  let db: TestPostgres;
  let pools: ReturnType<typeof createRuntimePools>;
  beforeAll(async () => {
    db = await startTestPostgres();
    await applyPostgresMigrations(db.sql, join(import.meta.dir, "../../packages/db/migrations"));
    pools = createRuntimePools(db.container.getConnectionUri());
  }, 120_000);
  afterAll(async () => { await pools?.end(); await db?.stop(); });

  async function fixture() {
    const businessId = randomUUID(), serviceId = randomUUID(), resourceId = randomUUID();
    const schedule = db.sql.json(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i, [{ startMinute: 540, endMinute: 1080 }]])));
    await db.sql`insert into businesses(id,name) values(${businessId},'Simulation')`;
    await db.sql`insert into business_profiles(business_id,display_name) values(${businessId},'Simulation')`;
    await db.sql`insert into agent_configs(business_id,active) values(${businessId},true)`;
    await db.sql`insert into business_calendars(business_id,weekly_schedule) values(${businessId},${schedule})`;
    await db.sql`insert into services(id,business_id,name,duration_minutes,price_ars) values(${serviceId},${businessId},'Corte',30,1500)`;
    await db.sql`insert into resources(id,business_id,name,weekly_schedule) values(${resourceId},${businessId},'Ana',${schedule})`;
    await db.sql`insert into resource_services(business_id,resource_id,service_id) values(${businessId},${resourceId},${serviceId})`;
    const context = tenantContext({ businessId, actorId: "simulation-test", role: "internal_worker", requestId: randomUUID() });
    const reads = postgresSimulationReads(pools.worker, context);
    const saveReal = (startRaw: string) => pools.worker.run(context, repo => repo.createAppointment(businessId, {
      serviceId, resourceId, startRaw, newClient: { name: "Cliente real", phone: "+5491123456789" },
    }, { now: clock(), origin: "manual" }));
    const productionState = async () => ({
      appointments: await pools.worker.run(context, repo => repo.listAppointments(businessId)),
      counts: (await db.sql`select
        (select count(*)::int from clients where business_id=${businessId}) clients,
        (select count(*)::int from messages where business_id=${businessId}) messages,
        (select count(*)::int from conversations where business_id=${businessId}) conversations,
        (select count(*)::int from outbound_commands where business_id=${businessId}) outbound,
        (select count(*)::int from whatsapp_agenda_dialogues where business_id=${businessId}) dialogues,
        (select count(*)::int from whatsapp_agenda_receipts where business_id=${businessId}) receipts,
        (select count(*)::int from audit_events where business_id=${businessId}) audits,
        (select count(*)::int from outbox_events where business_id=${businessId}) outbox`)[0],
    });
    return { businessId, serviceId, resourceId, reads, context, saveReal, productionState };
  }
  const checkSlots = (h: Awaited<ReturnType<typeof fixture>>, starts: [string, boolean][]) => (req: ToolConversationRequest) => {
    if (req.messages.at(-1)!.role !== "tool") return call("availability", { serviceId: h.serviceId, date: day });
    const slots = result(req);
    expect(slots.status).toBe("data");
    for (const [time, expected] of starts) expect(slots.data.items.some((item: { startsAt: string }) =>
      Date.parse(item.startsAt) === Date.parse(time))).toBe(expected);
    return reply("Estos son los horarios.");
  };
  const confirm = (req: ToolConversationRequest) => {
    if (req.messages.at(-1)!.role === "tool") {
      expect(result(req)).toMatchObject({ status: "staged_action" });
      return reply("Listo, está reservado.");
    }
    const ctx = JSON.parse(req.messages[1]!.content!).runtime;
    expect(ctx.naturalConfirmation).not.toBeNull();
    return call("confirm_quote_naturally", { ...ctx.naturalConfirmation, evidence: ctx.currentEvidence });
  };

  test("live busy slots and local overlap, ownership and cancellation never change production", async () => {
    const h = await fixture(), foreign = await fixture(), real = await h.saveReal(busy), before = await h.productionState();
    const run = chat(h.reads), other = chat(h.reads);
    expect(await run("¿Y para ese servicio?", req => {
      if (req.messages.at(-1)!.role !== "tool") return call("availability", { serviceId: foreign.serviceId, date: day });
      expect(result(req)).toEqual({ status: "rejected", code: "SERVICE_REFERENCE_REQUIRED", namesReference: null });
      return reply("No encontré ese servicio.");
    })).toEqual({ text: "No encontré ese servicio." });
    const same = `${day}T10:15:00-03:00`, adjacent = `${day}T10:30:00-03:00`;
    expect(await run("¿Qué horarios hay?", checkSlots(h, [[busy, false], [start, true]]))).toEqual({ text: "Estos son los horarios." });
    expect(await run("Mi nombre es María Pérez", req => req.messages.at(-1)!.role === "tool" ? proposal(req) : prepare(h.serviceId)))
      .toEqual({ text: "Este es el horario propuesto." });
    expect(await run("Dale, ese", confirm)).toEqual({ text: "Listo, está reservado." });
    await run("¿Qué horarios quedan?", checkSlots(h, [[busy, false], [start, false], [same, false], [adjacent, true]]));
    await other("¿Qué horarios hay?", checkSlots(h, [[busy, false], [start, true]]));
    let id = "";
    await run("Mis turnos", req => {
      if (req.messages.at(-1)!.role !== "tool") return call("owned_appointments");
      expect(result(req).data.items).toHaveLength(1);
      id = result(req).data.items[0].id;
      expect(id).not.toBe(real.id);
      return reply("Tenés un turno.");
    });
    for (const [session, target] of [[run, real.id], [other, id]] as const) {
      expect(await session("Cancelar mi turno", req => {
        if (req.messages.at(-1)!.role !== "tool") return call("cancel", { appointmentId: target,
          binding: { evidence: "Cancelar mi turno", evidenceReference: "0".repeat(64) } });
        expect(result(req)).toMatchObject({ status: "rejected", code: "INVALID_CANCELLATION_BINDING" });
        return reply("No encontré ese turno.");
      })).toEqual({ text: "No encontré ese turno." });
    }
    expect(await run("Mover mi turno a las 10:15", req => req.messages.at(-1)!.role === "tool" ? proposal(req) :
      call("prepare_change", { appointmentId: id, startsAt: same }))).toEqual({ text: "Este es el horario propuesto." });
    await run("Dale, ese", req => {
      if (req.messages.at(-1)!.role !== "tool") return call("confirm_quote");
      expect(result(req)).toMatchObject({ status: "clarification", reason: "NO_CONFIRMATION" });
      return reply("Necesito que lo confirmes.");
    });
    await run("confirmo", req => {
      if (req.messages.at(-1)!.role !== "tool") return call("confirm_quote");
      expect(result(req)).toMatchObject({ status: "staged_action", appointment: { id, startsAt: new Date(same).toISOString() } });
      return reply("Listo, reprogramado.");
    });
    await run("¿Qué horarios quedan?", checkSlots(h, [[same, false], [adjacent, false], [busy, false]]));
    expect(await run("Cancelar mi turno", req => {
      const last = req.messages.at(-1)!;
      if (last.role !== "tool") return call("owned_appointment", { appointmentId: id });
      if (result(req).status === "data") return call("cancel", { appointmentId: id,
        binding: { evidence: "Cancelar mi turno", evidenceReference: result(req).data.cancellationReference } });
      expect(result(req)).toMatchObject({ status: "staged_action", appointment: { id, state: "cancelled" } });
      return reply("Turno cancelado.");
    })).toEqual({ text: "Turno cancelado." });
    await run("¿Qué horarios hay?", checkSlots(h, [[busy, false], [start, true]]));
    expect(await h.productionState()).toEqual(before);
  });

  test("confirmation rechecks live availability; malformed final and silent action roll back local state", async () => {
    const h = await fixture(), run = chat(h.reads);
    expect(await run("Mi nombre es María Pérez", req => req.messages.at(-1)!.role === "tool" ? proposal(req) : prepare(h.serviceId)))
      .toEqual({ text: "Este es el horario propuesto." });
    await h.saveReal(start);
    const before = await h.productionState();
    expect(await run("confirmo", req => {
      if (req.messages.at(-1)!.role !== "tool") return call("confirm_quote");
      expect(result(req)).toMatchObject({ status: "clarification", reason: "SLOT_UNAVAILABLE", alternatives: { items: expect.any(Array) } });
      return reply("Ese horario se ocupó.");
    })).toEqual({ text: "Ese horario se ocupó." });
    await run("A las 11", req => req.messages.at(-1)!.role === "tool" ? proposal(req) : prepare(h.serviceId, busy));
    for (const output of ['{"text":"inválido","kind":"reply"}', reply(null)]) {
      await expect(run("confirmo", req => {
        if (req.messages.at(-1)!.role !== "tool") return call("confirm_quote");
        expect(result(req)).toMatchObject({ status: "staged_action" });
        return output;
      })).rejects.toThrow();
      await run("¿Qué horarios hay?", req => {
        expect(JSON.parse(req.messages[1]!.content!).runtime.namesReference).toBeString();
        return checkSlots(h, [[busy, true], [start, false]])(req);
      });
    }
    expect(await run("Dale, ese", confirm)).toEqual({ text: "Listo, está reservado." });
    await run("¿Qué horarios hay?", checkSlots(h, [[busy, false], [start, false]]));
    expect(await h.productionState()).toEqual(before);
  });

  test("production still commits only valid finals with the appointment, receipt and outbound reply", async () => {
    const h = await fixture(), connectionId = randomUUID(), remoteJid = "5491123456789@s.whatsapp.net";
    await db.sql`insert into whatsapp_connections(id,business_id,session_public_id,state)
      values(${connectionId},${h.businessId},${randomUUID()},'CONNECTED')`;
    const receive = async (text: string) => {
      const correlationId = randomUUID();
      const accepted = await pools.manager.run(h.context, repo => repo.ingestInbound({
        businessId: h.businessId, connectionId, providerId: correlationId, remoteJid, text,
        receivedAt: new Date(), classification: "accepted", senderEvidence: receivedSenderEvidence({ remoteJid })!,
      }));
      if (!accepted || !("messageId" in accepted) || !accepted.messageId) throw new Error("Missing inbound message");
      await db.sql`update conversations set reply_due_at=now()-interval '1 second' where latest_inbound_id=${accepted.messageId}`;
      return { businessId: h.businessId, messageId: accepted.messageId, correlationId };
    };
    const agenda = new PostgresWhatsAppAgenda(pools, clock);
    const proposed = await agenda.withAgentSession(await receive("Mi nombre es María Pérez"), async tools => {
      const offer = await tools.execute("prepare_booking", { serviceId: h.serviceId, startsAt: start });
      if (offer.status !== "prepared_quote") throw new Error("Missing proposal");
      return JSON.stringify({ text: "Propuesta", presentedQuoteReference: offer.presentationReference });
    });
    expect(proposed.status).toBe("committed");
    if (proposed.status !== "committed") throw new Error("Missing reply");
    await db.sql`update outbound_commands set state='sent',acknowledged_at=now() where outbound_id=${proposed.outboundId}`;
    const job = await receive("confirmo"), before = await h.productionState();
    const staged: AgentToolResult["status"][] = [];
    expect(await agenda.withAgentSession(job, async tools => {
      staged.push((await tools.execute("confirm_quote", {})).status);
      return reply(null);
    })).toEqual({ status: "infrastructure_failure" });
    expect(staged).toEqual(["staged_action"]);
    expect(await h.productionState()).toEqual(before);
    const saved = await agenda.withAgentSession(job, async tools => {
      staged.push((await tools.execute("confirm_quote", {})).status);
      return reply("  Confirmado.\n");
    });
    expect(staged).toEqual(["staged_action", "staged_action"]);
    expect(saved.status).toBe("committed");
    if (saved.status !== "committed") throw new Error("Missing committed booking");
    expect(saved.actions).toEqual([{ operation: "confirm_quote", appointmentId: expect.any(String) }]);
    expect([...(await db.sql`select text from outbound_commands where outbound_id=${saved.outboundId}`)]).toEqual([{ text: "  Confirmado.\n" }]);
    expect([...(await db.sql`select operation from whatsapp_agenda_receipts where message_id=${job.messageId}`)]).toEqual([{ operation: "confirm_quote" }]);
    expect((await h.productionState()).appointments).toMatchObject([{ id: saved.actions[0]!.appointmentId, state: "confirmed" }]);
  });
});
