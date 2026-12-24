import { describe, expect, test } from "bun:test";
import { sessionCookie, validateMutationRequest } from "../../packages/auth/src/index.ts";

describe("opaque authentication", () => {
  test("enforces host-only cookie, CSRF and strict origin", () => {
    expect(sessionCookie("token")).toMatchObject({ name: "__Host-agendia_session", secure: true, httpOnly: true, sameSite: "lax", path: "/" });
    expect(validateMutationRequest({ origin: "https://panel.agendia.test", expectedOrigin: "https://panel.agendia.test", csrfHeader: "csrf", csrfSession: "csrf" })).toBe(true);
    expect(validateMutationRequest({ origin: "https://evil.test", expectedOrigin: "https://panel.agendia.test", csrfHeader: "csrf", csrfSession: "csrf" })).toBe(false);
  });

  test("unknown-account verification performs valid dummy Argon2id work", async () => {
    const { verifyLoginPassword } = await import("../../packages/auth/src/index.ts");
    await expect(verifyLoginPassword(undefined, "unknown account password")).resolves.toBe(false);
  });

  test("stable recovery tokens coexist with previously issued random CSRF tokens", async () => {
    const { deriveSessionCsrf } = await import("../../packages/auth/src/index.ts");
    const login = { token: "a".repeat(64) };
    expect(deriveSessionCsrf(login.token)).not.toBe(login.token);
    expect(deriveSessionCsrf(login.token)).not.toBe(deriveSessionCsrf("another-session"));
    const old = "old-random-csrf";
    for (const csrfHeader of [old, deriveSessionCsrf(login.token)]) {
      expect(validateMutationRequest({ origin: "https://panel.test", expectedOrigin: "https://panel.test", csrfHeader, csrfSession: old, sessionToken: login.token })).toBe(true);
      expect(validateMutationRequest({ origin: "https://evil.test", expectedOrigin: "https://panel.test", csrfHeader, csrfSession: old, sessionToken: login.token })).toBe(false);
    }
  });
});
