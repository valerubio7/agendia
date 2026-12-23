import { verify } from "@node-rs/argon2";
import { createHash } from "node:crypto";

export const digestOpaqueToken = (token: string) => createHash("sha256").update(token).digest("hex");
// Separate the recoverable CSRF value from the stored session digest; no new secret storage.
export const deriveSessionCsrf = (token: string) => createHash("sha256").update("agendia:session-csrf:v1\0").update(token).digest("hex");
// Same Argon2id work for absent/disabled accounts; this is a public dummy PHC, not a credential.
const DUMMY_PASSWORD_PHC = "$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQxMjM0NTY3OA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
export const verifyLoginPassword = (phc: string | undefined, password: string) => verify(phc ?? DUMMY_PASSWORD_PHC, password);
export function sessionCookie(value: string, expires?: Date) { return { name: "__Host-agendia_session", value, secure: true, httpOnly: true, sameSite: "lax" as const, path: "/", ...(expires ? { expires } : {}) }; }
export function validateMutationRequest(input: { origin?: string; expectedOrigin: string; csrfHeader?: string; csrfSession?: string; sessionToken?: string }): boolean {
  return input.origin === input.expectedOrigin && Boolean(input.csrfHeader) &&
    (input.csrfHeader === input.csrfSession || Boolean(input.sessionToken && input.csrfHeader === deriveSessionCsrf(input.sessionToken)));
}
