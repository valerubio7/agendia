import { afterAll, beforeAll, expect, test } from "bun:test";
import { Algorithm, hash } from "@node-rs/argon2";
import { join } from "node:path";
import { buildApi } from "../../apps/api/src/app.ts";
import { createRuntimePools } from "@agendia/db";
import postgres from "postgres";
import { applyPostgresMigrations, createRoleLogin, startTestPostgres, type TestPostgres } from "../support/index.ts";

const origin = "https://panel.agendia.test";
const password = "secure registration password";
let database: TestPostgres;
let pools: ReturnType<typeof createRuntimePools>;
let app: ReturnType<typeof buildApi>;
let admin: { cookie: string; csrf: string };

beforeAll(async () => {
  database = await startTestPostgres();
  await applyPostgresMigrations(database.sql, join(import.meta.dir, "../../packages/db/migrations"));
  await database.sql`insert into auth_identities(normalized_email,password_phc,role) values('admin@example.test',${await hash(password, { algorithm: Algorithm.Argon2id })},'platform_admin')`;
  pools = createRuntimePools(database.container.getConnectionUri());
  app = buildApi({ pools, expectedOrigin: origin });
  const response = await app.inject({ method: "POST", url: "/auth/admin/login", headers: { origin }, payload: { email: "admin@example.test", password } });
  admin = { cookie: String(response.headers["set-cookie"]).split(";")[0]!, csrf: response.json().csrfToken };
}, 120_000);
afterAll(async () => { await app?.close(); await pools?.end(); await database?.stop(); });

let sourceCounter = 0;
const register = (email: string, overrides = {}, source = `10.1.0.${++sourceCounter}`) => app.inject({ method: "POST", url: "/auth/register", headers: { origin, "x-forwarded-for": source }, payload: { name: "My business", email, password, ...overrides } });
const login = (email: string) => app.inject({ method: "POST", url: "/auth/login", headers: { origin }, payload: { email, password } });
const list = () => app.inject({ method: "GET", url: "/admin/registrations", headers: { cookie: admin.cookie } });
const decide = (id: string, decision: "approve" | "reject", authenticated = true) => app.inject({ method: "POST", url: `/admin/registrations/${id}/${decision}`, headers: authenticated ? { origin, cookie: admin.cookie, "x-csrf-token": admin.csrf } : { origin } });

test("registration remains pending without a session until administrator approval", async () => {
  const created = await register("Approve@Example.test");
  expect(created.statusCode).toBe(202);
  expect(created.headers["set-cookie"]).toBeUndefined();
  const pendingLogin = await login("approve@example.test");
  expect(pendingLogin.statusCode).toBe(401);
  expect(pendingLogin.headers["set-cookie"]).toBeUndefined();
  const pending = (await list()).json() as { id: string; email: string }[];
  const request = pending.find(row => row.email === "approve@example.test");
  expect(request).toBeDefined();
  expect(JSON.stringify(pending)).not.toContain(password);
  expect(JSON.stringify(pending)).not.toContain("$argon2");
  expect((await decide(request!.id, "approve", false)).statusCode).toBe(401);
  expect((await decide(request!.id, "approve")).statusCode).toBe(200);
  expect((await login("approve@example.test")).statusCode).toBe(200);
  expect((await list()).json().find((row: { id: string }) => row.id === request!.id)).toBeUndefined();
});

test("administrator can permanently delete a business and release its email", async () => {
  const email = "deleted-business@example.test";
  expect((await register(email)).statusCode).toBe(202);
  const id = ((await list()).json() as { id: string; email: string }[]).find(row => row.email === email)!.id;
  expect((await decide(id, "approve")).statusCode).toBe(200);
  const signedIn = await login(email);
  expect(signedIn.statusCode).toBe(200);
  const businessCookie = String(signedIn.headers["set-cookie"]).split(";")[0]!;
  const headers = { origin, cookie: admin.cookie, "x-csrf-token": admin.csrf };
  const response = await app.inject({ method: "DELETE", url: `/admin/businesses/${id}`, headers });
  expect(response.statusCode).toBe(200);
  expect((await login(email)).statusCode).toBe(401);
  expect((await app.inject({ method: "GET", url: "/auth/session", headers: { cookie: businessCookie } })).statusCode).toBe(401);
  const businesses = (await app.inject({ method: "GET", url: "/admin/businesses", headers: { cookie: admin.cookie } })).json() as { id: string }[];
  expect(businesses.some(row => row.id === id)).toBe(false);
  expect((await register(email)).statusCode).toBe(202);
});

