import { describe, expect, spyOn, test } from "bun:test";
import { createCipheriv, createHmac, hkdfSync } from "node:crypto";
import managerPackage from "../../apps/whatsapp-manager/package.json";
import {
  InMemoryWhatsAppConnections,
  WhatsAppConnectionService,
} from "@agendia/domain";
import {
  BaileysAuthStore,
  InMemoryAuthRecordRepository,
  InMemoryKms,
  BaileysAuthStateAdapter,
  BaileysGateway,
  type DefaultSocketDependencies,
  type NormalizedInboundEvent,
  type SocketFactory,
} from "@agendia/whatsapp-baileys";
import { createWhatsAppLifecycleLogger } from "../../apps/whatsapp-manager/src/index.ts";
import type { WhatsAppGateway } from "../../apps/whatsapp-manager/src/connection.ts";
import {
  DeterministicBaileysDouble,
  DurableLinkCommands,
  EphemeralLinkCodeStore,
  WhatsAppLifecycleManager,
} from "../support/whatsapp-manager/lifecycle.ts";
import { FakeBaileysSocket } from "../support/index.ts";

const lifecycle = (gateway: WhatsAppGateway) => {
  const connections = new WhatsAppConnectionService(
    new InMemoryWhatsAppConnections(),
  );
  const links = new EphemeralLinkCodeStore();
  return {
    connections,
    links,
    manager: new WhatsAppLifecycleManager(
      connections,
      gateway,
      new DurableLinkCommands(),
      links,
    ),
  };
};
const fakeGateway = (
  updates: object[],
  log: (record: Record<string, unknown>) => void = () => undefined,
) => {
  const auth = new BaileysAuthStateAdapter(
    new BaileysAuthStore(
      new InMemoryAuthRecordRepository(),
      new InMemoryKms({ test: Buffer.alloc(32, 7) }, "test"),
    ),
  );
  const socket = new FakeBaileysSocket(updates);
  return {
    socket,
    gateway: new BaileysGateway(
      (id) => auth.load("11111111-1111-4111-8111-111111111111", id),
      () => socket,
      log,
    ),
  };
};

async function linkContract(gateway: WhatsAppGateway) {
  const h = lifecycle(gateway);
  h.manager.requestLink("tenant-a");
  await h.manager.processNext(1_000);
  expect(h.links.consume("tenant-b", "wa-tenant-a", 1_001)).toBeNull();
  expect(h.links.consume("tenant-a", "wa-tenant-a", 1_001)).toBe(
    "temporary-qr",
  );
  const expired = lifecycle(gateway);
  expired.links.put("tenant-a", "wa-tenant-a", "expired-qr", 1_000);
  expect(expired.links.consume("tenant-a", "wa-tenant-a", 301_000)).toBeNull();
  expect(h.connections.get("tenant-a")).toMatchObject({
    state: "CONNECTED",
    linkedNumber: "549111",
  });
  expect(() => h.manager.requestLink("tenant-a")).toThrow("already linked");
}

