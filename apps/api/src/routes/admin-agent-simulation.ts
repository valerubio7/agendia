import { randomUUID } from "node:crypto";
import type { FastifyInstance, RouteShorthandOptions } from "fastify";
import { z } from "zod";
import { tenantContext } from "@agendia/db";
import type { ConversationSummarizer, ToolConversationProvider } from "@agendia/domain";
import { AgentSimulation, postgresSimulationReads } from "../../../message-worker/src/agent/simulation.ts";
import type { TenantRouteContext } from "./context.ts";

const ttlMs = 30 * 60_000;
const maxChats = 128;
const maxTurns = 40;
const id = z.uuid().transform(value => value.toLowerCase());
const businessParams = z.object({ id });
const messageParams = businessParams.extend({ simulationId: id });
const message = z.strictObject({ text: z.string().max(4000).refine(text => text.trim().length > 0) });
const path = "/admin/businesses/:id/simulations";

type Chat = {
  owner: string;
  businessId: string;
  simulation: AgentSimulation;
  expiresAt: number;
  inFlight: boolean;
  turns: number;
};

export function registerAdminAgentSimulationRoutes(app: FastifyInstance,
  { pools, fail, requireAdmin, provider, summarizer }: Pick<TenantRouteContext, "pools" | "fail"> & {
    requireAdmin: TenantRouteContext["requireTenant"];
    provider: ToolConversationProvider | undefined;
    summarizer: ConversationSummarizer | undefined;
  }) {
  const chats = new Map<string, Chat>();
  const purgeExpired = () => {
    const now = Date.now();
    for (const [key, chat] of chats)
      if (chat.expiresAt <= now && !chat.inFlight) chats.delete(key);
  };
  if (provider) {
    const timer = setInterval(purgeExpired, 60_000).unref();
    app.addHook("onClose", async () => { clearInterval(timer); chats.clear(); });
  }

  const options: RouteShorthandOptions = {
    bodyLimit: 32 * 1024,
    onRequest: async (_request, reply) => { reply.header("cache-control", "no-store"); },
    errorHandler: (error, request, reply) => {
      const status = error.statusCode ?? 500;
      if (status >= 400 && status < 500)
        return fail(reply, request, status, "VALIDATION_FAILED", "Invalid simulation request");
      return fail(reply, request, 500, "INTERNAL_ERROR", "Simulation operation failed");
    },
  };
  const businessExists = (businessId: string) => pools.admin.run(undefined, repo => repo.business(businessId));

  app.post(path, options, async (request, reply) => {
    const auth = await requireAdmin(request, reply, true);
    if (!auth) return;
    if (request.body !== undefined)
      return fail(reply, request, 400, "VALIDATION_FAILED", "Invalid simulation creation body");
    const params = businessParams.safeParse(request.params);
    if (!params.success || !await businessExists(params.data.id))
      return fail(reply, request, 404, "NOT_FOUND", "Resource not found");
    if (!provider) return fail(reply, request, 503, "INTERNAL_ERROR", "Agent simulation unavailable");
    purgeExpired();
    if (chats.size >= maxChats) return fail(reply, request, 409, "CONFLICT", "Simulation capacity reached");

    const businessId = params.data.id, simulationId = randomUUID();
    const context = tenantContext({ businessId, actorId: auth.identity_id, role: auth.role, requestId: request.id });
    // The tenant pool exposes existing RLS-scoped reads; the engine owns all simulated writes in memory.
    const simulation = new AgentSimulation(postgresSimulationReads(pools.api, context), provider, undefined, summarizer);
    chats.set(simulationId, { owner: auth.session_id, businessId, simulation, expiresAt: Date.now() + ttlMs, inFlight: false, turns: 0 });
    return reply.code(201).send({ simulationId });
  });

  app.post(`${path}/:simulationId/messages`, options, async (request, reply) => {
    const auth = await requireAdmin(request, reply, true);
    if (!auth) return;
    const params = messageParams.safeParse(request.params);
    if (!params.success) return fail(reply, request, 404, "NOT_FOUND", "Resource not found");
    const { id: businessId, simulationId } = params.data;
    const chat = chats.get(simulationId);
    if (!chat || chat.owner !== auth.session_id || chat.businessId !== businessId || chat.expiresAt <= Date.now())
      return fail(reply, request, 404, "NOT_FOUND", "Resource not found");
    const parsed = message.safeParse(request.body);
    if (!parsed.success) return fail(reply, request, 400, "VALIDATION_FAILED", "Invalid simulation message");
    if (chat.inFlight) return fail(reply, request, 409, "CONFLICT", "Simulation turn already in progress");
    if (chat.turns >= maxTurns) return fail(reply, request, 409, "CONFLICT", "Simulation turn limit reached");

    chat.inFlight = true;
    const controller = new AbortController();
    const expiry = setTimeout(() => controller.abort(), chat.expiresAt - Date.now()).unref();
    try {
      if (!await businessExists(businessId)) {
        chats.delete(simulationId);
        return fail(reply, request, 404, "NOT_FOUND", "Resource not found");
      }
      if (chat.expiresAt <= Date.now()) return fail(reply, request, 404, "NOT_FOUND", "Resource not found");
      const { text } = await chat.simulation.turn(parsed.data.text, request.id, controller.signal);
      if (chat.expiresAt <= Date.now()) return fail(reply, request, 404, "NOT_FOUND", "Resource not found");
      chat.turns++;
      return { text };
    } catch {
      if (chat.expiresAt <= Date.now()) return fail(reply, request, 404, "NOT_FOUND", "Resource not found");
      return fail(reply, request, 500, "INTERNAL_ERROR", "Simulation message failed");
    } finally {
      clearTimeout(expiry);
      chat.inFlight = false;
      if (chat.expiresAt <= Date.now()) chats.delete(simulationId);
    }
  });
}
