import { describe, expect, test } from "bun:test";
import {
  MIN_RECONNECT_INTERVAL_MS,
  createReconnectThrottle,
  runGuarded,
} from "./index.ts";

describe("WhatsApp manager reconnect throttle", () => {
  test("enforces a minimum reconnect interval of 15 seconds", () => {
    let now = 1_000;
    let calls = 0;
    const throttle = createReconnectThrottle({
      intervalMs: 1_000,
      now: () => now,
      run: async () => {
        calls += 1;
      },
    });

    expect(MIN_RECONNECT_INTERVAL_MS).toBe(15_000);
    expect(throttle.snapshot()).toEqual({
      running: false,
      nextAt: now + MIN_RECONNECT_INTERVAL_MS,
    });
    now += MIN_RECONNECT_INTERVAL_MS - 1;
    expect(throttle.tryRun()).toBe(false);
    expect(calls).toBe(0);
  });

  test("serializes reconnects and schedules the next attempt after completion", async () => {
    let now = 0;
    let calls = 0;
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const throttle = createReconnectThrottle({
      intervalMs: 5_000,
      now: () => now,
      run: () => {
        calls += 1;
        return pending;
      },
    });

    now = MIN_RECONNECT_INTERVAL_MS;
    expect(throttle.tryRun()).toBe(true);
    expect(calls).toBe(1);
    now = MIN_RECONNECT_INTERVAL_MS * 2;
    expect(throttle.tryRun()).toBe(false);
    expect(calls).toBe(1);
    expect(throttle.snapshot()).toEqual({ running: true, nextAt: 15_000 });

    complete();
    await pending;
    expect(throttle.snapshot()).toEqual({ running: false, nextAt: 45_000 });
    now = 44_999;
    expect(throttle.tryRun()).toBe(false);
    now = 45_000;
    expect(throttle.tryRun()).toBe(true);
    expect(calls).toBe(2);
  });
});

describe("contained background failures (audit S4)", () => {
  test("a rejecting reconnect run is contained, logged, and still schedules the next attempt", async () => {
    let now = 0;
    const logged: unknown[] = [];
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const throttle = createReconnectThrottle({
        intervalMs: 5_000, now: () => now, log: (error) => logged.push(error),
        run: async () => { throw new Error("db blip"); },
      });
      now = MIN_RECONNECT_INTERVAL_MS;
      expect(throttle.tryRun()).toBe(true);
      await Bun.sleep(10);
      expect(unhandled).toEqual([]);
      expect(logged).toHaveLength(1);
      expect(throttle.snapshot()).toEqual({ running: false, nextAt: now + 15_000 });
    } finally { process.off("unhandledRejection", listener); }
  });

  test("runGuarded contains synchronous throws and rejections from background work", async () => {
    const logged: string[] = [];
    runGuarded(() => { throw new Error("sync"); }, (error) => logged.push((error as Error).message));
    runGuarded(async () => { throw new Error("async"); }, (error) => logged.push((error as Error).message));
    await Bun.sleep(5);
    expect(logged.sort()).toEqual(["async", "sync"]);
  });
});
