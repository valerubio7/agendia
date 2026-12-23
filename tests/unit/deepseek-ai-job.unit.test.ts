import { describe, expect, test } from "bun:test";
import {
  DeepSeekAdapter,
  AiProviderError,
} from "../../packages/ai-deepseek/src/deepseek-adapter.ts";
import { type ToolConversationRequest } from "../../packages/domain/src/agent/provider.ts";
import { parseAgentTool } from "../../apps/message-worker/src/agent/tools.ts";

const conversationRequest: ToolConversationRequest = {
  messages: [{ role: "system", content: "Usa datos autorizados." }, { role: "user", content: "¿Qué servicios hay?" }],
  tools: [{ name: "read_catalog", description: "Read services", parameters: { type: "object", properties: {} } }],
  maxOutputCharacters: 500, correlationId: "conversation-1",
};
const serviceId = "11111111-1111-4111-8111-111111111111";
const appointmentId = "22222222-2222-4222-8222-222222222222";
const cancelBinding = { evidence: "cancelar", evidenceReference: "a".repeat(64) };
const memberBinding = { evidenceReference: "a".repeat(64), messageId: appointmentId, evidence: "nota" };
const envelope = (content = "¿Qué fecha preferís?") => JSON.stringify({
  id: "native-1", choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
  usage: { total_tokens: 12 },
});

