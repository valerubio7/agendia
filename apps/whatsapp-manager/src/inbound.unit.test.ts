import { describe, expect, setSystemTime, test } from "bun:test";
import { PostgresInboundHandler, type InboundWhatsAppEvent } from "./inbound.ts";

const voice = (jid = "54911@s.whatsapp.net", id = "voice-1"): InboundWhatsAppEvent => ({
  sessionPublicId: "session", providerMessageId: id, remoteJid: jid, chatType: "individual",
  fromMe: false, kind: "audio", text: null, receivedAt: 1, loadVoice: async () => new Uint8Array([1, 2, 3]),
});

function harness(options: { finish?: (text?: string | null) => unknown; transcribe?: () => Promise<string | null> } = {}) {
  const finished: (string | null | undefined)[] = [];
  const repo = {
    routeSession: async () => ({ business_id: "11111111-1111-4111-8111-111111111111", connection_id: "c", business_status: "active", agent_active: true }),
    ingestInbound: async () => ({ duplicate: false, messageId: "m", sequence: 1 }),
    finishVoice: async (_source: unknown, text?: string | null) => {
      finished.push(text);
      return options.finish ? options.finish(text) : "accepted";
    },
  };
  const pools = { manager: { run: async (_context: unknown, work: (r: typeof repo) => unknown) => work(repo) } };
  let transcriptions = 0;
  const handler = new PostgresInboundHandler(pools as never, async () => {
    transcriptions++;
    return options.transcribe ? options.transcribe() : "hola";
  });
  return { handler, finished, transcriptions: () => transcriptions };
}

describe("interrupted voice notes (audit S28)", () => {
  test("a failure after storage retries finishVoice(null) once and still surfaces the error", async () => {
    let calls = 0;
    const h = harness({ finish: (text) => {
      // Only the final write (second call) fails; the single retry succeeds.
      if (calls++ === 1) throw new Error("db blip");
      return "accepted";
    } });
    await expect(h.handler.handle(voice(), "own")).rejects.toThrow("db blip");
    expect(h.finished).toEqual([undefined, "hola", null]);
  });
  test("a retry that also fails does not mask the original error", async () => {
    const h = harness({ finish: () => { throw new Error("db down"); } });
    await expect(h.handler.handle(voice(), "own")).rejects.toThrow("db down");
    expect(h.finished).toEqual([undefined, null]);
  });
  test("a healthy voice note finishes once with its transcription", async () => {
    const h = harness();
    expect((await h.handler.handle(voice(), "own")).outcome).toBe("accepted");
    expect(h.finished).toEqual([undefined, "hola"]);
  });
});

describe("per-sender transcription cap (audit S29)", () => {
  test("transcribes only a small number per sender, then finishes without text; other senders are unaffected", async () => {
    const h = harness();
    for (let i = 0; i < 8; i++) await h.handler.handle(voice("54911@s.whatsapp.net", `v${i}`), "own");
    expect(h.transcriptions()).toBe(5);
    expect(h.finished.filter(text => text === null)).toHaveLength(3);
    await h.handler.handle(voice("54922@s.whatsapp.net", "other"), "own");
    expect(h.transcriptions()).toBe(6);
  });
  test("forgets senders after their window so the cap state stays bounded", async () => {
    const h = harness();
    try {
      setSystemTime(new Date("2026-01-01T00:00:00Z"));
      for (let i = 0; i < 3; i++) await h.handler.handle(voice(`5491${i}@s.whatsapp.net`, `a${i}`), "own");
      setSystemTime(new Date("2026-01-01T01:00:01Z"));
      await h.handler.handle(voice("54999@s.whatsapp.net", "late"), "own");
      // No public surface exposes memory; the map must hold only the sender still inside its window.
      expect((h.handler as unknown as { transcriptions: Map<string, number[]> }).transcriptions.size).toBe(1);
    } finally {
      setSystemTime();
    }
  });
});
