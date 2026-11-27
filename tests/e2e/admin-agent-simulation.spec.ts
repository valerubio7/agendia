import { expect } from "@playwright/test";
import { createBusinessInAdminUi, login, test } from "./support/fixtures.ts";

const tenant = { name: "Negocio de prueba", email: "simulation@example.test", password: "admin simulation fixture password" };
const simulations = /\/api\/admin\/businesses\/[^/]+\/simulations(?:\/[^/]+\/messages)?$/;

test("admin tests the selected business in a disposable chat without changing business controls", async ({ page, system }) => {
  await login(page, `${system.webUrl}/admin/login`, system.admin.email, system.admin.password);
  const row = await createBusinessInAdminUi(page, tenant);
  const [businesses, csrf] = await Promise.all([
    page.request.get(`${system.webUrl}/api/admin/businesses`).then(response => response.json()),
    page.evaluate(() => sessionStorage.getItem("agendia.csrf")),
  ]);
  expect(csrf).toBeTruthy();
  const businessId = businesses.find((item: { name: string }) => item.name === tenant.name).id;
  const path = `/api/admin/businesses/${encodeURIComponent(businessId)}/simulations`;
  const calls: { path: string; method: string; csrf: string | undefined; body: unknown }[] = [];
  let created = 0;
  let unblock!: () => void;
  const held = new Promise<void>(resolve => { unblock = resolve; });
  await page.route(simulations, async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const body = request.postDataJSON();
    calls.push({ path: pathname, method: request.method(), csrf: request.headers()["x-csrf-token"], body });
    if (pathname === path) {
      await route.fulfill({ status: 201, json: { simulationId: `chat-${++created}` } });
    } else if (body?.text?.length > 4000) {
      await route.fulfill({ status: 400, json: { code: "VALIDATION_FAILED" } });
    } else if (body?.text === "Respuesta demorada") {
      await held;
      await route.fulfill({ json: { text: "Respuesta anterior" } });
    } else {
      await route.fulfill({ json: { text: body?.text === "Hola" ? "¿En qué te ayudo?" : null } });
    }
  });

  await row.getByRole("button", { name: `Información del negocio: ${tenant.name}` }).click();
  const details = page.getByRole("dialog", { name: "Información del negocio" });
  const launch = details.getByRole("button", { name: "Probar agente", exact: true });
  await launch.click();
  const chat = page.getByRole("dialog", { name: "Probar agente", exact: true });
  const composer = chat.getByRole("textbox", { name: "Mensaje", exact: true });
  const send = chat.getByRole("button", { name: "Enviar", exact: true });
  const reset = chat.getByRole("button", { name: "Nueva conversación", exact: true });
  const log = chat.getByRole("log", { name: "Conversación simulada" });
  await expect(chat).toHaveAccessibleDescription("Simulación: no se registran turnos reales ni se envían mensajes por WhatsApp.");
  await expect(chat.getByText(tenant.name, { exact: true })).toBeVisible();
  await expect(chat.getByRole("button", { name: "Cerrar", exact: true })).toBeFocused();
  await expect(log.getByRole("listitem")).toHaveCount(0);
  await composer.fill("   ");
  await expect(send).toBeDisabled();
  await composer.fill("Hola");
  await send.click();
  await expect(log.getByRole("listitem")).toHaveText(["Vos: Hola", "Agente: ¿En qué te ayudo?"]);
  await expect(composer).toHaveValue("");
  const atLimit = `  ${"x".repeat(3996)}  `;
  const overLimit = `${atLimit}!`;
  await expect(composer).toHaveAttribute("maxlength", "4000");
  await expect(composer).toHaveAccessibleDescription("Máximo 4000 caracteres.");
  await composer.fill(overLimit);
  await expect(composer).toHaveValue(atLimit);
  // Bypass the native cap to exercise the React submit guard separately.
  await composer.evaluate(element => element.removeAttribute("maxlength"));
  await composer.fill(overLimit);
  await expect(composer).toHaveValue(overLimit);
  await expect(send).toBeDisabled();
  await composer.evaluate((element: HTMLTextAreaElement) => {
    element.maxLength = 4000;
    element.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await expect(log.getByRole("listitem")).toHaveText(["Vos: Hola", "Agente: ¿En qué te ayudo?"]);
  await expect(chat.getByRole("alert")).toHaveCount(0);
  await expect(composer).toHaveValue(overLimit);
  expect(calls).toHaveLength(2);
  await composer.fill(atLimit);
  await send.click();
  await expect(log.getByRole("listitem")).toHaveText(["Vos: Hola", "Agente: ¿En qué te ayudo?", `Vos: ${atLimit.trim()}`]);

  try {
    await composer.fill("Respuesta demorada");
    await send.click();
    await expect.poll(() => calls.length).toBe(4);
    await expect(chat.getByRole("status")).toHaveText("Esperando respuesta…");
    await expect(send).toBeDisabled();
    await reset.click();
    await expect(log.getByRole("listitem")).toHaveCount(0);
    await expect(composer).toHaveValue("");
  } finally { unblock(); }
  await composer.fill("Hola");
  await send.click();
  await expect(log.getByRole("listitem")).toHaveText(["Vos: Hola", "Agente: ¿En qué te ayudo?"]);
  await page.keyboard.press("Escape");
  await expect(chat).toBeHidden();
  await expect(launch).toBeFocused();
  await expect(details.getByRole("button", { name: "Suspender negocio" })).toBeEnabled();
  await launch.click();
  await expect(log.getByRole("listitem")).toHaveCount(0);
  await expect(composer).toBeEditable();
  expect(calls).toEqual([
    { path, method: "POST", csrf, body: null },
    ...["Hola", atLimit, "Respuesta demorada"].map(text =>
      ({ path: `${path}/chat-1/messages`, method: "POST", csrf, body: { text } })),
    { path, method: "POST", csrf, body: null },
    { path: `${path}/chat-2/messages`, method: "POST", csrf, body: { text: "Hola" } },
    { path, method: "POST", csrf, body: null },
  ]);
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }))).not.toMatch(/chat-[123]|¿En qué te ayudo\?|Respuesta demorada/);
  await chat.getByRole("button", { name: "Cerrar", exact: true }).click();
  await details.getByRole("button", { name: "Suspender negocio" }).click();
  await expect(page.getByRole("alertdialog", { name: "¿Suspender este negocio?" })).toBeVisible();
});