describe("received address evidence at the actual socket boundary", () => {
  test("only successful live notify pairs bind PN/LID, never mapping events or history", async () => {
    const fake = fakeGateway([]);
    const events: Array<{ providerMessageId: string; senderEvidence?: unknown }> = [];
    await fake.gateway.connect("connection-a", () => undefined, event => events.push(event));
    const key = { remoteJid: "123456789@lid", remoteJidAlt: "5491123456789@s.whatsapp.net" };
    await fake.socket.emit("lid-mapping.update", { lid: key.remoteJid, pn: key.remoteJidAlt });
    expect(events).toHaveLength(0);
    await fake.socket.emit("messages.upsert", {
      type: "append", messages: [{ key: { ...key, id: "history" }, message: { conversation: "hola" } }],
    });
    expect(events[0]?.senderEvidence).toBeUndefined();
    await fake.socket.emit("messages.upsert", {
      type: "notify", messages: [
        { key: { ...key, id: "decryption-stub" }, messageStubType: 2, message: { conversation: "not plaintext authority" } },
        { key: { ...key, id: "live" }, message: { conversation: "reservar" } },
      ],
    });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ providerMessageId: "live", senderEvidence: { phone: "+5491123456789", lidJid: key.remoteJid } });
  });
  test("fromMe, group, malformed alternates and participant fields never establish a customer", async () => {
    const fake = fakeGateway([]);
    const events: Array<{ senderEvidence?: unknown }> = [];
    await fake.gateway.connect("connection-a", () => undefined, event => events.push(event));
    for (const key of [
      { remoteJid: "5491123456789@s.whatsapp.net", fromMe: true },
      { remoteJid: "123@g.us", remoteJidAlt: "5491123456789@s.whatsapp.net" },
      { remoteJid: "123456789@lid", remoteJidAlt: "customer typed +5491123456789" },
      { remoteJid: "123456789@lid", participantAlt: "5491123456789@s.whatsapp.net" },
      { remoteJid: "5491123456789@s.whatsapp.net", remoteJidAlt: "14155552671@s.whatsapp.net" },
    ]) {
      await fake.socket.emit("messages.upsert", { type: "notify", messages: [{ key: { ...key, id: "negative" }, message: { conversation: "hola" } }] });
    }
    expect(events).toHaveLength(5);
    expect(events.every(event => event.senderEvidence === undefined)).toBe(true);
  });
  test("reconnects still require evidence on each live message", async () => {
    const fake = fakeGateway([]);
    const events: Array<{ senderEvidence?: unknown }> = [];
    const lease = await fake.gateway.connect("connection-a", () => undefined, event => events.push(event));
    await fake.socket.emit("messages.upsert", { type: "notify", messages: [{
      key: { id: "before", remoteJid: "123456789@lid", remoteJidAlt: "5491123456789@s.whatsapp.net" },
      message: { conversation: "hola" },
    }] });
    lease.close();
    await fake.gateway.connect("connection-a", () => undefined, event => events.push(event));
    await fake.socket.emit("messages.upsert", { type: "notify", messages: [{
      key: { id: "after", remoteJid: "123456789@lid" }, message: { conversation: "hola" },
    }] });
    expect(events[0]?.senderEvidence).toBeDefined();
    expect(events[1]?.senderEvidence).toBeUndefined();
  });
});

