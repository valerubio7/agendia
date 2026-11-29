import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { hash, Algorithm } from "@node-rs/argon2";
import { createRuntimePools, tenantContext } from "@agendia/db";
import { AGENT_SYSTEM_PROMPT, type ConversationSummaryRequest, type ConversationToolCall,
  type ToolConversationProvider, type ToolConversationRequest } from "@agendia/domain";
import { buildApi, createProductionApi } from "../../apps/api/src/index.ts";
import { applyPostgresMigrations, createRoleLogin, startTestPostgres, type TestPostgres } from "../support/postgres.ts";

const origin = "https://panel.agendia.test";
const password = "correct horse battery staple";
const business = randomUUID(), otherBusiness = randomUUID(), service = randomUUID(), resource = randomUUID();
const day = "2035-04-02", start = `${day}T10:00:00-03:00`, busy = `${day}T11:00:00-03:00`;
const createUrl = (id = business) => `/admin/businesses/${id}/simulations`;
const messageUrl = (simulationId: string, id = business) => `${createUrl(id)}/${simulationId}/messages`;
const ok = (text: string | null) => JSON.stringify({ text });
const tool = (name: string, args: ConversationToolCall["arguments"] = {}) => ({ name, arguments: args });
const result = (request: ToolConversationRequest) => JSON.parse(request.messages.at(-1)!.content!);
const userTexts = (request: ToolConversationRequest) => request.messages.slice(2).filter(message => message.role === "user").map(message => message.content);
let script: (request: ToolConversationRequest) => string | ReturnType<typeof tool> | Promise<string> = () => ok(null);
let providerCalls = 0;
const summaryRequests: ConversationSummaryRequest[] = [];
const summary = { facts: ["Solo puede después del trabajo."], requests: [], commitments: [], preferences: [], openItems: [] };
const provider: ToolConversationProvider = { converse: async request => {
  const id = `call_${++providerCalls}`;
  const step = await script(request);
  return { providerId: "internal-provider-id", usageTokens: 1, message: { role: "assistant",
    content: typeof step === "string" ? step : null,
    toolCalls: typeof step === "string" ? [] : [{ id, ...step }] } };
} };
let db: TestPostgres, pools: ReturnType<typeof createRuntimePools>, app: ReturnType<typeof buildApi>;
let runtimeUrls: { api: string; admin: string };
type Headers = { origin?: string; cookie?: string; "x-csrf-token"?: string };
let admin: Headers, anotherLogin: Headers, tenant: Headers;
const post = (url: string, headers: Headers = admin, payload?: object) => app.inject({
  method: "POST", url, headers, ...(payload ? { payload } : {}),
});
const login = async (email: string, platform: boolean): Promise<Headers> => {
  const response = await post(platform ? "/auth/admin/login" : "/auth/login", { origin }, { email, password });
  expect(response.statusCode).toBe(200);
  return { origin, cookie: String(response.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": response.json().csrfToken };
};

beforeAll(async () => {
  db = await startTestPostgres();
  await applyPostgresMigrations(db.sql, join(import.meta.dir, "../../packages/db/migrations"));
  runtimeUrls = {
    api: await createRoleLogin(db, "simulation_api_test", "agendia_runtime"),
    admin: await createRoleLogin(db, "simulation_admin_test", "agendia_admin_runtime"),
  };
  pools = createRuntimePools({ ...runtimeUrls, manager: runtimeUrls.api, worker: runtimeUrls.api });
  app = buildApi({ pools, expectedOrigin: origin, simulationProvider: provider,
    simulationSummarizer: { summarize: async request => { summaryRequests.push(request); return summary; } } });
  const phc = await hash(password, { algorithm: Algorithm.Argon2id });
  const schedule = db.sql.json(Object.fromEntries(Array.from({ length: 7 }, (_, day) => [day, [{ startMinute: 540, endMinute: 720 }]])));
  await db.sql`insert into businesses(id,name) values (${business},'Local A'),(${otherBusiness},'Local B')`;
  await db.sql`insert into business_profiles(business_id,display_name) values (${business},'Local A'),(${otherBusiness},'Local B')`;
  await db.sql`insert into business_calendars(business_id,weekly_schedule) values (${business},${schedule})`;
  await db.sql`insert into services(id,business_id,name,duration_minutes,price_ars) values (${service},${business},'Corte',30,1500)`;
  await db.sql`insert into resources(id,business_id,name,weekly_schedule) values (${resource},${business},'Ana',${schedule})`;
  await db.sql`insert into resource_services(business_id,resource_id,service_id) values (${business},${resource},${service})`;
  const actor = randomUUID();
  await db.sql`insert into auth_identities(id,normalized_email,password_phc,role,business_id)
    values (${actor},'tenant@example.test',${phc},'business_user',${business}),
           (${randomUUID()},'admin@example.test',${phc},'platform_admin',null)`;
  await pools.api.run(tenantContext({ businessId: business, actorId: actor, requestId: randomUUID(), role: "business_user" }),
    repo => repo.createAppointment(business, { serviceId: service, resourceId: resource, startRaw: busy,
      newClient: { name: "Cliente real", phone: "+5491123456789" } }, { now: "2035-04-01T00:00:00Z", origin: "manual" }));
  admin = await login("admin@example.test", true);
  anotherLogin = await login("admin@example.test", true);
  tenant = await login("tenant@example.test", false);
}, 120_000);
afterAll(async () => { await app?.close(); await pools?.end(); await db?.stop(); });

function status(response: Awaited<ReturnType<typeof post>>, expected: number, code: string, message: string) {
  expect(response.statusCode).toBe(expected);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json<unknown>()).toEqual({ code, message, requestId: expect.any(String) });
}
const missing = (response: Awaited<ReturnType<typeof post>>) => status(response, 404, "NOT_FOUND", "Resource not found");
async function create() {
  const response = await post(createUrl());
  expect(response.statusCode).toBe(201);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json<unknown>()).toEqual({ simulationId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  return response.json<{ simulationId: string }>().simulationId;
}
async function send(id: string, text: string, expected: string | null) {
  const response = await post(messageUrl(id), admin, { text });
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json<unknown>()).toEqual({ text: expected });
}
async function productionState() {
  const tables = ["businesses", "business_profiles", "agent_configs", "appointments", "clients", "messages", "conversations",
    "outbound_commands", "whatsapp_agenda_dialogues", "whatsapp_agenda_receipts", "audit_events", "outbox_events", "web_sessions"];
  return Promise.all(tables.map(async table => (await db.sql`select to_jsonb(t) row from ${db.sql(table)} t`).map(row => JSON.stringify(row)).sort()));
}

test("simulation routes require admin, origin and CSRF and bind to the exact login and business", async () => {
  const before = await productionState();
  const id = await create(), calls = providerCalls;
  for (const url of [createUrl(), messageUrl(id)]) {
    const body = url === createUrl() ? undefined : { text: "Hola" };
    status(await post(url, {}, body), 401, "UNAUTHENTICATED", "Authentication required");
    missing(await post(url, tenant, body));
    for (const headers of [{ ...admin, origin: "https://other.test" }, { ...admin, "x-csrf-token": "wrong" }, { cookie: admin.cookie! }])
      status(await post(url, headers, body), 403, "FORBIDDEN", "Mutation protection failed");
  }
  missing(await post(createUrl(randomUUID())));
  missing(await post(messageUrl(id, otherBusiness), admin, { text: "Hola" }));
  missing(await post(messageUrl(id), anotherLogin, { text: "Hola" }));
  missing(await post(messageUrl("malformed"), admin, { text: "Hola" }));
  for (const body of [{}, { text: "  \n " }, { text: "x".repeat(4001) }, { text: "Hola", businessId: otherBusiness }])
    status(await post(messageUrl(id), admin, body), 400, "VALIDATION_FAILED", "Invalid simulation message");
  expect(providerCalls).toBe(calls);
  expect(await productionState()).toEqual(before);
});

test("live availability, simulated booking and cancellation stay local; a new chat starts empty", async () => {
  const before = await productionState();
  const id = await create();
  const slots = (localBusy: boolean) => (request: ToolConversationRequest) => {
    const last = request.messages.at(-1)!;
    expect(request.messages[0]).toEqual({ role: "system", content: AGENT_SYSTEM_PROMPT });
    expect(JSON.parse(request.messages[1]!.content!).business.displayName).toBe("Local A");
    if (last.role !== "tool") return tool("availability", { serviceId: service, date: day });
    const items = result(request).data.items as { startsAt: string }[];
    const offers = (stamp: string) => items.some(item => Date.parse(item.startsAt) === Date.parse(stamp));
    expect(offers(busy)).toBe(false);
    expect(offers(start)).toBe(!localBusy);
    return ok("Estos son los horarios.");
  };
  script = slots(false);
  await send(id, "¿Qué horarios hay?", "Estos son los horarios.");
  script = request => request.messages.at(-1)!.role !== "tool" ? tool("prepare_booking", { serviceId: service, startsAt: start }) :
    JSON.stringify({ text: "Tengo a las 10.", presentedQuoteReference: result(request).presentationReference });
  await send(id, "Mi nombre es María Pérez", "Tengo a las 10.");
  script = request => {
    if (request.messages.at(-1)!.role !== "tool") return tool("confirm_quote");
    expect(result(request)).toMatchObject({ status: "staged_action" });
    return ok("Listo, está reservado.");
  };
  await send(id, "confirmo", "Listo, está reservado.");
  script = slots(true);
  await send(id, "¿Qué otros horarios hay?", "Estos son los horarios.");
  const fresh = await create();
  expect(fresh).not.toBe(id);
  let appointmentId = "";
  script = request => {
    const last = request.messages.at(-1)!;
    const freshChat = userTexts(request)[0] === "Estoy empezando otra conversación";
    if (freshChat) expect(new Set(userTexts(request))).toEqual(new Set(["Estoy empezando otra conversación"]));
    if (last.role !== "tool") return tool("owned_appointments");
    const items = result(request).data.items;
    expect(items).toHaveLength(freshChat ? 0 : 1);
    if (!freshChat) appointmentId = items[0].id;
    return ok(null);
  };
  await send(fresh, "Estoy empezando otra conversación", null);
  await send(id, "Mis turnos", null);
  script = request => {
    if (request.messages.at(-1)!.role !== "tool") return tool("owned_appointment", { appointmentId });
    const current = result(request);
    if (current.status === "data") return tool("cancel", { appointmentId,
      binding: { evidence: "Cancelar mi turno", evidenceReference: current.data.cancellationReference } });
    expect(current).toMatchObject({ status: "staged_action", appointment: { id: appointmentId, state: "cancelled" } });
    return ok("Turno cancelado.");
  };
  await send(id, "Cancelar mi turno", "Turno cancelado.");
  script = slots(false);
  await send(id, "¿Qué horarios quedaron?", "Estos son los horarios.");
  expect(await productionState()).toEqual(before);
});

test("long API chats pass committed turns to the summarizer and use its summary only in that chat", async () => {
  const before = await productionState(), firstSummary = summaryRequests.length;
  const id = await create();
  const texts = ["Solo puedo después del trabajo.", "x".repeat(3800), "y".repeat(3800), "z".repeat(400)];
  script = () => ok("Entiendo.");
  for (const text of texts) await send(id, text, "Entiendo.");
  expect(summaryRequests).toHaveLength(firstSummary);

  const promptSummaries: unknown[] = [];
  script = request => {
    const context = JSON.parse(request.messages[1]!.content!);
    promptSummaries.push(context.summary);
    return ok("Probemos con ese horario.");
  };
  await send(id, "¿Qué horario me conviene?", "Probemos con ese horario.");
  await send(await create(), "Hola, recién empiezo.", "Probemos con ese horario.");
  expect(summaryRequests.slice(firstSummary)).toEqual([{
    prior: null, correlationId: expect.stringMatching(/^summary:.+:8$/),
    messages: texts.flatMap((text, index) => [
      { sequence: index * 2 + 1, role: "customer", text },
      { sequence: index * 2 + 2, role: "agent", text: "Entiendo." },
    ]),
  }]);
  expect(promptSummaries).toEqual([summary, null]);
  expect(await productionState()).toEqual(before);
});

test("provider failures are safe, do not consume a turn, and chats expire and cap turns", async () => {
  const id = await create(), expiring = await create();
  script = () => { throw new Error("provider-internal-secret"); };
  status(await post(messageUrl(id), admin, { text: "intento rechazado" }), 500, "INTERNAL_ERROR", "Simulation message failed");
  script = request => {
    expect(userTexts(request)).not.toContain("intento rechazado");
    return ok(null);
  };
  for (let i = 0; i < 40; i++) await send(id, "Hola", null);
  const calls = providerCalls;
  status(await post(messageUrl(id), admin, { text: "Hola" }), 409, "CONFLICT", "Simulation turn limit reached");
  const expired = Date.now() + 31 * 60_000;
  const clock = spyOn(Date, "now").mockReturnValue(expired);
  try { missing(await post(messageUrl(expiring), admin, { text: "Hola" })); }
  finally { clock.mockRestore(); }
  expect(providerCalls).toBe(calls);
});

test("capacity is bounded without evicting live chats and overlapping turns do not reach the provider", async () => {
  const isolated = buildApi({ pools, expectedOrigin: origin, simulationProvider: provider });
  const startChat = () => isolated.inject({ method: "POST", url: createUrl(), headers: admin });
  try {
    const first = await startChat();
    expect(first.statusCode).toBe(201);
    const url = messageUrl(first.json<{ simulationId: string }>().simulationId);
    for (const payload of [{ text: "ignored" }, ["ignored"]]) {
      const rejected = await isolated.inject({ method: "POST", url: createUrl(), headers: admin, payload });
      status(rejected, 400, "VALIDATION_FAILED", "Invalid simulation creation body");
    }
    for (let i = 1; i < 128; i++) expect((await startChat()).statusCode).toBe(201);
    status(await startChat(), 409, "CONFLICT", "Simulation capacity reached");
    let enter!: () => void, finish!: (value: string) => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<string>(resolve => { finish = resolve; });
    script = () => { enter(); return held; };
    const message = () => isolated.inject({ method: "POST", url, headers: admin, payload: { text: "Hola" } });
    const calls = providerCalls;
    const pending = message();
    try {
      await Promise.race([entered, pending.then(response => { throw new Error(`Turn ended before provider: ${response.statusCode}`); })]);
      status(await message(), 409, "CONFLICT", "Simulation turn already in progress");
      expect(providerCalls).toBe(calls + 1);
    } finally { finish(ok(null)); }
    expect((await pending).json<unknown>()).toEqual({ text: null });
  } finally { await isolated.close(); }
});

test("production API boots without an AI key and existing admin reads are unchanged", async () => {
  const runtime = createProductionApi({ NODE_ENV: "production", DATABASE_URL: runtimeUrls.api, ADMIN_DATABASE_URL: runtimeUrls.admin,
    APP_ORIGIN: origin, WHATSAPP_LINK_CODE_KEY: Buffer.alloc(32).toString("base64") });
  try {
    const list = await runtime.app.inject({ method: "GET", url: "/admin/businesses", headers: admin });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: business, name: "Local A" })]));
    const disabled = await runtime.app.inject({ method: "POST", url: createUrl(), headers: admin });
    status(disabled, 503, "INTERNAL_ERROR", "Agent simulation unavailable");
  } finally { await runtime.app.close(); await runtime.pools.end(); }
});
