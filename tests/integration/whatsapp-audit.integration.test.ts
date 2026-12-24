import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createRuntimePools, tenantContext } from "@agendia/db";
import {
  BaileysAuthStateAdapter,
  BaileysGateway,
  InMemoryKms,
  PostgresBaileysAuthStore,
} from "@agendia/whatsapp-baileys";
import {
  applyPostgresMigrations,
  FakeBaileysSocket,
  startTestPostgres,
  testTenantContext,
  type TestPostgres,
} from "../support/index.ts";
import { createWhatsAppManager } from "../../apps/whatsapp-manager/src/index.ts";

let database: TestPostgres;
let pools: ReturnType<typeof createRuntimePools>;
const kms = () => new InMemoryKms({ current: Buffer.alloc(32, 7) }, "current");

async function tenant() {
  const businessId = randomUUID(), connectionId = randomUUID();
  const context = tenantContext(testTenantContext(businessId, "internal_worker"));
  await database.sql`insert into businesses(id,name) values(${businessId},${`Tenant ${businessId}`})`;
  await pools.manager.run(context, repo => repo.saveConnection(connectionId, businessId));
  return { businessId, connectionId, context };
}

beforeAll(async () => {
  database = await startTestPostgres();
  await applyPostgresMigrations(database.sql, join(import.meta.dir, "../../packages/db/migrations"));
  pools = createRuntimePools(database.container.getConnectionUri());
}, 120_000);
afterAll(async () => { await pools?.end(); await database?.stop(); });

describe("duplicate link requests (audit S8)", () => {
  test("a second request while one is pending is deduplicated; a later one after completion is accepted", async () => {
    const { businessId } = await tenant();
    const api = tenantContext(testTenantContext(businessId));
    const enqueue = (key: string) => pools.api.run(api, repo => repo.enqueueOutbox(businessId, "whatsapp.link_requested", key, {}));
    const pending = () => database.sql`select id from outbox_events where business_id=${businessId} and topic='whatsapp.link_requested' and published_at is null`;
    await enqueue("whatsapp.link_requested:a");
    await enqueue("whatsapp.link_requested:b");
    expect(await pending()).toHaveLength(1);
    await database.sql`update outbox_events set published_at=now() where business_id=${businessId} and topic='whatsapp.link_requested'`;
    await enqueue("whatsapp.link_requested:c");
    expect(await pending()).toHaveLength(1);
    const all = await database.sql`select stable_key from outbox_events where business_id=${businessId} and topic='whatsapp.link_requested' order by created_at`;
    expect(all.map(row => row.stable_key)).toEqual(["whatsapp.link_requested:a", "whatsapp.link_requested:c"]);
  });
  test("other businesses and other topics are not deduplicated against each other", async () => {
    const one = await tenant(), two = await tenant();
    for (const [t, topic] of [[one, "whatsapp.link_requested"], [two, "whatsapp.link_requested"], [one, "other.topic"]] as const)
      await pools.api.run(tenantContext(testTenantContext(t.businessId)), repo => repo.enqueueOutbox(t.businessId, topic, `${topic}:${randomUUID()}`, {}));
    expect(await database.sql`select id from outbox_events where business_id in (${one.businessId},${two.businessId}) and published_at is null`).toHaveLength(3);
  });
});

