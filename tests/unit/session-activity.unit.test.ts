import { describe, expect, test } from "bun:test";
import { startSessionActivity } from "../../apps/web/src/shell/session-activity";

describe("human session activity", () => {
  test("a failed send is throttled like a successful one and never overlaps", async () => {
    const handlers = new Map<string, EventListener>();
    const target = { addEventListener: (type: string, fn: EventListener) => handlers.set(type, fn), removeEventListener: (type: string) => handlers.delete(type) };
    let calls = 0, now = 100000;
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<void>((_, reject) => { rejectFirst = reject; });
    const stop = startSessionActivity(target, () => ++calls === 1 ? first : Promise.resolve(), () => now);
    const activity = () => handlers.get("keydown")!({ isTrusted: true } as Event);
    activity();
    activity();
    expect(calls).toBe(1);
    rejectFirst(new Error("network unavailable"));
    await new Promise<void>(resolve => setImmediate(resolve));
    activity();
    expect(calls).toBe(1); // The failed attempt still counts toward the 60s window.
    now += 60000;
    activity();
    expect(calls).toBe(2);
    stop();
  });
  test("a 401 stops the listeners and reports the expired session once", async () => {
    const handlers = new Map<string, EventListener>();
    const target = { addEventListener: (type: string, fn: EventListener) => handlers.set(type, fn), removeEventListener: (type: string) => handlers.delete(type) };
    let calls = 0, expired = 0, now = 100000;
    startSessionActivity(target, async () => { calls++; throw Object.assign(new Error("unauthenticated"), { status: 401 }); },
      () => now, () => { expired++; });
    handlers.get("keydown")!({ isTrusted: true } as Event);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect({ calls, expired, listeners: handlers.size }).toEqual({ calls: 1, expired: 1, listeners: 0 });
  });
  test("only trusted input sends activity; timers and synthetic events do not", async () => {
    const handlers = new Map<string, EventListener>();
    const target = { addEventListener: (type: string, fn: EventListener) => handlers.set(type, fn), removeEventListener: (type: string) => handlers.delete(type) };
    let now = 100000, calls = 0;
    const stop = startSessionActivity(target, async () => { calls++; }, () => now);
    expect(calls).toBe(0);
    handlers.get("pointerdown")!({ isTrusted: false } as Event);
    expect(calls).toBe(0);
    handlers.get("keydown")!({ isTrusted: true } as Event);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(calls).toBe(1);
    handlers.get("pointerdown")!({ isTrusted: true } as Event);
    expect(calls).toBe(1);
    now += 60000;
    expect(calls).toBe(1);
    handlers.get("pointerdown")!({ isTrusted: true } as Event);
    expect(calls).toBe(2);
    stop();
    expect(handlers.size).toBe(0);
  });
});
