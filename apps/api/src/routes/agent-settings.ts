import type { FastifyInstance } from "fastify";
import { AgentConfigInputSchema } from "@agendia/domain";
import type { TenantRouteContext } from "./context.ts";

export function registerAgentSettingsRoutes(
  app: FastifyInstance,
  { pools, requireTenant, context, fail, tenantWrite }: TenantRouteContext,
) {
  app.get("/me/agent", async (request, reply) => {
    const auth = await requireTenant(request, reply);
    return auth
      ? ((await pools.api.run(context(auth, request), (repo) =>
          repo.agent(),
        )) ?? {})
      : undefined;
  });
  app.put("/me/agent", async (request, reply) => {
    const auth = await requireTenant(request, reply, true);
    if (!auth) return;
    const parsed = AgentConfigInputSchema.safeParse(request.body);
    if (!parsed.success)
      return fail(reply, request, 400, "VALIDATION_FAILED", "Invalid agent fields");
    try {
      const { expectedRevision, ...fields } = parsed.data;
      const saved = await tenantWrite<object | null>(
        auth,
        request,
        "agent.updated",
        (repo) =>
          repo.saveFullAgent(auth.business_id!, fields, expectedRevision),
      );
      return (
        saved ?? fail(reply, request, 409, "CONFLICT", "Revision conflict")
      );
    } catch (error) {
      // PostgreSQL TEXT cannot represent NUL (or invalid Unicode encodings).
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "22021" || code === "22P05" || code === "23514")
        return fail(reply, request, 400, "VALIDATION_FAILED", "Invalid agent fields");
      return fail(reply, request, 500, "INTERNAL_ERROR", "Agent settings update failed");
    }
  });
}
