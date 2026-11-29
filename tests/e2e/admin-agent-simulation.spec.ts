import { expect } from "@playwright/test";
import { createBusinessInAdminUi, login, test } from "./support/fixtures.ts";

const tenant = { name: "Negocio de prueba", email: "simulation@example.test", password: "admin simulation fixture password" };
const other = { ...tenant, name: "Casa Oliva", email: "oliva@example.test" };
const simulations = /\/api\/admin\/businesses\/[^/]+\/simulations(?:\/[^/]+\/messages)?$/;

test("Agentes scopes drafts, API sessions and late replies to the selected business", async ({ page, system }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, `${system.webUrl}/admin/login`, system.admin.email, system.admin.password);
  const row = await createBusinessInAdminUi(page, tenant);
  await createBusinessInAdminUi(page, other);
  const [businesses, csrf] = await Promise.all([
    page.request.get(`${system.webUrl}/api/admin/businesses`).then(response => response.json()),
    page.evaluate(() => sessionStorage.getItem("agendia.csrf")),
  ]);
  expect(csrf).toBeTruthy();
  const pathFor = (name: string) => `/api/admin/businesses/${encodeURIComponent(businesses.find((item: { name: string }) => item.name === name).id)}/simulations`;
  const path = pathFor(tenant.name), otherPath = pathFor(other.name);
  const calls: { path: string; method: string; csrf: string | undefined; body: unknown }[] = [];
  let created = 0;
  const delayed = Promise.withResolvers<void>();
  const stale = Promise.withResolvers<void>();
  await page.route(simulations, async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const body = request.postDataJSON();
    calls.push({ path: pathname, method: request.method(), csrf: request.headers()["x-csrf-token"], body });
    if (!pathname.endsWith("/messages")) {
      await route.fulfill({ status: 201, json: { simulationId: `chat-${++created}` } });
    } else {
      if (body?.text === "Respuesta demorada") await delayed.promise;
      if (body?.text === "Respuesta descartada") await stale.promise;
      const reply = { "Hola\nturnos": "¿En qué te ayudo?", "Respuesta demorada": "Respuesta de Negocio", "Respuesta descartada": "Respuesta anterior" }[body?.text as string] ?? null;
      await route.fulfill({ json: { text: reply } });
    }
  });

  // The business dialog still controls the business, not the chat.
  await row.getByRole("button", { name: `Información del negocio: ${tenant.name}` }).click();
  const details = page.getByRole("dialog", { name: "Información del negocio" });
  await expect(details.getByRole("button", { name: "Probar agente", exact: true })).toHaveCount(0);
  await expect(details.getByRole("button", { name: "Suspender negocio" })).toBeEnabled();
  await page.keyboard.press("Escape");
  const link = page.getByRole("link", { name: "Agentes", exact: true });
  await link.click();
  await expect(page).toHaveURL(/\/agentes$/);
  await expect(link).toHaveAttribute("aria-current", "page");
  const main = page.getByRole("main", { name: "Chat de prueba" });
  const directory = main.getByRole("complementary", { name: "Negocios" });
  const search = directory.getByRole("searchbox", { name: "Buscar negocio" });
  const first = directory.getByRole("button", { name: new RegExp(tenant.name) });
  const second = directory.getByRole("button", { name: new RegExp(other.name) });
  const composer = main.getByRole("textbox", { name: "Mensaje", exact: true });
  const send = main.getByRole("button", { name: "Enviar mensaje", exact: true });
  const reset = main.getByRole("button", { name: "Nueva conversación", exact: true });
  const log = main.getByRole("log", { name: "Conversación" });
  const messages = log.getByRole("listitem");
  await expect(main.getByRole("heading", { level: 1 })).toHaveCount(0);
  await expect(main).toHaveAccessibleDescription("No se registran turnos reales ni se envían mensajes por WhatsApp.");
  await expect(composer).toBeEditable();
  await expect(messages).toHaveCount(0);
  await expect(search).toHaveAttribute("type", "text");
  await search.fill("inexistente");
  await expect(directory.getByText("Sin coincidencias")).toBeVisible();
  await expect(directory.getByRole("button")).toHaveCount(0);
  await search.fill("negocio");
  await expect(first).toBeVisible();
  await expect(second).toBeHidden();
  await search.fill("");
  await first.click();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(messages).toHaveCount(0);
  await expect(send).toBeDisabled();
  await composer.fill("   ");
  await composer.press("Enter");
  await expect(composer).toHaveValue("   ");
  await expect(messages).toHaveCount(0);
  expect(calls).toHaveLength(0);
  await composer.fill("Hola");
  await composer.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await composer.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await composer.dispatchEvent("keydown", { key: "Enter", repeat: true });
  await expect(composer).toHaveValue("Hola");
  await expect(messages).toHaveCount(0);
  expect(calls).toHaveLength(0);
  await composer.press("Shift+Enter");
  await composer.pressSequentially("turnos");
  await expect(composer).toHaveValue("Hola\nturnos");
  await composer.press("Enter");
  await expect(messages).toHaveText(["Vos Hola turnos", "Agente ¿En qué te ayudo?"]);
  await expect(composer).toHaveValue("");
  await expect(first).toContainText("¿En qué te ayudo?");
  await composer.blur();
  await page.screenshot({ path: testInfo.outputPath("agentes-desktop.png") });

  const atLimit = `  ${"x".repeat(3996)}  `;
  const overLimit = `${atLimit}!`;
  await expect(composer).toHaveAttribute("maxlength", "4000");
  await expect(composer).toHaveAccessibleDescription("Máximo 4000 caracteres.");
  await composer.fill(overLimit);
  await expect(composer).toHaveValue(atLimit);
  // Bypass the native cap to exercise the application guard.
  await composer.evaluate(element => element.removeAttribute("maxlength"));
  await composer.fill(overLimit);
  await expect(send).toBeDisabled();
  await composer.evaluate((element: HTMLTextAreaElement) => {
    element.maxLength = 4000;
    element.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await expect(messages).toHaveCount(2);
  await expect(main.getByRole("alert")).toHaveCount(0);
  await expect(composer).toHaveValue(overLimit);
  expect(calls).toHaveLength(2);
  await composer.fill(atLimit);
  await send.click();
  await expect(composer).toBeEditable();
  const afterNull = ["Vos Hola turnos", "Agente ¿En qué te ayudo?", `Vos ${atLimit.trim()}`];
  await expect(messages).toHaveText(afterNull);
  await expect(main.getByRole("status")).toBeEmpty();

  const nextDraft = "  Próxima consulta  ";
  const beforeReply = [...afterNull, "Vos Respuesta demorada"];
  try {
    await composer.fill("Respuesta demorada");
    await send.click();
    await expect.poll(() => calls.length).toBe(4);
    await expect(main.getByRole("status")).toHaveText("Esperando respuesta…");
    await expect(messages).toHaveText(beforeReply);
    await expect(messages.last()).toBeVisible();
    await expect(composer).toHaveValue("");
    await expect(composer).toBeEditable();
    await composer.fill(nextDraft);
    await expect(send).toBeDisabled();
    await composer.press("Enter");
    await composer.evaluate((element: HTMLTextAreaElement) => element.form!.requestSubmit());
    await expect(composer).toHaveValue(nextDraft);
    await expect(messages).toHaveText(beforeReply);
    expect(calls).toHaveLength(4);
    await second.click();
    await expect(messages).toHaveCount(0);
    await expect(composer).toHaveValue("");
    await composer.fill("Hola Casa Oliva");
    await first.click();
    await expect(messages).toHaveText(beforeReply);
    await expect(composer).toHaveValue(nextDraft);
    await expect(send).toBeDisabled();
    await second.click();
    await expect(composer).toHaveValue("Hola Casa Oliva");
    await send.click();
    await expect(composer).toBeEditable();
    await expect(messages).toHaveText(["Vos Hola Casa Oliva"]);
  } finally { delayed.resolve(); }
  await expect(first).toContainText("Respuesta de Negocio");
  await expect(messages).toHaveText(["Vos Hola Casa Oliva"]);
  await first.click();
  const afterReply = [...beforeReply, "Agente Respuesta de Negocio"];
  await expect(messages).toHaveText(afterReply);
  await expect(composer).toHaveValue(nextDraft);
  await expect(send).toBeEnabled();
  expect(calls).toHaveLength(6);
  try {
    await composer.fill("Respuesta descartada");
    await send.click();
    await expect.poll(() => calls.length).toBe(7);
    await expect(messages).toHaveText([...afterReply, "Vos Respuesta descartada"]);
    await reset.click();
    await expect(messages).toHaveCount(0);
    await expect(composer).toHaveValue("");
    await expect(composer).toBeFocused();
  } finally { stale.resolve(); }
  await expect(main.getByRole("status")).toBeEmpty();
  await expect(composer).toBeEditable();
  await composer.fill("Después de reiniciar");
  await composer.press("Enter");
  await expect(composer).toBeEditable();
  await expect(messages).toHaveText(["Vos Después de reiniciar"]);
  await second.click();
  await expect(messages).toHaveText(["Vos Hola Casa Oliva"]);
  const post = (path: string, text?: string) => ({ path, method: "POST", csrf, body: text === undefined ? null : { text } });
  expect(calls).toEqual([
    post(path), post(`${path}/chat-1/messages`, "Hola\nturnos"), post(`${path}/chat-1/messages`, atLimit),
    post(`${path}/chat-1/messages`, "Respuesta demorada"), post(otherPath), post(`${otherPath}/chat-2/messages`, "Hola Casa Oliva"),
    post(`${path}/chat-1/messages`, "Respuesta descartada"), post(path), post(`${path}/chat-3/messages`, "Después de reiniciar"),
  ]);
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }))).not.toMatch(/chat-[123]|¿En qué te ayudo\?|Respuesta demorada/);
});

