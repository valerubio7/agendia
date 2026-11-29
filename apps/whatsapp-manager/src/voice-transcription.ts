export async function transcribeVoice(
  bytes: Uint8Array,
  apiKey: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<string | null> {
  if (!bytes.byteLength || !apiKey.trim()) return null;

  try {
    const body = new FormData();
    body.set("model", "whisper-large-v3");
    body.set("file", new Blob([new Uint8Array(bytes)], { type: "audio/ogg" }), "voice.ogg");
    const response = await fetcher("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey.trim()}` },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const result = await response.json() as { text?: unknown } | null;
    return typeof result?.text === "string" ? result.text.trim() || null : null;
  } catch {
    return null;
  }
}
