// Only decorative effects use this clock. Tasks, event subscriptions, browser
// pages and finite UI transitions must keep their usual lifecycle.
export type MotionState = "hidden" | "background" | "reading" | "interactive";

let state: MotionState = "background";
const observers = new Set<(value: MotionState) => void>();

export function observeMotion(handler: (value: MotionState) => void) {
  observers.add(handler);
  handler(state);
  return () => { observers.delete(handler); };
}

export function trackWindowMotion(windowHidden: boolean) {
  let timer = 0;
  let lastInput = -Infinity;
  const idleAfter = 2400;
  const root = document.documentElement;
  const publish = (next: MotionState) => {
    if (root.dataset.motion !== next) root.dataset.motion = next;
    if (state === next) return;
    state = next;
    for (const handler of observers) handler(state);
  };
  const update = () => {
    clearTimeout(timer);
    timer = 0;
    // A docked browser can keep the document visible to Chromium even
    // while the actual desktop window is minimized or in the tray.
    if (windowHidden || document.hidden || !document.hasFocus()) {
      lastInput = -Infinity;
      publish(windowHidden || document.hidden ? "hidden" : "background");
      return;
    }
    const remaining = lastInput + idleAfter - performance.now();
    if (remaining > 0) timer = window.setTimeout(update, Math.ceil(remaining));
    publish(remaining > 0 ? "interactive" : "reading");
  };
  const onInput = () => {
    if (windowHidden || document.hidden || !document.hasFocus()) return;
    lastInput = performance.now();
    if (!timer) update();
  };
  const inputs = ["pointermove", "pointerdown", "keydown", "wheel"] as const;
  const options = { passive: true, capture: true };
  for (const name of inputs) window.addEventListener(name, onInput, options);
  document.addEventListener("visibilitychange", update);
  window.addEventListener("focus", update);
  window.addEventListener("blur", update);
  update();
  return () => {
    clearTimeout(timer);
    for (const name of inputs) window.removeEventListener(name, onInput, options);
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("focus", update);
    window.removeEventListener("blur", update);
    delete root.dataset.motion;
  };
}

// Sleep between frames on high-refresh displays. A frame callback that
// merely returns early still wakes the compositor on every refresh.
export function createEffectClock(draw: (seconds: number, now: number) => void) {
  let frame = 0;
  let timer = 0;
  let fps = 0;
  let last = 0;
  let due = 0;
  const request = () => {
    timer = 0;
    frame = window.requestAnimationFrame(tick);
  };
  const tick = (now: number) => {
    frame = 0;
    if (!fps) return;
    if (now + 1 < due) {
      request();
      return;
    }
    const period = 1000 / fps;
    const elapsed = Math.max(0, now - last);
    last = now;
    due = Math.max(due + period, now + period / 2);
    draw(Math.min(0.1, elapsed / 1000), now);
    if (!fps || frame || timer) return;
    const wait = due - performance.now() - 6;
    if (wait > 1) timer = window.setTimeout(request, wait);
    else request();
  };
  return (rate: number) => {
    if (rate === fps) return;
    if (frame) window.cancelAnimationFrame(frame);
    if (timer) window.clearTimeout(timer);
    frame = timer = 0;
    if (!fps) last = performance.now();
    fps = rate;
    if (!fps) return;
    due = performance.now();
    request();
  };
}
