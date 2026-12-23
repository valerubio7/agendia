import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { Algorithm, hash } from "@node-rs/argon2";
import { randomBytes } from "node:crypto";
import { digestOpaqueToken, deriveSessionCsrf, verifyLoginPassword, sessionCookie } from "@agendia/auth";
import { tenantContext } from "@agendia/db";
import { COOKIE, type HttpAuth } from "../auth/http-auth.ts";
import type { TenantRouteContext } from "./context.ts";

export function registerAuthRoutes(
  app: FastifyInstance,
  { pools, context, fail, originOk, session, mutation, activity, absoluteTtl, idleTtl, credentials }: Pick<TenantRouteContext, "pools" | "context" | "fail"> & HttpAuth & {
    absoluteTtl: number | undefined;
    idleTtl: number | undefined;
    credentials: z.ZodType<{ email: string; password: string; remember?: boolean | undefined }>;
  },
) {
  app.post("/auth/register", async (request, reply) => {
    if (!originOk(request)) return fail(reply, request, 403, "FORBIDDEN", "Origin rejected");
    const parsed = z.object({ name: z.string().trim().min(1).max(160), email: z.string().trim().email().max(254), password: z.string().min(16).max(1024) }).safeParse(request.body);
    if (!parsed.success || parsed.data.name.includes("\0")) return fail(reply, request, 400, "VALIDATION_FAILED", "Invalid registration data");
    const admitted = await pools.api.run(undefined, repo => repo.admitRegistration(digestOpaqueToken(request.ip))).catch(() => false);
    if (!admitted) {
      reply.header("retry-after", "60");
      return fail(reply, request, 429, "FORBIDDEN", "Too many registration attempts");
    }
    try {
      const email = parsed.data.email.toLowerCase();
      const phc = await hash(parsed.data.password, { algorithm: Algorithm.Argon2id });
      await pools.api.run(undefined, async repo => {
        const ok = await repo.submitRegistration(parsed.data.name, email, phc);
        if (ok) await repo.appendRuntimeAudit(null, { code: "auth.registration_submitted", outcome: "success", source: "api", requestId: request.id });
        return ok;
      });
      // Same answer for new and already-known emails: the response must not reveal account existence.
      return reply.code(202).send({ pending: true });
    } catch {
      return fail(reply, request, 500, "INTERNAL_ERROR", "Registration failed");
    }
  });
  const login = async (request: FastifyRequest, reply: FastifyReply, adminEntrance: boolean) => {
    if (!originOk(request))
      return fail(reply, request, 403, "FORBIDDEN", "Origin rejected");
    try {
      const body = credentials.parse(request.body),
        normalized = body.email.trim().toLowerCase();
      // Origin was checked first. Database failure and exhaustion both fail closed before hash work.
      const admitted = await pools.api.run(undefined, repo => repo.admitLogin(digestOpaqueToken(normalized), digestOpaqueToken(request.ip))).catch(() => false);
      if (!admitted) {
        reply.header("retry-after", "900");
        return fail(reply, request, 429, "FORBIDDEN", "Too many login attempts");
      }
      const identity = await pools.api.run(undefined, (repo) =>
        repo.authIdentity(normalized),
      );
      const validPassword = await verifyLoginPassword(identity?.password_phc, body.password);
      if (
        !identity?.active ||
        identity.business_status === "suspended" ||
        (!adminEntrance && identity.role === "platform_admin") ||
        !validPassword
      ) {
        await pools.api.run(
          identity?.business_id
            ? tenantContext({
                businessId: identity.business_id,
                actorId: identity.id,
                role: identity.role,
                requestId: request.id,
              })
            : undefined,
          (repo) =>
            repo.appendRuntimeAudit(identity?.business_id ?? null, {
              code: "auth.login_failed",
              outcome: "denied",
              source: "api",
              ...(identity?.id ? { actorId: identity.id } : {}),
              requestId: request.id,
            }),
        );
        return fail(
          reply,
          request,
          401,
          "UNAUTHENTICATED",
          "Invalid credentials",
        );
      }
      const token = randomBytes(32).toString("hex"),
        csrf = deriveSessionCsrf(token),
        now = Date.now();
      const admin = identity.role === "platform_admin";
      const remembered = body.remember === true;
      const duration = idleTtl ?? (admin ? (remembered ? 86400_000 : 30 * 60_000) : (remembered ? 30 * 86400_000 : 2 * 86400_000));
      const absolute = new Date(now);
      if (absoluteTtl !== undefined) absolute.setTime(now + absoluteTtl);
      else if (admin || !remembered) absolute.setTime(now + (admin && !remembered ? 8 * 3600_000 : 7 * 86400_000));
      else {
        const day = absolute.getUTCDate();
        absolute.setUTCDate(1);
        absolute.setUTCMonth(absolute.getUTCMonth() + 7, 0);
        absolute.setUTCDate(Math.min(day, absolute.getUTCDate()));
      }
      await pools.api.run(
        identity.business_id
          ? tenantContext({
              businessId: identity.business_id,
              actorId: identity.id,
              role: identity.role,
              requestId: request.id,
            })
          : undefined,
        async (repo) => {
          await repo.createSession({
            identityId: identity.id,
            tokenHash: digestOpaqueToken(token),
            csrfHash: digestOpaqueToken(csrf),
            absolute,
            idle: new Date(Math.min(now + duration, absolute.getTime())),
            idleTtl: duration,
          });
          await repo.appendRuntimeAudit(identity.business_id, {
            code: "auth.login",
            outcome: "success",
            source: "api",
            actorId: identity.id,
            requestId: request.id,
          });
        },
      );
      const c = sessionCookie(token, remembered ? absolute : undefined);
      reply.setCookie(c.name, c.value, c);
      return { csrfToken: csrf };
    } catch {
      return fail(
        reply,
        request,
        401,
        "UNAUTHENTICATED",
        "Invalid credentials",
      );
    }
  };
  app.post("/auth/login", (request, reply) => login(request, reply, false));
  app.post("/auth/admin/login", (request, reply) => login(request, reply, true));
  app.post("/auth/csrf", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!originOk(request) || request.headers["x-csrf-bootstrap"] !== "1")
      return fail(reply, request, 403, "FORBIDDEN", "Origin or bootstrap header rejected");
    if (!await session(request))
      return fail(reply, request, 401, "UNAUTHENTICATED", "Authentication required");
    // No rotation: legacy random tokens remain valid alongside this stable per-session value.
    return { csrfToken: deriveSessionCsrf(request.cookies[COOKIE]!) };
  });
  app.get("/auth/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = await session(request);
    return auth
      ? { role: auth.role, businessId: auth.business_id, identityId: auth.identity_id, sessionId: auth.session_id }
      : fail(reply, request, 401, "UNAUTHENTICATED", "Authentication required");
  });
  app.post("/auth/activity", async (request, reply) => {
    const auth = await mutation(request, reply);
    if (!auth) return;
    if (!await activity(auth)) return fail(reply, request, 401, "UNAUTHENTICATED", "Authentication required");
    return reply.code(204).send();
  });
  app.post("/auth/logout", async (request, reply) => {
    const auth = await mutation(request, reply);
    if (!auth) return;
    await pools.api.run(
      auth.business_id ? context(auth, request) : undefined,
      async (repo) => {
        await repo.revokeSession(digestOpaqueToken(request.cookies[COOKIE]!));
        await repo.appendRuntimeAudit(auth.business_id, {
          code: "auth.logout",
          outcome: "success",
          source: "api",
          actorId: auth.identity_id,
          requestId: request.id,
        });
      },
    );
    reply.clearCookie(COOKIE, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
    });
    return reply.code(204).send();
  });
}