test("Agentes offers a read-only retry after a failed logout", async ({ page, system }) => {
  await login(page, `${system.webUrl}/admin/login`, system.admin.email, system.admin.password);
  await createBusinessInAdminUi(page, tenant);
  await page.getByRole("link", { name: "Agentes", exact: true }).click();
  const main = page.getByRole("main", { name: "Chat de prueba" });
  const alert = main.getByRole("alert");
  const retry = main.getByRole("button", { name: "Reintentar consulta", exact: true });
  const logout = page.getByRole("button", { name: "Cerrar sesión", exact: true });
  const composer = main.getByRole("textbox", { name: "Mensaje", exact: true });
  await composer.fill("Borrador sin enviar");
  await expect(alert).toHaveCount(0);
  await expect(retry).toHaveCount(0);

  const logoutMethods: string[] = [];
  let simulationRequests = 0;
  page.on("request", request => { if (simulations.test(request.url())) simulationRequests++; });
  await page.route("**/api/auth/logout", async route => {
    logoutMethods.push(route.request().method());
    await route.fulfill({ status: 500, json: { code: "INTERNAL_ERROR" } });
  });
  await logout.click();
  await expect(alert).toHaveText("No se pudo actualizar la información. Reintentá solo la consulta.");
  await expect(retry).toBeVisible();
  await expect(logout).toBeEnabled();
  await expect(page).toHaveURL(/\/agentes$/);
  await expect(composer).toHaveValue("Borrador sin enviar");

  const [query] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/admin/businesses"),
    retry.click(),
  ]);
  expect(query.request().method()).toBe("GET");
  expect(query.status()).toBe(200);
  await expect(alert).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  await expect(composer).toHaveValue("Borrador sin enviar");
  await expect(main.getByRole("log").getByRole("listitem")).toHaveCount(0);
  expect(logoutMethods).toEqual(["POST"]);
  expect(simulationRequests).toBe(0);
});

