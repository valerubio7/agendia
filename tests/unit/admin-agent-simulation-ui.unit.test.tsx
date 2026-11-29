import { expect, test } from "bun:test";
import { ApiClient, createBrowserApiTransport } from "../../apps/web/src/api/api-client";

test("admin simulation uses the same-origin CSRF client, scopes each turn, and preserves a null reply", async () => {
  const requests: { path: string; init?: RequestInit }[] = [];
  const client = new ApiClient(createBrowserApiTransport("https://agendia.test", async (path, init) => {
    requests.push({ path, init });
    if (path === "/api/auth/admin/login") return Response.json({ csrfToken: "test-csrf" });
    if (path === "/api/auth/session") return Response.json({ identityId: "admin", role: "platform_admin", businessId: null });
    if (path.endsWith("/simulations")) return Response.json({ simulationId: "chat/one" }, { status: 201 });
    return Response.json({ text: null });
  }));
  await client.login("admin@example.test", "fixture", true);
  const signal = new AbortController().signal;
  const { simulationId } = await client.createSimulation("business/one", signal);
  expect(simulationId).toBe("chat/one");
  expect(await client.sendSimulationMessage("business/one", simulationId, "¿Hay turnos?", signal)).toEqual({ text: null });
  expect(requests.slice(2).map(({ path, init }) => ({
    path, method: init?.method, credentials: init?.credentials, cache: init?.cache, signal: init?.signal,
    csrf: new Headers(init?.headers).get("x-csrf-token"), type: new Headers(init?.headers).get("content-type"), body: init?.body,
  }))).toEqual([
    { path: "/api/admin/businesses/business%2Fone/simulations", method: "POST", credentials: "include", cache: "no-store",
      signal, csrf: "test-csrf", type: null, body: undefined },
    { path: "/api/admin/businesses/business%2Fone/simulations/chat%2Fone/messages", method: "POST", credentials: "include", cache: "no-store",
      signal, csrf: "test-csrf", type: "application/json", body: JSON.stringify({ text: "¿Hay turnos?" }) },
  ]);
});
