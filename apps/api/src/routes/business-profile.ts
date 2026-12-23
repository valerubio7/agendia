import type { FastifyInstance } from "fastify";
import { BusinessProfileSchema } from "@agendia/domain";
import type { TenantRouteContext } from "./context.ts";

export function registerBusinessProfileRoutes(
  app: FastifyInstance,
  { pools, requireTenant, context, fail, tenantWrite }: TenantRouteContext,
) {
  app.get("/me/business-profile", async (request, reply) => {
    const auth = await requireTenant(request, reply);
    return auth
      ? ((await pools.api.run(context(auth, request), (repo) =>
          repo.profile(),
        )) ?? {})
      : undefined;
  });
  app.put("/me/business-profile", async (request, reply) => {
    const auth = await requireTenant(request, reply, true);
    if (!auth) return;
    const parsed = BusinessProfileSchema.safeParse(request.body);
    if (!parsed.success)
      return fail(reply, request, 400, "VALIDATION_FAILED", "Invalid profile fields");
    const profile = parsed.data;
    try {
      await tenantWrite(auth, request, "profile.updated", (repo) =>
        repo.saveFullProfile(auth.business_id!, profile),
      );
      return profile;
    } catch (error) {
      // PostgreSQL TEXT cannot represent NUL (or invalid Unicode encodings).
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "22021" || code === "22P05" || code === "23514")
        return fail(reply, request, 400, "VALIDATION_FAILED", "Invalid profile fields");
      return fail(reply, request, 500, "INTERNAL_ERROR", "Profile update failed");
    }
  });
}