test("concurrent deletion records one audit event and cannot affect another business", async () => {
  const email = "delete-race@example.test";
  const otherEmail = "delete-race-other@example.test";
  for (const address of [email, otherEmail]) expect((await register(address)).statusCode).toBe(202);
  const pending = (await list()).json() as { id: string; email: string }[];
  const id = pending.find(row => row.email === email)!.id;
  const otherId = pending.find(row => row.email === otherEmail)!.id;
  for (const business of [id, otherId]) expect((await decide(business, "approve")).statusCode).toBe(200);
  const [actor] = await database.sql`select id from auth_identities where normalized_email='admin@example.test'`;
  const headers = { origin, cookie: admin.cookie, "x-csrf-token": admin.csrf };
  const remove = () => app.inject({ method: "DELETE", url: `/admin/businesses/${id}`, headers });
  const results = await Promise.all([remove(), remove()]);
  expect(results.map(response => response.statusCode).sort()).toEqual([200, 404]);
  expect((await remove()).statusCode).toBe(404);
  const audit = await database.sql`select business_id,actor_id from audit_events where business_id=${id} and event_type='business.deleted'`;
  expect(Array.from(audit)).toEqual([{ business_id: id, actor_id: String(actor!.id) }]);
  expect((await login(email)).statusCode).toBe(401);
  expect((await login(otherEmail)).statusCode).toBe(200);
  expect((await database.sql`select status from businesses where id=${otherId}`)[0]!.status).toBe("active");
});

test("business deletion requires administrator authentication, origin and CSRF", async () => {
  const email = "delete-protected@example.test";
  expect((await register(email)).statusCode).toBe(202);
  const id = ((await list()).json() as { id: string; email: string }[]).find(row => row.email === email)!.id;
  expect((await decide(id, "approve")).statusCode).toBe(200);
  const signedIn = await login(email);
  expect(signedIn.statusCode).toBe(200);
  const businessCookie = String(signedIn.headers["set-cookie"]).split(";")[0]!;
  const url = `/admin/businesses/${id}`;
  const attempts = [
    { headers: { origin }, status: 401 },
    { headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf }, status: 403 },
    { headers: { origin, cookie: admin.cookie }, status: 403 },
    { headers: { origin, cookie: businessCookie, "x-csrf-token": signedIn.json().csrfToken }, status: 404 },
  ];
  for (const attempt of attempts) {
    const response = await app.inject({ method: "DELETE", url, headers: attempt.headers });
    expect(response.statusCode).toBe(attempt.status);
    expect((await app.inject({ method: "GET", url: "/auth/session", headers: { cookie: businessCookie } })).statusCode).toBe(200);
    const businesses = (await app.inject({ method: "GET", url: "/admin/businesses", headers: { cookie: admin.cookie } })).json() as { id: string }[];
    expect(businesses.some(row => row.id === id)).toBe(true);
  }
  expect((await login(email)).statusCode).toBe(200);
});

test("rejecting a pending request releases the email for a new registration", async () => {
  expect((await register("reject@example.test")).statusCode).toBe(202);
  const pending = (await list()).json() as { id: string; email: string }[];
  const id = pending.find(row => row.email === "reject@example.test")!.id;
  expect((await decide(id, "reject")).statusCode).toBe(200);
  expect((await login("reject@example.test")).statusCode).toBe(401);
  expect((await register("reject@example.test")).statusCode).toBe(202);
  expect((await list()).json().filter((row: { email: string }) => row.email === "reject@example.test")).toHaveLength(1);
});

test("registration validates origin and input; administrative manual creation is unavailable", async () => {
  const invalidOrigin = await app.inject({ method: "POST", url: "/auth/register", payload: { name: "X", email: "x@example.test", password } });
  expect(invalidOrigin.statusCode).toBe(403);
  expect((await register("invalid", { password: "short" })).statusCode).toBe(400);
  const manual = await app.inject({ method: "POST", url: "/admin/businesses", headers: { origin, cookie: admin.cookie, "x-csrf-token": admin.csrf }, payload: { name: "X", userEmail: "manual@example.test", initialPassword: password } });
  expect(manual.statusCode).toBe(404);
});

test("registration accepts an eight-character password and that account can sign in after approval", async () => {
  expect((await register("seven@example.test", { password: "1234567" })).statusCode).toBe(400);
  expect(await database.sql`select 1 from pending_registrations where email='seven@example.test'`).toHaveLength(0);
  expect((await register("eight@example.test", { password: "clave8ch" })).statusCode).toBe(202);
  const request = ((await list()).json() as { id: string; email: string }[]).find(row => row.email === "eight@example.test");
  expect((await decide(request!.id, "approve")).statusCode).toBe(200);
  const signedIn = await app.inject({ method: "POST", url: "/auth/login", headers: { origin }, payload: { email: "eight@example.test", password: "clave8ch" } });
  expect(signedIn.statusCode).toBe(200);
});

