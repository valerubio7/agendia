import { describe, expect, test } from "bun:test";
import type {
  ToolConversationProvider,
  ToolConversationRequest,
  ConversationSummarizer,
} from "@agendia/domain";
import { hasToolConversationProvider } from "@agendia/domain";
import {
  AiProviderError,
  DeepSeekAdapter,
  DeepSeekSummarizer,
} from "@agendia/ai-deepseek";
import { createMessagingRuntime } from "../../apps/whatsapp-manager/src/index.ts";
import { startMessageWorker } from "../../apps/message-worker/src/index.ts";
import { PostgresAiJobProcessor } from "../../apps/message-worker/src/jobs/ai-job.ts";
import { deepSeekFetchDouble } from "../support/index.ts";

const nativeRequest: ToolConversationRequest = {
  messages: [{ role: "user", content: "Servicios?" }], tools: [],
  maxOutputCharacters: 100, correlationId: "native-1",
};

describe("worker/provider production contracts", () => {
  test("native conversation capability requires a callable converse", async () => {
    expect(hasToolConversationProvider({})).toBe(false);
    expect(hasToolConversationProvider({ converse: null })).toBe(false);
    const provider: ToolConversationProvider = new DeepSeekAdapter({
      apiKey: "secret", fetcher: async () => new Response(JSON.stringify({
        id: "native", usage: { total_tokens: 3 },
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "¿Qué servicio buscás?" } }],
      })),
    });
    expect(hasToolConversationProvider(provider)).toBe(true);
    expect(await provider.converse(nativeRequest)).toEqual({
      message: { role: "assistant", content: "¿Qué servicio buscás?", toolCalls: [] },
      providerId: "native", usageTokens: 3,
    });
  });
  test("requires callable converse before accessing the database", () => {
    let databaseTouches = 0;
    const pools = new Proxy({} as ConstructorParameters<typeof PostgresAiJobProcessor>[0], {
      get() { databaseTouches++; throw new Error("Unexpected database access"); },
    });
    for (const provider of [{}, { converse: null }]) {
      expect(() => new PostgresAiJobProcessor(pools, provider as never)).toThrow(/converse/i);
    }
    const native: ToolConversationProvider = {
      converse: async () => ({
        message: { role: "assistant", content: "unused", toolCalls: [] },
        providerId: "native", usageTokens: 0,
      }),
    };
    expect(() => new PostgresAiJobProcessor(pools, native)).not.toThrow();
    expect(databaseTouches).toBe(0);
  });
  test("summary transport rejects malformed JSON and covers hung body", async () => {
    for (const [fetcher, code] of [
      [async () => new Response("{"), "invalid_response"],
      [async () => new Response(new ReadableStream()), "timeout"],
      [async () => { throw new Error("secret network"); }, "provider_unavailable"],
    ] as const) {
      const summarizer = new DeepSeekSummarizer({ apiKey: "secret", fetcher, totalTimeoutMs: 10 });
      await expect(summarizer.summarize({ prior: null, messages: [], correlationId: "s1" })).rejects.toMatchObject({ code });
    }
  });
  test("classifies transport failure without retry or credential exposure", async () => {
    const double = deepSeekFetchDouble({
        error: new Error("timeout never-log"),
      }),
      provider = new DeepSeekAdapter({
        apiKey: "never-log",
        fetcher: double.fetcher,
      });
    await expect(provider.converse(nativeRequest)).rejects.toBeInstanceOf(
      AiProviderError,
    );
    expect(double.calls).toHaveLength(1);
    try {
      await provider.converse(nativeRequest);
    } catch (error) {
      expect(String(error)).not.toContain("never-log");
    }
  });
  test("keeps structured conversation summarization behind a replaceable boundary", async () => {
    const content = {
        facts: ["prefiere mañana"],
        requests: [],
        commitments: [],
        preferences: ["mañana"],
        openItems: [],
      },
      double = deepSeekFetchDouble({ text: JSON.stringify(content) });
    const summarizer: ConversationSummarizer = new DeepSeekSummarizer({
      apiKey: "secret",
      fetcher: double.fetcher,
    });
    expect(
      await summarizer.summarize({
        prior: null,
        messages: [{ sequence: 1, role: "customer", text: "Prefiero mañana" }],
        correlationId: "summary:1",
      }),
    ).toEqual(content);
    expect(double.calls[0]).toContain("Prefiero mañana");
    expect(double.calls[0]).not.toContain("secret");
  });
  test("exports executable manager messaging and pg-boss worker bootstraps", () => {
    expect(typeof createMessagingRuntime).toBe("function");
    expect(typeof startMessageWorker).toBe("function");
  });
});