test("simulation reports start and send failures without replaying a turn", async ({ page, system }) => {
  await login(page, `${system.webUrl}/admin/login`, system.admin.email, system.admin.password);
  const row = await createBusinessInAdminUi(page, tenant);
  let starts = 0;
  let turns = 0;
  await page.route(simulations, async route => {
    if (route.request().url().endsWith("/messages")) {
      turns++;
      await route.fulfill({ status: 500, json: { message: "internal fixture message" } });
    } else if (++starts === 1) await route.fulfill({ status: 500, json: { message: "internal fixture message" } });
    else await route.fulfill({ status: 201, json: { simulationId: `chat-${starts}` } });
  });
  await row.getByRole("button", { name: `Información del negocio: ${tenant.name}` }).click();
  await page.getByRole("button", { name: "Probar agente", exact: true }).click();
  const chat = page.getByRole("dialog", { name: "Probar agente", exact: true });
  const alert = chat.getByRole("alert");
  const reset = chat.getByRole("button", { name: "Nueva conversación", exact: true });
  const send = chat.getByRole("button", { name: "Enviar", exact: true });
  const composer = chat.getByRole("textbox", { name: "Mensaje", exact: true });
  await expect(alert).toHaveText("No se pudo iniciar la simulación. Volvé a intentar.");
  await expect(send).toBeDisabled();
  expect(starts).toBe(1);
  expect(turns).toBe(0);
  await reset.click();
  await expect(alert).toHaveCount(0);
  await composer.fill("Hola");
  await send.click();
  await expect(alert).toHaveText("No se pudo confirmar el envío. Iniciá una nueva conversación.");
  await expect(send).toBeDisabled();
  await expect(chat.getByRole("log").getByRole("listitem")).toHaveCount(0);
  await expect(composer).toHaveValue("Hola");
  await reset.click();
  await expect(composer).toBeEditable();
  await expect(composer).toHaveValue("");
  await expect(alert).toHaveCount(0);
  expect(starts).toBe(3);
  expect(turns).toBe(1);
});