describe("inbound voice at the socket boundary", () => {
  const voice = {
    ptt: true,
    url: "https://mmg.whatsapp.net/test-voice",
    mediaKey: Buffer.alloc(32, 7),
  };
  const chat = "54911@s.whatsapp.net";
  const note = (id: string, key = {}, audioMessage = voice) => ({
    key: { id, remoteJid: chat, ...key },
    message: { audioMessage },
  });

  test("only individual incoming notify PTT exposes a loader, with no fetch before use", async () => {
    const bytes = Buffer.from("voice fixture");
    const keys = Buffer.from(hkdfSync("sha256", voice.mediaKey, "", "WhatsApp Audio Keys", 112));
    const iv = keys.subarray(0, 16);
    const cipher = createCipheriv("aes-256-cbc", keys.subarray(16, 48), iv);
    const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const mac = createHmac("sha256", keys.subarray(48, 80)).update(iv).update(encrypted).digest().subarray(0, 10);
    const fetchVoice = spyOn(globalThis, "fetch").mockResolvedValue(new Response(Buffer.concat([encrypted, mac])));
    try {
      const fake = fakeGateway([]);
      const events: NormalizedInboundEvent[] = [];
      await fake.gateway.connect("connection-a", () => undefined, event => events.push(event));
      for (const message of [
        note("live"),
        note("lid", { remoteJid: "123456789@lid" }),
        note("own", { fromMe: true }),
        note("group", { remoteJid: "123@g.us" }),
        note("audio-file", {}, { ...voice, ptt: false }),
        { ...note("stub"), messageStubType: 2 },
      ]) {
        await fake.socket.emit("messages.upsert", { type: "notify", messages: [message] });
      }
      await fake.socket.emit("messages.upsert", { type: "append", messages: [note("audio-file-history", {}, { ...voice, ptt: false })] });
      expect(events.map(event => [event.providerMessageId, event.kind, typeof event.loadVoice])).toEqual([
        ["live", "audio", "function"],
        ["lid", "audio", "function"],
        ["own", "audio", "undefined"],
        ["group", "audio", "undefined"],
        ["audio-file", "audio", "undefined"],
        ["audio-file-history", "audio", "undefined"],
      ]);
      expect(events[0]?.text).toBeNull();
      expect(fetchVoice).not.toHaveBeenCalled();
      const loaded = await events[0]!.loadVoice!();
      expect(loaded).toBeInstanceOf(Uint8Array);
      expect([...loaded]).toEqual([...bytes]);
      expect(fetchVoice).toHaveBeenCalledTimes(1);
      expect(fetchVoice).toHaveBeenCalledWith(new URL(voice.url), {
        headers: { Origin: "https://web.whatsapp.com" },
        redirect: "error", signal: expect.any(AbortSignal),
      });
    } finally {
      fetchVoice.mockRestore();
    }
  });

  test("history PTT cannot consume the receipt for a later notify of the same note", async () => {
    const fake = fakeGateway([]);
    const events: NormalizedInboundEvent[] = [];
    await fake.gateway.connect("connection-a", () => undefined, event => events.push(event));
    const message = note("same-id");
    await fake.socket.emit("messages.upsert", { type: "append", messages: [message] });
    await fake.socket.emit("messages.upsert", { messages: [message] });
    await fake.socket.emit("messages.upsert", { type: "notify", messages: [message] });
    expect(events.map(event => [event.providerMessageId, typeof event.loadVoice])).toEqual([
      ["same-id", "function"],
    ]);
  });

  test("stops reading on the byte cap even when the advertised length is small", async () => {
    let chunks = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        chunks += 1;
        stream.enqueue(new Uint8Array(6 * 1024 * 1024));
        if (chunks === 3) stream.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const fetchVoice = spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
    try {
      const fake = fakeGateway([]);
      const events: NormalizedInboundEvent[] = [];
      await fake.gateway.connect("connection-a", () => undefined, event => events.push(event));
      const oversized = { ...voice, fileLength: 1 };
      await fake.socket.emit("messages.upsert", {
        type: "notify", messages: [note("oversized", {}, oversized)],
      });
      await expect(events[0]!.loadVoice!()).rejects.toThrow("WhatsApp voice download failed");
      expect(chunks).toBe(2);
      expect(cancelled).toBe(true);
    } finally {
      fetchVoice.mockRestore();
    }
  });

  test("rejects unreadable media and never fetches a non-WhatsApp address", async () => {
    const fetchVoice = spyOn(globalThis, "fetch").mockResolvedValue(new Response(new Uint8Array(26)));
    try {
      const fake = fakeGateway([]);
      const events: NormalizedInboundEvent[] = [];
      await fake.gateway.connect("connection-a", () => undefined, event => events.push(event));
      await fake.socket.emit("messages.upsert", {
        type: "notify", messages: [note("untrusted", {}, { ...voice, url: "https://cdn.example.test/voice" }), note("corrupt")],
      });
      await expect(events[0]!.loadVoice!()).rejects.toThrow("WhatsApp voice download failed");
      expect(fetchVoice).not.toHaveBeenCalled();
      await expect(events[1]!.loadVoice!()).rejects.toThrow("WhatsApp voice download failed");
      expect(fetchVoice).toHaveBeenCalledTimes(1);
    } finally {
      fetchVoice.mockRestore();
    }
  });

  test("overlapping upserts preserve whole-batch order per chat without blocking other chats", async () => {
    const fake = fakeGateway([]);
    const hold = Promise.withResolvers<void>();
    const seen: string[] = [];
    await fake.gateway.connect("connection-a", () => undefined, async event => {
      seen.push(event.providerMessageId);
      if (event.providerMessageId === "voice") await hold.promise;
    });
    const text = (id: string, remoteJid = chat) => ({
      key: { id, remoteJid }, message: { conversation: id },
    });
    const first = fake.socket.emit("messages.upsert", {
      type: "notify", messages: [note("voice"), text("same-batch"), text("other-chat", "123@lid")],
    });
    const second = fake.socket.emit("messages.upsert", {
      type: "notify", messages: [text("later-upsert")],
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    const whileBlocked = [...seen];
    hold.resolve();
    await Promise.all([first, second]);
    expect(whileBlocked).toEqual(["voice", "other-chat"]);
    expect(seen).toEqual(["voice", "other-chat", "same-batch", "later-upsert"]);
  });
});

describe("WhatsAppGateway contract", () => {
  test("provides an executable production manager bootstrap", () => {
    expect(managerPackage.scripts?.start).toBe(
      "AGENDIA_RUN_WHATSAPP_MANAGER=1 bun src/index.ts",
    );
  });

  test("matches QR/open, expiry and single-link behavior for the deterministic double and fake socket", async () => {
    const double = new DeterministicBaileysDouble();
    double.script([
      { type: "qr", value: "temporary-qr" },
      { type: "open", linkedNumber: "549111" },
    ]);
    await linkContract(double);
    const fake = fakeGateway([{ qr: "temporary-qr" }, { connection: "open" }]);
    fake.socket.user = { id: "549111:1@s.whatsapp.net" };
    await linkContract(fake.gateway);
  });

  test("resolves the latest version and stable browser identity for the default socket mode", async () => {
    const auth = new BaileysAuthStateAdapter(
      new BaileysAuthStore(
        new InMemoryAuthRecordRepository(),
        new InMemoryKms({ test: Buffer.alloc(32, 7) }, "test"),
      ),
    );
    const socket = new FakeBaileysSocket();
    let options: Record<string, unknown> | undefined;
    let resolutions = 0;
    const defaults: DefaultSocketDependencies = {
      socketFactory: ((value) => {
        options = value;
        return socket;
      }) as SocketFactory,
      versionResolver: async () => {
        resolutions += 1;
        return { version: [2, 3_000, 1_043_857_760], isLatest: true };
      },
    };
    const gateway = new BaileysGateway(
      (id) => auth.load("11111111-1111-4111-8111-111111111111", id),
      undefined,
      undefined,
      defaults,
    );

    await gateway.connect("connection-a", () => undefined);

    expect(resolutions).toBe(1);
    expect(options).toMatchObject({
      version: [2, 3_000, 1_043_857_760],
      browser: ["Ubuntu", "Chrome", "22.04.4"],
      printQRInTerminal: false,
    });
  });

  test("does not resolve a network version for ordinary custom socket doubles", async () => {
    const auth = new BaileysAuthStateAdapter(
      new BaileysAuthStore(
        new InMemoryAuthRecordRepository(),
        new InMemoryKms({ test: Buffer.alloc(32, 7) }, "test"),
      ),
    );
    const socket = new FakeBaileysSocket();
    let resolutions = 0;
    const defaults: DefaultSocketDependencies = {
      socketFactory: () => {
        throw new Error("default socket must not be used");
      },
      versionResolver: async () => {
        resolutions += 1;
        throw new Error("version resolver must not be used");
      },
    };
    const gateway = new BaileysGateway(
      (id) => auth.load("11111111-1111-4111-8111-111111111111", id),
      () => socket,
      undefined,
      defaults,
    );

    await gateway.connect("connection-a", () => undefined);

    expect(resolutions).toBe(0);
  });

  test("routes socket messages.upsert into the inbound boundary", async () => {
    const fake = fakeGateway([]),
      received: Record<string, unknown>[] = [];
    await (fake.gateway.connect as any)(
      "connection-a",
      () => undefined,
      (event: Record<string, unknown>) => received.push(event),
      "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
    );
    await fake.socket.emit("messages.upsert", {
      messages: [
        {
          key: {
            id: "provider-1",
            remoteJid: "54911@s.whatsapp.net",
            fromMe: false,
          },
          message: { conversation: "hola" },
          messageTimestamp: 10,
        },
      ],
    });
    expect(received).toEqual([
      expect.objectContaining({
        providerMessageId: "provider-1",
        remoteJid: "54911@s.whatsapp.net",
        kind: "text",
        text: "hola",
      }),
    ]);
  });

  test("correlates generated echoes before send confirmation using the outbound ID", async () => {
    const fake = fakeGateway([]);
    await fake.gateway.connect("connection-a", () => undefined);
    const send = fake.socket.sendMessage.bind(fake.socket);
    const calls: unknown[][] = [];
    Object.assign(fake.socket, {
      sendMessage: async (...args: [string, { text: string }, { messageId?: string }?]) => {
        calls.push(args);
        await send(args[0]);
        return { key: { id: args[2]?.messageId } };
      },
    });
    expect(await fake.gateway.send({
      connectionId: "connection-a", outboundId: "out-1",
      remoteJid: "54911@s.whatsapp.net", text: "respuesta",
    })).toEqual({ outcome: "ack", providerMessageId: "out-1" });
    expect(calls).toEqual([["54911@s.whatsapp.net", { text: "respuesta" }, { messageId: "out-1" }]]);
  });

  test("sends only to the exact validated individual JID", async () => {
    const fake = fakeGateway([]);
    fake.socket.expectedRecipient = "54911@s.whatsapp.net";
    await (fake.gateway.connect as any)("connection-a", () => undefined);
    expect(
      await (fake.gateway.send as any)({
        connectionId: "connection-a",
        outboundId: "out-1",
        remoteJid: "54911@s.whatsapp.net",
        text: "respuesta",
      }),
    ).toMatchObject({ outcome: "ack" });
    expect(fake.socket.sentRecipients).toEqual(["54911@s.whatsapp.net"]);
  });

  test("triangulates groups, fromMe, media and rejects invalid recipients before the socket", async () => {
    const fake = fakeGateway([]),
      received: Record<string, unknown>[] = [];
    await (fake.gateway.connect as any)(
      "connection-a",
      () => undefined,
      (event: Record<string, unknown>) => received.push(event),
      "unknown-session",
    );
    await fake.socket.emit("messages.upsert", {
      messages: [
        {
          key: { id: "group", remoteJid: "123@g.us" },
          message: { conversation: "grupo" },
        },
        {
          key: { id: "own", remoteJid: "123@s.whatsapp.net", fromMe: true },
          message: { conversation: "propio" },
        },
        {
          key: { id: "media", remoteJid: "123@s.whatsapp.net" },
          message: { imageMessage: {} },
        },
        {
          key: { id: "unsupported", remoteJid: "123@s.whatsapp.net" },
          message: { reactionMessage: {} },
        },
      ],
    });
    expect(
      received.map(({ chatType, fromMe, kind }) => ({
        chatType,
        fromMe,
        kind,
      })),
    ).toEqual([
      { chatType: "group", fromMe: false, kind: "text" },
      { chatType: "individual", fromMe: true, kind: "text" },
      { chatType: "individual", fromMe: false, kind: "image" },
    ]);
    expect(
      await (fake.gateway.send as any)({
        connectionId: "connection-a",
        outboundId: "bad",
        remoteJid: "",
        text: "x",
      }),
    ).toEqual({ outcome: "rejected" });
    expect(fake.socket.sentRecipients).toHaveLength(0);
  });

  test("maps close states and logs only allowlisted lifecycle fields", async () => {
    for (const [statusCode, expected, code] of [
      [408, "RECONNECTING", "whatsapp.transient-close"],
      [401, "LINK_REQUIRED", "whatsapp.logout"],
      [500, "ERROR", "whatsapp.corrupt"],
    ] as const) {
      const lines: string[] = [];
      const fake = fakeGateway(
        [
          ...(statusCode === 408 ? [{ connection: "open" }] : []),
          {
            connection: "close",
            lastDisconnect: {
              error: {
                output: { statusCode },
                credential: "do-not-log",
                qr: "secret-qr",
              },
            },
          },
        ],
        createWhatsAppLifecycleLogger((line) => lines.push(line)),
      );
      fake.socket.user = { id: "549111:1@s.whatsapp.net" };
      const h = lifecycle(fake.gateway);
      h.manager.requestLink("tenant-a");
      await h.manager.processNext(2_000);
      expect(h.connections.get("tenant-a")?.state).toBe(expected);
      expect(lines).toEqual([JSON.stringify({ code, statusCode })]);
      expect(lines.join(" ")).not.toContain("do-not-log");
      expect(lines.join(" ")).not.toContain("secret-qr");
    }
  });

  test("suppresses generic Baileys records and reports an unknown close status safely", async () => {
    const lines: string[] = [];
    const socket = new FakeBaileysSocket();
    let options: Record<string, unknown> | undefined;
    const auth = new BaileysAuthStateAdapter(
      new BaileysAuthStore(
        new InMemoryAuthRecordRepository(),
        new InMemoryKms({ test: Buffer.alloc(32, 7) }, "test"),
      ),
    );
    const gateway = new BaileysGateway(
      (id) => auth.load("11111111-1111-4111-8111-111111111111", id),
      (value) => {
        options = value;
        return socket;
      },
      createWhatsAppLifecycleLogger((line) => lines.push(line)),
    );
    await gateway.connect("connection-a", () => undefined);

    (options?.logger as { error(value: Record<string, unknown>): void }).error({
      code: "baileys.internal",
      credential: "do-not-log",
      qr: "secret-qr",
    });
    await socket.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { message: "private provider failure" } },
    });

    expect(lines).toEqual([
      JSON.stringify({
        code: "whatsapp.transient-close",
        statusCode: "unknown",
      }),
    ]);
  });
});