test("duplicate pending and existing account registrations cannot replace credentials", async () => {
  expect((await register("duplicate@example.test")).statusCode).toBe(202);
  const accepted = await register("DUPLICATE@example.test", { password: "another secure password" });
  expect(accepted.statusCode).toBe(202);
  expect(JSON.parse(accepted.body)).toEqual({ pending: true });
  expect((await register("admin@example.test", { password: "another secure password" })).statusCode).toBe(202);
  expect(await database.sql`select 1 from pending_registrations where email='admin@example.test'`).toHaveLength(0);
  expect((await database.sql`select count(*)::int n from auth_identities where normalized_email='admin@example.test'`)[0]!.n).toBe(1);
  const rows = (await list()).json() as { id: string; email: string }[];
  const matches = rows.filter(row => row.email === "duplicate@example.test");
  expect(matches).toHaveLength(1);
  expect((await decide(matches[0]!.id, "approve")).statusCode).toBe(200);
  expect((await register("duplicate@example.test", { password: "another secure password" })).statusCode).toBe(202);
  expect((await login("duplicate@example.test")).statusCode).toBe(200);
  expect((await app.inject({ method: "POST", url: "/auth/admin/login", headers: { origin }, payload: { email: "admin@example.test", password } })).statusCode).toBe(200);
});

test("anonymous callers cannot list or decide registrations", async () => {
  expect((await app.inject({ method: "GET", url: "/admin/registrations" })).statusCode).toBe(401);
  expect((await decide("00000000-0000-4000-8000-000000000001", "reject", false)).statusCode).toBe(401);
});

test("real runtime roles cannot read pending hashes or directly mutate registrations", async () => {
  const api = postgres(await createRoleLogin(database, "registration_api_test", "agendia_runtime"));
  const adminDb = postgres(await createRoleLogin(database, "registration_admin_test", "agendia_admin_runtime"));
  try {
    await expect((async () => await api`select * from pending_registrations`)()).rejects.toThrow();
    await expect((async () => await api`delete from pending_registrations`)()).rejects.toThrow();
    await expect((async () => await api`select decide_registration(gen_random_uuid(), true)`)()).rejects.toThrow();
    await expect((async () => await adminDb`select password_phc from pending_registrations`)()).rejects.toThrow();
    await expect((async () => await adminDb`delete from pending_registrations`)()).rejects.toThrow();
    await expect((async () => await adminDb`select submit_registration('X','x@example.test','hash')`)()).rejects.toThrow();
    await expect((async () => await api`select append_runtime_audit(null,'auth.registration_approved','success','api',null,'forged')`)()).rejects.toThrow();
    expect(await adminDb`select id,name,email,created_at from pending_registrations`).toBeDefined();
  } finally { await api.end(); await adminDb.end(); }
});

for (const operation of ["name", "password"] as const) {
  test(`administrator cannot change business ${operation}`, async () => {
    const email = `protected-${operation}@example.test`;
    expect((await register(email)).statusCode).toBe(202);
    const id = ((await list()).json() as { id: string; email: string }[]).find(row => row.email === email)!.id;
    expect((await decide(id, "approve")).statusCode).toBe(200);
    const attempted = await app.inject({ method: "PUT", url: `/admin/businesses/${id}${operation === "password" ? "/user" : ""}`,
      headers: { origin, cookie: admin.cookie, "x-csrf-token": admin.csrf },
      payload: operation === "name" ? { name: "Changed business" } : { password: "replacement password secure" } });
    expect(attempted.statusCode).toBe(404);
    const businesses = (await app.inject({ method: "GET", url: "/admin/businesses", headers: { cookie: admin.cookie } })).json() as { id: string; name: string }[];
    expect(businesses.find(row => row.id === id)?.name).toBe("My business");
    expect((await login(email)).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/auth/login", headers: { origin }, payload: { email, password: "replacement password secure" } })).statusCode).toBe(401);
  });
}

test("business user cannot administer requests; suspension and reactivation still work", async () => {
  expect((await register("suspend@example.test")).statusCode).toBe(202);
  const id = ((await list()).json() as { id: string; email: string }[]).find(row => row.email === "suspend@example.test")!.id;
  expect((await decide(id, "approve")).statusCode).toBe(200);
  const signedIn = await login("suspend@example.test");
  expect(signedIn.statusCode).toBe(200);
  const cookie = String(signedIn.headers["set-cookie"]).split(";")[0]!;
  const csrf = signedIn.json().csrfToken;
  expect((await app.inject({ method: "GET", url: "/admin/registrations", headers: { cookie } })).statusCode).toBe(404);
  expect((await app.inject({ method: "POST", url: `/admin/registrations/${id}/reject`, headers: { origin, cookie, "x-csrf-token": csrf } })).statusCode).toBe(404);
  const status = (value: string) => app.inject({ method: "PUT", url: `/admin/businesses/${id}/status`, headers: { origin, cookie: admin.cookie, "x-csrf-token": admin.csrf }, payload: { status: value } });
  expect((await status("suspended")).statusCode).toBe(200);
  expect((await login("suspend@example.test")).statusCode).toBe(401);
  expect((await app.inject({ method: "GET", url: "/auth/session", headers: { cookie } })).statusCode).toBe(401);
  expect((await status("active")).statusCode).toBe(200);
  expect((await login("suspend@example.test")).statusCode).toBe(200);
});

test("decision requires origin and CSRF and preserves pending state on rejection", async () => {
  expect((await register("csrf@example.test")).statusCode).toBe(202);
  const id = ((await list()).json() as { id: string; email: string }[]).find(row => row.email === "csrf@example.test")!.id;
  expect((await app.inject({ method: "POST", url: `/admin/registrations/${id}/reject`, headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf } })).statusCode).toBe(403);
  expect((await app.inject({ method: "POST", url: `/admin/registrations/${id}/reject`, headers: { origin, cookie: admin.cookie } })).statusCode).toBe(403);
  expect(((await list()).json() as { id: string }[]).some(row => row.id === id)).toBe(true);
  expect((await decide(id, "reject")).statusCode).toBe(200);
});