test("mobile opens the inbox first, restores focus and reports failures without replaying a turn", async ({ page, system }, testInfo) => {
  await login(page, `${system.webUrl}/admin/login`, system.admin.email, system.admin.password);
  await createBusinessInAdminUi(page, tenant);
  await page.setViewportSize({ width: 390, height: 844 });
  let starts = 0;
  const turns: string[] = [];
  const starting = Promise.withResolvers<void>();
  const retrying = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  await page.route(simulations, async route => {
    if (route.request().url().endsWith("/messages")) {
      turns.push(route.request().postDataJSON().text);
      const fail = turns.length === 1;
      if (fail) await sending.promise;
      await route.fulfill(fail ? { status: 500, json: { message: "internal fixture message" } } : { json: { text: "Un gusto, ¿para cuándo?" } });
    } else if (++starts <= 2) {
      await (starts === 1 ? starting.promise : retrying.promise);
      await route.fulfill({ status: 500, json: { message: "internal fixture message" } });
    } else await route.fulfill({ status: 201, json: { simulationId: `chat-${starts}` } });
  });
  await page.getByRole("button", { name: "Abrir navegación" }).click();
  await page.getByRole("link", { name: "Agentes", exact: true }).click();
  const main = page.getByRole("main", { name: "Chat de prueba" });
  const row = main.getByRole("button", { name: new RegExp(tenant.name) });
  const back = main.getByRole("button", { name: "Volver a los negocios" });
  const alert = main.getByRole("alert");
  const reset = main.getByRole("button", { name: "Nueva conversación", exact: true });
  const send = main.getByRole("button", { name: "Enviar mensaje", exact: true });
  const composer = main.getByRole("textbox", { name: "Mensaje", exact: true });
  const messages = main.getByRole("log").getByRole("listitem");
  await expect(row).toBeVisible();
  await expect(composer).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath("agentes-mobile-list.png") });
  await row.click();
  await expect(row).toBeHidden();
  await expect(back).toBeFocused();
  await composer.fill("Hola");
  await back.click();
  await expect(row).toBeFocused();
  await row.click();
  await expect(composer).toHaveValue("Hola");
  try {
    await send.click();
    await expect.poll(() => starts).toBe(1);
    await expect(main.getByRole("status")).toHaveText("Iniciando conversación…");
    expect(turns).toEqual([]);
    await expect.soft(messages).toHaveText(["Vos Hola"]);
    await expect.soft(messages.first()).toBeVisible();
    await expect.soft(composer).toHaveValue("");
  } finally { starting.resolve(); }
  await expect(alert).toHaveText("No se pudo iniciar la simulación. Volvé a intentar.");
  await expect(composer).toHaveValue("Hola");
  await expect(messages).toHaveCount(0);
  expect(starts).toBe(1);
  expect(turns).toEqual([]);
  const nextDraft = "Otra consulta";
  try {
    await send.click();
    await expect.poll(() => starts).toBe(2);
    await expect(main.getByRole("status")).toHaveText("Iniciando conversación…");
    await expect(composer).toBeEditable();
    await composer.fill(nextDraft);
    await expect(send).toBeDisabled();
    await composer.press("Enter");
    await composer.evaluate((element: HTMLTextAreaElement) => element.form!.requestSubmit());
    await expect(composer).toHaveValue(nextDraft);
    await expect(messages).toHaveText(["Vos Hola"]);
    expect(starts).toBe(2);
    expect(turns).toEqual([]);
  } finally { retrying.resolve(); }
  await expect(alert).toHaveText("No se pudo iniciar la simulación. Volvé a intentar.");
  await expect(composer).toHaveValue(nextDraft);
  await expect(messages).toHaveCount(0);
  await expect(main.getByText("Mensaje no enviado: Hola", { exact: true })).toBeVisible();
  await expect(send).toBeEnabled();
  expect(starts).toBe(2);
  expect(turns).toEqual([]);
  try {
    await send.click();
    await expect(main.getByRole("status")).toHaveText("Esperando respuesta…");
    await expect.poll(() => turns).toEqual([nextDraft]);
    await expect(composer).toHaveValue("");
    await composer.fill("Borrador sin envío");
  } finally { sending.resolve(); }
  await expect(alert).toHaveText("No se pudo confirmar el envío. Iniciá una nueva conversación.");
  await expect(main.getByText("Mensaje no enviado: Hola", { exact: true })).toHaveCount(0);
  await expect(send).toBeDisabled();
  await expect.soft(messages).toHaveText([`Vos ${nextDraft}`]);
  await expect.soft(messages.first()).toBeVisible();
  await expect.soft(composer).toHaveValue("Borrador sin envío");
  await composer.press("Enter");
  await composer.evaluate((element: HTMLTextAreaElement) => element.form!.requestSubmit());
  await expect(messages).toHaveText([`Vos ${nextDraft}`]);
  expect(starts).toBe(3);
  expect(turns).toEqual([nextDraft]);
  await reset.click();
  await expect(main.getByRole("status")).toBeEmpty();
  await expect(composer).toBeEditable();
  await expect(composer).toHaveValue("");
  await expect(messages).toHaveCount(0);
  await expect(alert).toHaveCount(0);
  expect(starts).toBe(4);
  expect(turns).toEqual([nextDraft]);
  await composer.fill("¿Hay turnos?");
  await send.click();
  await expect(messages).toHaveText(["Vos ¿Hay turnos?", "Agente Un gusto, ¿para cuándo?"]);
  expect(turns).toEqual([nextDraft, "¿Hay turnos?"]);
  await composer.blur();
  await page.screenshot({ path: testInfo.outputPath("agentes-mobile-thread.png") });
});
