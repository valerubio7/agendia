type ActivityTarget = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export function startSessionActivity(target: ActivityTarget, send: () => Promise<unknown>, now = Date.now,
  onExpired?: () => void) {
  let lastSent = -Infinity;
  let pending = false;
  const onActivity: EventListener = event => {
    if (!event.isTrusted || pending || now() - lastSent < 60_000) return;
    // Throttle failed attempts too, so an expired session is not hit on every mouse move.
    lastSent = now();
    pending = true;
    void send().catch((cause: { status?: number }) => {
      if (cause?.status !== 401) return;
      stop();
      onExpired?.();
    }).finally(() => { pending = false; });
  };
  const events = ["pointerdown", "pointermove", "click", "keydown", "input", "wheel", "touchstart"];
  for (const event of events) target.addEventListener(event, onActivity);
  const stop = () => { for (const event of events) target.removeEventListener(event, onActivity); };
  return stop;
}