describe("bounded native conversation fixtures", () => {
  test("scripted call, correlated result and final agent never claim execution", async () => {
    const wireCall = { id: "catalog-1", type: "function", function: { name: "read_catalog", arguments: "{}" } };
    const bodies: any[] = [];
    const adapter = new DeepSeekAdapter({ apiKey: "secret", fetcher: async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(bodies.length === 1 ? JSON.stringify({
        id: "native-call", choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [wireCall] } }],
      }) : envelope("Ofrecemos cortes. ¿Qué fecha preferís?"));
    } });
    const first = await adapter.converse(conversationRequest);
    expect(first.message.toolCalls).toEqual([{ id: "catalog-1", name: "read_catalog", arguments: {} }]);
    const toolResult = { role: "tool", toolCallId: "catalog-1", content: '{"status":"data","data":{"services":["Corte"]}}' } as const;
    const final = await adapter.converse({ ...conversationRequest, messages: [...conversationRequest.messages, first.message, toolResult] });
    expect(final).toEqual({ message: { role: "assistant", content: "Ofrecemos cortes. ¿Qué fecha preferís?", toolCalls: [] }, providerId: "native-1", usageTokens: 12 });
    expect(bodies).toHaveLength(2);
    expect(bodies[0].tools).toEqual([{ type: "function", function: conversationRequest.tools[0] }]);
    expect(bodies[0].response_format).toBeUndefined();
    expect(bodies[1].messages[2].tool_calls).toEqual([wireCall]);
    expect(bodies[1].messages[3]).toEqual({ role: "tool", tool_call_id: "catalog-1", content: toolResult.content });
    expect(JSON.stringify(bodies)).not.toContain("secret");
  });

  test("business validation belongs to typed tools, including authority and terms", () => {
    for (const [name, args] of [
      ["edit_client", {}], ["edit_catalog", {}], ["attendance", { appointmentId }],
      ["read_catalog", { success: true }], ["prepare_change", { appointmentId }],
      ["availability", { serviceId, date: "2030-02-30" }],
      ["prepare_booking", { serviceId, startsAt: "tomorrow" }],
      ["notes", { appointmentId, notes: 42 }], ["cancel", []],
      ["cancel", { appointmentId: "not-a-uuid" }],
      ...["businessId", "tenantId", "sender", "clientId", "phone", "confirmed", "priceArs", "durationMinutes"].map(key =>
        ["cancel", { appointmentId, [key]: true }] as const),
      ["notes", { appointmentId, notes: "x".repeat(2001) }],
    ] as const) expect(parseAgentTool(name, args)).toBeNull();
    for (const [name, args] of [
      ["read_catalog", {}], ["owned_appointments", {}],
      ["availability", { serviceId, date: "2030-01-10" }],
      ["prepare_booking", { serviceId, startsAt: "2030-01-10T10:00:00-03:00" }],
      ["prepare_change", { appointmentId, serviceId }], ["cancel", { appointmentId, binding: cancelBinding }],
      ["notes", { appointmentId, notes: "x".repeat(2000), binding: { ...memberBinding, start: 0 } }],
      ["preference", { appointmentId, resourceId: null, binding: memberBinding }],
    ] as const) expect(parseAgentTool(name, args)?.name).toBe(name);
  });

  test("rejects invalid metadata before fetch; native history bounds have independent coverage", async () => {
    let calls = 0;
    const adapter = new DeepSeekAdapter({ apiKey: "secret", fetcher: async () => { calls++; return new Response(envelope()); } });
    for (const value of [
      { ...conversationRequest, sender: "forged" },
      { ...conversationRequest, correlationId: "x".repeat(201) },
    ]) await expect(adapter.converse(value)).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toBe(0);
    // Message/definition/argument/byte bounds and finish reasons: deepseek-tool-calls.unit.test.ts.
  });

  test("rejects declared oversize and malformed UTF-8", async () => {
    for (const response of [
      new Response("{}", { headers: { "content-length": "65537" } }),
      new Response(new Uint8Array([0xff])),
    ]) {
      const adapter = new DeepSeekAdapter({ apiKey: "secret", fetcher: async () => response });
      await expect(adapter.converse(conversationRequest)).rejects.toMatchObject({ code: "invalid_response" });
    }
  });

  test("deadlines cover hung headers/body even when injected fetch ignores abort", async () => {
    for (const phase of ["headers", "body"] as const) {
      let signal: AbortSignal | null | undefined;
      let cancelled = false;
      const adapter = new DeepSeekAdapter({ apiKey: "secret", totalTimeoutMs: 15, connectTimeoutMs: 10,
        fetcher: async (_, init) => {
          signal = init?.signal;
          if (phase === "headers") return new Promise<Response>(() => {});
          return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
        },
      });
      await expect(adapter.converse(conversationRequest)).rejects.toMatchObject({ code: "timeout" });
      expect(signal?.aborted).toBe(true);
      if (phase === "body") expect(cancelled).toBe(true);
    }
  });

  test("cancels oversized streams and clears deadlines on success and failure", async () => {
    let cancelled = false;
    let signal: AbortSignal | null | undefined;
    const adapter = new DeepSeekAdapter({ apiKey: "secret", totalTimeoutMs: 15,
      fetcher: async (_, init) => {
        signal = init?.signal;
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new Uint8Array(65537)); },
          cancel() { cancelled = true; },
        }));
      },
    });
    await expect(adapter.converse(conversationRequest)).rejects.toMatchObject({ code: "invalid_response" });
    expect(cancelled).toBe(true);
    await Bun.sleep(25);
    expect(signal?.aborted).toBe(false);
    let successSignal: AbortSignal | null | undefined;
    const good = new DeepSeekAdapter({ apiKey: "secret", totalTimeoutMs: 15, fetcher: async (_, init) => {
      successSignal = init?.signal; return new Response(envelope());
    } });
    await good.converse(conversationRequest);
    await Bun.sleep(25);
    expect(successSignal?.aborted).toBe(false);
  });

  test("classifies network, HTTP and malformed JSON without retries or key exposure", async () => {
    for (const [fetcher, code] of [
      [async () => { throw new Error("network secret"); }, "provider_unavailable"],
      [async () => new Response("{"), "invalid_response"],
      [async () => new Response("secret", { status: 429 }), "rate_limited"],
      [async () => new Response("secret", { status: 503 }), "provider_unavailable"],
    ] as const) {
      let calls = 0;
      const adapter = new DeepSeekAdapter({ apiKey: "secret", fetcher: async () => { calls++; return fetcher(); } });
      const pending = adapter.converse(conversationRequest);
      await expect(pending).rejects.toMatchObject({ code });
      try { await pending; } catch (error) {
        expect(error).toBeInstanceOf(AiProviderError);
        expect(String(error)).not.toContain("secret");
      }
      expect(calls).toBe(1);
    }
  });
});
