import { describe, expect, test } from "bun:test";
import {
  BaileysAuthStore,
  InMemoryAuthRecordRepository,
  InMemoryKms,
} from "./auth-store.ts";

describe("encrypted Baileys authentication custody", () => {
  test("round-trips AES-256-GCM records and enforces optimistic versions", async () => {
    const kms = new InMemoryKms({ current: Buffer.alloc(32, 1) }, "current");
    const repository = new InMemoryAuthRecordRepository();
    const store = new BaileysAuthStore(repository, kms);
    const written = await store.write("tenant-a", "connection-a", "creds", { token: "sensitive" }, 0);
    expect(written.version).toBe(1);
    expect(JSON.stringify(repository.records.get("connection-a:creds"))).not.toContain("sensitive");
    expect(await store.read("tenant-a", "connection-a", "creds")).toEqual({ token: "sensitive" });
    await expect(store.write("tenant-a", "connection-a", "creds", { token: "stale" }, 0)).rejects.toThrow("version conflict");
  });

  test("rejects another tenant AAD and corrupted ciphertext", async () => {
    const repository = new InMemoryAuthRecordRepository();
    const store = new BaileysAuthStore(repository, new InMemoryKms({ current: Buffer.alloc(32, 2) }, "current"));
    await store.write("tenant-a", "connection-a", "signal-key", { key: "abc" }, 0);
    await expect(store.read("tenant-b", "connection-a", "signal-key")).rejects.toThrow("authentication record corrupt");
    const corrupt = repository.records.get("connection-a:signal-key")!.ciphertext;
    corrupt[0] = corrupt[0]! ^ 1;
    await expect(store.read("tenant-a", "connection-a", "signal-key")).rejects.toThrow("authentication record corrupt");
  });

  test("concurrent in-memory first writes share the DEK and same-name writes conflict", async () => {
    const repository = new InMemoryAuthRecordRepository();
    const kms = new InMemoryKms({ current: Buffer.alloc(32, 5) }, "current");
    const store = new BaileysAuthStore(repository, kms);
    await Promise.all([
      store.write("tenant-a", "connection-a", "creds", { first: true }, 0),
      store.write("tenant-a", "connection-a", "signal", { second: true }, 0),
    ]);
    const reloaded = new BaileysAuthStore(repository, kms);
    expect(await reloaded.read("tenant-a", "connection-a", "creds")).toEqual({ first: true });
    expect(await reloaded.read("tenant-a", "connection-a", "signal")).toEqual({ second: true });
    const results = await Promise.allSettled([
      store.write("tenant-a", "connection-a", "same", 1, 0),
      store.write("tenant-a", "connection-a", "same", 2, 0),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(String((results.find(result => result.status === "rejected") as PromiseRejectedResult).reason)).toContain("version conflict");
  });
});
