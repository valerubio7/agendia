import { describe, expect, test } from "bun:test";
import { PostgresWhatsAppManager, type WhatsAppGateway } from "./connection.ts";
import { createProductionWhatsAppManager } from "./index.ts";

const business = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function harness(options: {
  rows?: number;
  connect: WhatsAppGateway["connect"];
  heartbeat?: () => unknown;
  lost?: Promise<void>;
}) {
  const states: string[] = [];
  const repoFor = (businessId: string) => ({
    restorableWhatsApp: async () =>
      Array.from({ length: options.rows ?? 1 }, (_, i) => ({ business_id: business(i + 1), id: `connection-${i + 1}` })),
    connection: async () => ({ id: `connection-${Number(businessId.slice(-12))}`, sessionPublicId: "session", linkPending: false, linkCommandId: null }),
    takeOverWhatsApp: async () => undefined,
    recordRuntimeEvent: async () => undefined,
    currentLinkCode: async () => null,
    lockWhatsAppOwnership: async () => true,
    invalidateLinkCode: async () => undefined,
    setWhatsAppState: async (_id: string, state: string) => { states.push(state); },
    heartbeatWhatsApp: async () => options.heartbeat?.() ?? { count: 1 },
    releaseWhatsApp: async () => undefined,
  });
  const pools = { manager: {
    run: async (context: { businessId: string } | undefined, work: (repo: ReturnType<typeof repoFor>) => unknown) =>
      work(repoFor(context?.businessId ?? business(1))),
    reserveAdvisoryLock: async () => Object.assign(async () => undefined, options.lost ? { lost: options.lost } : {}),
  } } as unknown as ConstructorParameters<typeof PostgresWhatsAppManager>[0];
  return { states, manager: new PostgresWhatsAppManager(pools, "owner", () => ({ connect: options.connect }), 5) };
}
const lease = () => {
  const done = Promise.withResolvers<void>();
  const value = { closed: done.promise, closes: 0, close() { value.closes++; done.resolve(); } };
  return value;
};

describe("connect failures (audit S3)", () => {
  test("a transient connect failure leaves the connection restorable as RECONNECTING", async () => {
    const h = harness({ connect: async () => { throw new Error("database unavailable"); } });
    expect(await h.manager.restart()).toEqual([]);
    expect(h.states).toEqual(["RECONNECTING"]);
  });
  test("corrupt credentials stay terminal as ERROR", async () => {
    const h = harness({ connect: async () => { throw new Error("authentication record corrupt"); } });
    expect(await h.manager.restart()).toEqual([]);
    expect(h.states).toEqual(["ERROR"]);
  });
});

describe("lease loss (audit S11)", () => {
  test("a heartbeat that updates no row closes the lease", async () => {
    const socket = lease();
    const h = harness({ connect: async () => socket, heartbeat: () => ({ count: 0 }) });
    await h.manager.restart();
    await socket.closed;
    expect(socket.closes).toBe(1);
    await h.manager.stop();
  });
  test("a heartbeat that updates a row keeps the lease open", async () => {
    const socket = lease();
    const h = harness({ connect: async () => socket });
    await h.manager.restart();
    await Bun.sleep(30);
    expect(socket.closes).toBe(0);
    await h.manager.stop();
    expect(socket.closes).toBe(1);
  });
  test("losing the advisory lock session closes the lease", async () => {
    const socket = lease(), lost = Promise.withResolvers<void>();
    const h = harness({ connect: async () => socket, lost: lost.promise });
    await h.manager.restart();
    expect(socket.closes).toBe(0);
    lost.resolve();
    await socket.closed;
    expect(socket.closes).toBe(1);
    await h.manager.stop();
  });
});

describe("restart concurrency (audit S26)", () => {
  test("starts connections concurrently with a bound and still reports every start in order", async () => {
    let inFlight = 0, peak = 0;
    const gate = Promise.withResolvers<void>();
    const h = harness({ rows: 12, connect: async () => {
      peak = Math.max(peak, ++inFlight);
      await gate.promise;
      inFlight--;
      return lease();
    } });
    const restarting = h.manager.restart();
    await Bun.sleep(30);
    expect(peak).toBe(5);
    gate.resolve();
    expect(await restarting).toEqual(Array.from({ length: 12 }, (_, i) => `connection-${i + 1}`));
    await h.manager.stop();
  });
});

describe("production gateway registry (audit S25)", () => {
  test("reuses one gateway per business instead of growing per connect attempt", async () => {
    const runtime = createProductionWhatsAppManager({
      MANAGER_DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
      BAILEYS_KMS_VERSION: "v1",
      BAILEYS_KMS_KEY: Buffer.alloc(32, 1).toString("base64"),
      WHATSAPP_LINK_CODE_KEY: Buffer.alloc(32, 2).toString("base64"),
      NODE_ENV: "test",
    });
    try {
      const gatewayFor = (runtime.manager as unknown as { gatewayFor(id: string): unknown }).gatewayFor;
      const first = gatewayFor(business(1));
      expect(gatewayFor(business(1))).toBe(first);
      expect(gatewayFor(business(2))).not.toBe(first);
    } finally { await runtime.pools.end(); }
  });
});