describe("gateway listener resilience (audit S3, S5, S10)", () => {
  const chat = "54911@s.whatsapp.net";
  const upsert = (id: string) => ({ type: "notify", messages: [{ key: { id, remoteJid: chat }, message: { conversation: id } }] });
  const closeWith = (statusCode: number) => ({
    connection: "close", lastDisconnect: { error: { output: { statusCode } } },
  });
  const gatewayWith = (socket: FakeBaileysSocket, saveCreds: () => Promise<void> = async () => undefined, retryDelays: number[] = [0, 0]) =>
    new BaileysGateway(
      async () => ({ state: { creds: {}, keys: {} } as never, saveCreds }),
      () => socket, () => undefined, undefined, retryDelays,
    );

  test("one failed saveCreds does not turn the next ordinary close into corrupt", async () => {
    const socket = new FakeBaileysSocket(), events: string[] = [];
    let attempts = 0;
    await gatewayWith(socket, async () => { if (attempts++ === 0) throw new Error("db blip"); })
      .connect("connection-a", event => { events.push(event.type); });
    await socket.emit("creds.update", {});
    await socket.emit("connection.update", closeWith(408));
    expect(events).toEqual(["transient-close"]);
  });

  test("credentials that fail as corrupt stay terminal until a later save succeeds", async () => {
    const socket = new FakeBaileysSocket(), events: string[] = [];
    await gatewayWith(socket, async () => { throw new Error("authentication record corrupt"); })
      .connect("connection-a", event => { events.push(event.type); });
    await socket.emit("creds.update", {});
    await socket.emit("connection.update", closeWith(408));
    expect(events).toEqual(["corrupt"]);
  });

  test("a failing lifecycle handler cannot leave the lease open or reject the listener", async () => {
    const socket = new FakeBaileysSocket();
    const lease = await gatewayWith(socket).connect("connection-a", () => { throw new Error("db down"); });
    await expect(socket.emit("connection.update", closeWith(408))).resolves.toBeUndefined();
    await lease.closed;
  });

  test("retries a transiently failing onInbound and never lets the rejection escape", async () => {
    const socket = new FakeBaileysSocket(), delivered: string[] = [];
    let calls = 0;
    await gatewayWith(socket).connect("connection-a", () => undefined, event => {
      if (calls++ < 2) throw new Error("db blip");
      delivered.push(event.providerMessageId);
    });
    await expect(socket.emit("messages.upsert", upsert("m1"))).resolves.toBeUndefined();
    expect(delivered).toEqual(["m1"]);
    expect(calls).toBe(3);
  });

  test("reports an inbound that still fails after the retries as inbound-failed", async () => {
    const socket = new FakeBaileysSocket(), events: string[] = [];
    let calls = 0;
    await gatewayWith(socket).connect("connection-a", event => { events.push(event.type); }, () => {
      calls++;
      throw new Error("db down");
    });
    await expect(socket.emit("messages.upsert", upsert("m1"))).resolves.toBeUndefined();
    expect(calls).toBe(3);
    expect(events).toEqual(["inbound-failed"]);
    // The chat queue stays usable for the next message.
    await expect(socket.emit("messages.upsert", upsert("m2"))).resolves.toBeUndefined();
    expect(calls).toBe(6);
  });

  test("holds inbound messages until the open handler has resolved", async () => {
    const socket = new FakeBaileysSocket(), seen: string[] = [], opened = Promise.withResolvers<void>();
    socket.user = { id: "549111:1@s.whatsapp.net" };
    await gatewayWith(socket).connect("connection-a",
      event => event.type === "open" ? opened.promise : undefined,
      event => { seen.push(event.providerMessageId); });
    const open = socket.emit("connection.update", { connection: "open" });
    const message = socket.emit("messages.upsert", upsert("early"));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(seen).toEqual([]);
    opened.resolve();
    await Promise.all([open, message]);
    expect(seen).toEqual(["early"]);
  });
});

describe("Signal key persistence through the auth adapter (audit S16, S27)", () => {
  test("a null key value deletes the stored record instead of persisting null", async () => {
    const repository = new InMemoryAuthRecordRepository();
    const adapter = new BaileysAuthStateAdapter(new BaileysAuthStore(repository, new InMemoryKms({ test: Buffer.alloc(32, 7) }, "test")));
    const business = "11111111-1111-4111-8111-111111111111";
    const { state } = await adapter.load(business, "connection-a");
    await state.keys.set({ "pre-key": { "1": { private: Buffer.from("a"), public: Buffer.from("b") } as never } });
    expect(repository.records.has("connection-a:pre-key:1")).toBe(true);
    await state.keys.set({ "pre-key": { "1": null as never } });
    expect(repository.records.has("connection-a:pre-key:1")).toBe(false);
    expect(await state.keys.get("pre-key", ["1"])).toEqual({});
  });
});
