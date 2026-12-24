import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createRuntimePools, tenantContext } from "@agendia/db";
import { PostgresInboundHandler } from "../../apps/whatsapp-manager/src/index.ts";
import { applyPostgresMigrations, startTestPostgres, type TestPostgres } from "../support/index.ts";

const A = randomUUID(), CA = randomUUID(), SA = randomUUID();
const context = tenantContext({ businessId: A, actorId: "test", role: "internal_worker", requestId: "tech-events" });
let db: TestPostgres, pools: ReturnType<typeof createRuntimePools>;

beforeAll(async () => {
  db = await startTestPostgres();
  await applyPostgresMigrations(db.sql, join(import.meta.dir, "../../packages/db/migrations"));
  pools = createRuntimePools(db.container.getConnectionUri());
  await db.sql`insert into businesses(id,name,status) values(${A},'Tech events','active')`;
  await db.sql`insert into whatsapp_connections(id,business_id,session_public_id,state,owner_id) values(${CA},${A},${SA},'CONNECTED','manager-1')`;
  await db.sql`update whatsapp_connections set ownership_token=${randomUUID()} where id=${CA}`;
  await db.sql`insert into agent_configs(business_id,active) values(${A},true)`;
}, 120_000);
afterAll(async () => { await pools?.end(); await db?.stop(); });

const activity = async () =>
  (await pools.admin.run(undefined, (repo) => repo.listBusinesses())).find((row: any) => row.id === A)!.lastTechnicalActivityAt as Date | null;

describe("concurrent technical events of one business", () => {
  test("two transactions holding the business row share lock both commit their events", async () => {
    let locked = 0;
    const bothLocked = new Promise<void>((resolve) => { const t = setInterval(() => { if (locked === 2) { clearInterval(t); resolve(); } }, 5); });
    const writer = (code: string) => db.sql.begin(async (tx) => {
      await tx`select id from businesses where id=${A} for share`;
      locked++;
      await bothLocked;
      await tx`insert into technical_events(business_id,component,code,severity) values(${A},'test',${code},'error')`;
    });
    await Promise.all([writer("race.one"), writer("race.two")]);
    const codes = await db.sql`select code from technical_events where business_id=${A} and code like 'race.%' order by code`;
    expect(codes.map((row) => row.code)).toEqual(["race.one", "race.two"]);
  });

  test("concurrent failAi calls for one business fail every message", async () => {
    const inbound = new PostgresInboundHandler(pools);
    for (let round = 0; round < 10; round++) {
      const ids: string[] = [];
      for (const n of [1, 2]) {
        const providerMessageId = `fail-${round}-${n}`;
        const accepted = await inbound.handle({ sessionPublicId: SA, providerMessageId, remoteJid: `r${round}n${n}@s.whatsapp.net`, chatType: "individual", fromMe: false, kind: "text", text: "hola", receivedAt: Date.now() });
        expect(accepted.outcome).toBe("accepted");
        ids.push((await db.sql`select id from messages where provider_message_id=${providerMessageId}`)[0]!.id);
      }
      await Promise.all(ids.map((id) => pools.worker.run(context, (repo) => repo.failAi(id, A, "ai.timeout"))));
      const states = await db.sql`select processing_state from messages where id in ${db.sql(ids)}`;
      expect(states.map((row) => row.processing_state)).toEqual(["ai_failed", "ai_failed"]);
    }
  });

  test("admin listing and business() return the latest technical activity", async () => {
    const latest = new Date("2030-01-01T00:00:00.000Z");
    await db.sql`insert into technical_events(business_id,component,code,severity,occurred_at) values(${A},'test','latest','info',${latest}),(${A},'test','older','info',${new Date("2029-01-01T00:00:00.000Z")})`;
    expect((await activity())?.toISOString()).toBe(latest.toISOString());
    const detail: any = await pools.admin.run(undefined, (repo) => repo.business(A));
    expect(new Date(detail.lastTechnicalActivityAt).toISOString()).toBe(latest.toISOString());
  });

  test("activity is NULL for a business without technical events", async () => {
    const empty = randomUUID();
    await db.sql`insert into businesses(id,name,status) values(${empty},'No events','active')`;
    const row: any = (await pools.admin.run(undefined, (repo) => repo.listBusinesses())).find((r: any) => r.id === empty);
    expect(row.lastTechnicalActivityAt).toBeNull();
    expect(((await pools.admin.run(undefined, (repo) => repo.business(empty))) as any).lastTechnicalActivityAt).toBeNull();
  });
});
