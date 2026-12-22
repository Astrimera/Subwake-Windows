type Viewport = Pick<HTMLElement, "clientHeight" | "scrollHeight" | "scrollTop">;
type Clock = Pick<Window, "requestAnimationFrame" | "cancelAnimationFrame" | "performance">;

// Follow the live bottom, including new lines that arrive mid-scroll. Decaying
// the remaining distance by elapsed time avoids restarting a smooth scroll
// on every token. Read layout once and write at most once per frame.
export function createTailFollower(
  viewport: () => Viewport | null,
  reducedMotion: () => boolean,
  clock: Clock = window,
) {
  let frame: number | null = null;
  let previousTime = 0;
  let instant = false;
  let lastWrite: number | null = null;

  function advance(time: number) {
    frame = null;
    const jump = instant;
    instant = false;
    const el = viewport();
    if (!el || el.clientHeight <= 0) return;
    const bottom = el.scrollHeight - el.clientHeight;
    const distance = bottom - el.scrollTop;
    if (distance <= 1) return;
    const elapsed = Math.max(0, time - previousTime);
    previousTime = time;
    // Settle 99% of the distance in 200 ms at any refresh rate.
    const remaining = jump || distance > el.clientHeight || reducedMotion()
      ? 0
      : Math.floor(distance * Math.pow(0.01, elapsed / 200));
    lastWrite = remaining > 1 ? bottom - remaining : bottom;
    el.scrollTop = lastWrite;
    if (remaining > 1) frame = clock.requestAnimationFrame(advance);
  }

  return {
    follow(jump = false) {
      instant ||= jump;
      if (frame !== null) return;
      previousTime = clock.performance.now();
      frame = clock.requestAnimationFrame(advance);
    },
    owns(top: number) {
      return lastWrite !== null && Math.abs(top - lastWrite) <= 1;
    },
    cancel() {
      if (frame !== null) clock.cancelAnimationFrame(frame);
      frame = null;
      lastWrite = null;
      instant = false;
    },
  };
}
