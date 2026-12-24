import { describe, expect, test } from "bun:test";
import * as domain from "@agendia/domain";
import { DeepSeekAdapter } from "@agendia/ai-deepseek";
import { PostgresAiJobProcessor } from "../../apps/message-worker/src/jobs/ai-job.ts";
import * as agenda from "../../apps/message-worker/src/agent/adapters/agenda.ts";
import * as agendaRules from "../../packages/domain/src/whatsapp/agenda.ts";
import * as deepseek from "../../packages/ai-deepseek/src/deepseek-adapter.ts";

describe("native-only production worker boundary", () => {
  test("missing native capability fails closed at construction", () => {
    expect(() => new PostgresAiJobProcessor({} as any, {} as never)).toThrow("converse");
    expect(() => new PostgresAiJobProcessor({} as any, { converse: null } as any)).toThrow("converse");
  });
  test("valid native capability constructs without generation or proposal shims", () => {
    const provider = { converse: async () => ({ message: { role: "assistant" as const, content: "Hola", toolCalls: [] }, providerId: "fixture", usageTokens: 0 }) };
    expect(() => new PostgresAiJobProcessor({} as any, provider)).not.toThrow();
    expect(typeof new DeepSeekAdapter({ apiKey: "fixture" }).converse).toBe("function");
  });
  test("legacy proposal and interpreter surfaces are absent at runtime", () => {
    for (const name of ["AgendaProposalSchema", "AgendaProposalRequestSchema", "hasAgendaProposalProvider"])
      expect(Reflect.has(domain, name)).toBe(false);
    expect(Reflect.has(DeepSeekAdapter.prototype, "proposeAgenda")).toBe(false);
    expect(Reflect.has(agenda.PostgresWhatsAppAgenda.prototype, "process")).toBe(false);
    for (const name of ["isAgendaMessage", "factualQuestion", "renderFactualReply"])
      expect(Reflect.has(agenda, name)).toBe(false);
  });
  test("dead text-generation and regex-intent helpers are deleted", () => {
    expect(Reflect.has(DeepSeekAdapter.prototype, "generate")).toBe(false);
    expect(Reflect.has(deepseek, "buildDeepSeekRequest")).toBe(false);
    expect(Reflect.has(domain, "AI_SYSTEM_INSTRUCTIONS")).toBe(false);
    for (const name of ["isAgendaDialogueFollowup", "customerSelectedStart", "customerChangeChoice", "explicitChange",
      "structuralChangeIntent", "quoteText", "missingFieldText", "agendaTime", "explicitCancel", "explicitNotes"])
      expect(Reflect.has(agendaRules, name)).toBe(false);
  });
});