test("approval conflict leaves an existing identity and request intact", async () => {
  expect((await register("collision@example.test")).statusCode).toBe(202);
  const id = ((await list()).json() as { id: string; email: string }[]).find(row => row.email === "collision@example.test")!.id;
  await database.sql`insert into auth_identities(normalized_email,password_phc,role) values('collision@example.test',${await hash(password, { algorithm: Algorithm.Argon2id })},'platform_admin')`;
  const before = await database.sql`select count(*)::int count from audit_events where event_type='auth.registration_approved'`;
  expect((await decide(id, "approve")).statusCode).toBe(409);
  expect((await database.sql`select count(*)::int count from audit_events where event_type='auth.registration_approved'`)[0]!.count).toBe(before[0]!.count);
  expect(((await list()).json() as { id: string }[]).some(row => row.id === id)).toBe(true);
  expect((await database.sql`select id from businesses where id=${id}`).length).toBe(0);
  expect((await app.inject({ method: "POST", url: "/auth/admin/login", headers: { origin }, payload: { email: "collision@example.test", password } })).statusCode).toBe(200);
  expect((await decide(id, "reject")).statusCode).toBe(200);
});

test("concurrent duplicate registrations yield only one pending request", async () => {
  const results = await Promise.all([register("parallel@example.test"), register("PARALLEL@example.test")]);
  expect(results.map(result => result.statusCode).sort()).toEqual([202, 202]);
  expect(((await list()).json() as { email: string }[]).filter(row => row.email === "parallel@example.test")).toHaveLength(1);
});

test("a source IP exhausts its own registration bucket without spending the global one", async () => {
  await database.sql`update registration_throttle set attempts=0,resets_at=clock_timestamp()+interval '1 minute'`;
  const source = "203.0.113.77";
  const codes: number[] = [];
  for (let i = 0; i < 21; i++) codes.push((await register(`ip-${i}@example.test`, {}, source)).statusCode);
  expect(codes.filter(code => code === 202)).toHaveLength(20);
  expect(codes.at(-1)).toBe(429);
  expect((await database.sql`select attempts from registration_throttle`)[0]!.attempts).toBe(20);
  expect((await register("other-ip@example.test", {}, "203.0.113.78")).statusCode).toBe(202);
  await database.sql`update registration_throttle set attempts=0,resets_at=clock_timestamp()`;
});

test("registration input bounds and separate pre-hash admission preserve login", async () => {
  expect((await register("length@example.test", { name: "x".repeat(161) })).statusCode).toBe(400);
  expect((await register("length@example.test", { password: "x".repeat(1025) })).statusCode).toBe(400);
  await database.sql`update registration_throttle set attempts=30,resets_at=clock_timestamp()+interval '1 minute'`;
  try {
    const denied = await register("throttled@example.test");
    expect(denied.statusCode).toBe(429);
    expect(denied.headers["set-cookie"]).toBeUndefined();
    expect(((await list()).json() as { email: string }[]).some(row => row.email === "throttled@example.test")).toBe(false);
    expect((await app.inject({ method: "POST", url: "/auth/admin/login", headers: { origin }, payload: { email: "admin@example.test", password } })).statusCode).toBe(200);
  } finally { await database.sql`update registration_throttle set attempts=0,resets_at=clock_timestamp()`; }
});

test("concurrent approval and rejection cannot both succeed", async () => {
  await register("race@example.test");
  const id = ((await list()).json() as { id: string; email: string }[]).find(row => row.email === "race@example.test")!.id;
  const results = await Promise.all([decide(id, "approve"), decide(id, "reject")]);
  expect(results.filter(response => response.statusCode === 200)).toHaveLength(1);
  expect(results.filter(response => response.statusCode === 404)).toHaveLength(1);
});
