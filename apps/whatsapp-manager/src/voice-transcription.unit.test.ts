import { expect, spyOn, test } from "bun:test";
import { transcribeVoice } from "./voice-transcription.ts";

const key = "test-groq-key";
const audio = new Uint8Array([0, 79, 103, 103, 83, 0]).subarray(1, 5);

test("sends the exact voice bytes as multipart to Groq Whisper Large v3 and returns trimmed text", async () => {
  let request: { url: string; init: RequestInit } | undefined;
  const text = await transcribeVoice(audio, key, async (url, init) => {
    request = { url, init };
    return Response.json({ text: "  ¿Hay turno mañana?\n" });
  });
  expect(text).toBe("¿Hay turno mañana?");
  expect(request?.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
  expect(request?.init.method).toBe("POST");
  expect(new Headers(request?.init.headers).get("authorization")).toBe(`Bearer ${key}`);
  expect(request?.init.redirect).toBe("error");
  const form = request?.init.body as FormData;
  expect(form.get("model")).toBe("whisper-large-v3");
  const file = form.get("file") as File;
  expect(file.name).toBe("voice.ogg");
  expect(file.type).toBe("audio/ogg");
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio);
});

test("returns null without uploading empty audio or using a blank key", async () => {
  let requests = 0;
  const fetcher = async () => { requests++; return Response.json({ text: "unexpected" }); };
  expect(await transcribeVoice(new Uint8Array(), key, fetcher)).toBeNull();
  expect(await transcribeVoice(audio, "  ", fetcher)).toBeNull();
  expect(requests).toBe(0);
});

test("returns null for rejected, malformed or empty results without logging provider data", async () => {
  const logs = [spyOn(console, "log"), spyOn(console, "info"), spyOn(console, "warn"), spyOn(console, "error"), spyOn(console, "debug")];
  for (const log of logs) log.mockImplementation(() => {});
  try {
    for (const response of [
      new Response("raw provider response", { status: 429 }),
      new Response("malformed JSON"),
      Response.json(null),
      Response.json({ text: 123 }),
      Response.json({ text: " \n " }),
    ]) {
      expect(await transcribeVoice(audio, key, async () => response)).toBeNull();
    }
    expect(await transcribeVoice(audio, key, async () => { throw new Error(key); })).toBeNull();
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  } finally {
    for (const log of logs) log.mockRestore();
  }
});

test("aborts a stalled Groq request and returns null", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(10));
  let signal: AbortSignal | null | undefined;
  try {
    expect(await transcribeVoice(audio, key, async (_url, init) => {
      signal = init.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
      });
    })).toBeNull();
    expect(spy).toHaveBeenCalledWith(15_000);
    expect(signal?.aborted).toBe(true);
  } finally {
    spy.mockRestore();
  }
});