describe("Signal key batching and deletion (audit S16, S27)", () => {
  test("a key set and a key get each use a single transaction", async () => {
    const t = await tenant();
    const adapter = new BaileysAuthStateAdapter(new PostgresBaileysAuthStore(pools.manager, t.context, kms()));
    const { state } = await adapter.load(t.businessId, t.connectionId);
    const run = spyOn(pools.manager, "run");
    try {
      await state.keys.set({ "pre-key": { "1": { a: 1 } as never, "2": { a: 2 } as never }, session: { "x": { s: 1 } as never } });
      expect(run).toHaveBeenCalledTimes(1);
      run.mockClear();
      expect(await state.keys.get("pre-key", ["1", "2", "3"])).toEqual({ "1": { a: 1 }, "2": { a: 2 } } as never);
      expect(run).toHaveBeenCalledTimes(1);
    } finally { run.mockRestore(); }
  });

  test("concurrent writers of the same key serialize instead of failing on a stale version", async () => {
    const t = await tenant();
    const load = () => new BaileysAuthStateAdapter(new PostgresBaileysAuthStore(pools.manager, t.context, kms())).load(t.businessId, t.connectionId);
    const [one, two] = await Promise.all([load(), load()]);
    const results = await Promise.allSettled([
      one.state.keys.set({ "pre-key": { "1": { writer: 1 } as never } }),
      two.state.keys.set({ "pre-key": { "1": { writer: 2 } as never } }),
    ]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const [row] = await database.sql`select version from whatsapp_auth_records where connection_id=${t.connectionId} and record_name='pre-key:1'`;
    expect(row!.version).toBe(2);
  });

  test("a failed batch rolls back every record and the CAS version stays intact", async () => {
    const t = await tenant();
    const store = new PostgresBaileysAuthStore(pools.manager, t.context, kms());
    await store.write(t.businessId, t.connectionId, "stable", { v: 1 }, 0);
    await expect(store.put(randomUUID(), t.connectionId, [["stable", { v: 2 }], ["other", { v: 3 }]])).rejects.toThrow();
    expect(await store.read(t.businessId, t.connectionId, "stable")).toEqual({ v: 1 });
    expect(await store.version(t.connectionId, "other")).toBe(0);
    await expect(store.write(t.businessId, t.connectionId, "stable", { v: 9 }, 0)).rejects.toThrow("version conflict");
  });

  test("setting a key to null removes its row, and a later value re-creates it readable", async () => {
    const t = await tenant();
    const adapter = new BaileysAuthStateAdapter(new PostgresBaileysAuthStore(pools.manager, t.context, kms()));
    const { state } = await adapter.load(t.businessId, t.connectionId);
    const rows = () => database.sql`select record_name from whatsapp_auth_records where connection_id=${t.connectionId} and record_name='pre-key:9'`;
    await state.keys.set({ "pre-key": { "9": { a: 1 } as never } });
    expect(await rows()).toHaveLength(1);
    await state.keys.set({ "pre-key": { "9": null as never } });
    expect(await rows()).toHaveLength(0);
    expect(await state.keys.get("pre-key", ["9"])).toEqual({});
    await state.keys.set({ "pre-key": { "9": { a: 2 } as never } });
    expect(await state.keys.get("pre-key", ["9"])).toEqual({ "9": { a: 2 } } as never);
  });
});

describe("lease and lock loss (audit S11)", () => {
  test("the lock session signals loss when its backend dies, but not on a normal release", async () => {
    const released = (await pools.manager.reserveAdvisoryLock(`lost:${randomUUID()}`))!;
    let releasedLost = false;
    void (released as unknown as { lost: Promise<void> }).lost.then(() => { releasedLost = true; });
    await released();
    await Bun.sleep(30);
    expect(releasedLost).toBe(false);
    const key = `lost:${randomUUID()}`;
    const release = (await pools.manager.reserveAdvisoryLock(key))! as (() => Promise<void>) & { lost: Promise<void> };
    await database.sql`select pg_terminate_backend(l.pid) from pg_locks l where l.locktype='advisory' and l.granted and l.pid<>pg_backend_pid()
      and l.objid=(hashtextextended(${key},0)::bigint & 4294967295)::oid`;
    await Promise.race([release.lost, Bun.sleep(3_000).then(() => { throw new Error("lock loss was not signalled"); })]);
    await release().catch(() => undefined);
  });

  test("a heartbeat that finds the ownership token replaced closes the socket", async () => {
    const t = await tenant();
    await database.sql`update whatsapp_connections set state='CONNECTED' where id=${t.connectionId}`;
    const socket = new FakeBaileysSocket([{ connection: "open" }]);
    socket.user = { id: "549111:1@s.whatsapp.net" };
    const auth = new BaileysAuthStateAdapter(new PostgresBaileysAuthStore(pools.manager, t.context, kms()));
    const manager = createWhatsAppManager({
      pools, ownerId: "manager-lease", heartbeatMs: 5,
      gateway: new BaileysGateway(id => auth.load(t.businessId, id), () => socket),
    });
    try {
      expect((await manager.restart(1_000)).filter(id => id === t.connectionId)).toEqual([t.connectionId]);
      expect(socket.ended).toBe(0);
      await database.sql`update whatsapp_connections set ownership_token=gen_random_uuid() where id=${t.connectionId}`;
      const deadline = Date.now() + 3_000;
      while (socket.ended === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(socket.ended).toBe(1);
    } finally { await manager.stop(); }
  });
});

describe("connect failures (audit S3)", () => {
  test("a transient connect failure is retried on the next restart; corrupt auth is terminal", async () => {
    const t = await tenant();
    await database.sql`update whatsapp_connections set state='CONNECTED' where id=${t.connectionId}`;
    let failure: Error | undefined = new Error("database unavailable");
    const manager = createWhatsAppManager({
      pools, ownerId: "manager-retry",
      gateway: { connect: async () => {
        if (failure) throw failure;
        const done = Promise.withResolvers<void>();
        return { closed: done.promise, close: () => done.resolve() };
      } },
    });
    const restartMine = async (now: number) => (await manager.restart(now)).filter(id => id === t.connectionId);
    const state = async () => (await database.sql`select state from whatsapp_connections where id=${t.connectionId}`)[0]!.state;
    try {
      expect(await restartMine(1_000)).toEqual([]);
      expect(await state()).toBe("RECONNECTING");
      failure = undefined;
      expect(await restartMine(2_000)).toEqual([t.connectionId]);
      await manager.stop();
      failure = new Error("authentication record corrupt");
      expect(await restartMine(3_000)).toEqual([]);
      expect(await state()).toBe("ERROR");
      failure = undefined;
      expect(await restartMine(4_000)).toEqual([]);
    } finally { await manager.stop(); }
  });
});
