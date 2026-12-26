export const SMOOTH_MOTION_KEY = "subwake-super-smooth";
// Allow the 140ms CSS exit to finish before unmounting inactive UI.
export const EXIT_HOLD_MS = 150;

const running = new Set<Animation>();
let reduced: MediaQueryList | undefined;
let themeChange: ViewTransition | undefined;
let marker: Animation | undefined;

function stopMotion() {
  themeChange?.skipTransition();
  for (const animation of running) animation.cancel();
  running.clear();
}

/** The document also owns menus portalled outside .cy-app-root. */
export function enableSmoothMotion() {
  const root = document.documentElement;
  root.dataset.superSmooth = "on";
  const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
  reduced = preference;
  const keyboard = (event: KeyboardEvent) => {
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return;
    if (!root.hasAttribute("data-smooth-keyboard")) {
      root.dataset.smoothKeyboard = "";
      stopMotion();
    }
  };
  const pointer = () => {
    themeChange?.skipTransition();
    if (root.hasAttribute("data-smooth-keyboard")) delete root.dataset.smoothKeyboard;
  };
  window.addEventListener("keydown", keyboard, true);
  window.addEventListener("pointerdown", pointer, true);
  preference.addEventListener("change", stopMotion);
  return () => {
    window.removeEventListener("keydown", keyboard, true);
    window.removeEventListener("pointerdown", pointer, true);
    preference.removeEventListener("change", stopMotion);
    reduced = undefined;
    marker = undefined;
    delete root.dataset.superSmooth;
    delete root.dataset.smoothKeyboard;
    stopMotion();
  };
}

export function canSmoothMotion() {
  if (!reduced || reduced.matches || document.hidden) return false;
  const root = document.documentElement;
  return !root.hasAttribute("data-smooth-keyboard");
}

// Fast navigation must not pile full-size, translucent pages on top of
// each other. Only the immediately previous destination may finish fading.
export function finishOlderPages(leaving: string) {
  if (!canSmoothMotion()) return;
  for (const pane of document.querySelectorAll<HTMLElement>(".cy-keepalive-pane.is-hidden")) {
    if (pane.dataset.roomScreen === leaving) continue;
    for (const animation of pane.getAnimations()) {
      if (animation instanceof CSSTransition) animation.finish();
    }
  }
}

// Only an explicit change of palette warrants a document-wide snapshot.
// Streaming, navigation and menus always stay live on their own surfaces.
export function applyThemeChange(next: string, commit: () => void) {
  const root = document.documentElement;
  if (!root.dataset.theme || root.dataset.theme === next || !canSmoothMotion()
    || root.hasAttribute("data-ui-3d") || !document.startViewTransition) {
    commit();
    return;
  }
  // skipTransition still runs its update callback. A superseded change
  // must never overwrite a later choice.
  let stale = false;
  const transition = document.startViewTransition(() => { if (!stale) commit(); });
  themeChange = transition;
  transition.ready.catch(() => {}); // A newer input may skip before first paint.
  void transition.finished.then(() => {
    if (themeChange === transition) themeChange = undefined;
  });
  return () => {
    stale = true;
    transition.skipTransition();
  };
}

function play(element: Element, frames: Keyframe[], duration: number, curve: string) {
  const easing = getComputedStyle(element).getPropertyValue(curve).trim();
  const animation = element.animate(frames, { duration, easing });
  running.add(animation);
  animation.onfinish = animation.oncancel = () => running.delete(animation);
  return animation;
}

// The old marker may still be in flight. Its live position is the origin of
// the next move, even if the user clicks several destinations in one frame.
export function moveRailMarker(previous: HTMLElement | null, current: HTMLElement | null) {
  if (!previous || !current || previous === current || !canSmoothMotion()) return;
  const from = previous.querySelector(".cy-navrail-active-bar");
  const to = current.querySelector(".cy-navrail-active-bar");
  if (!from || !to || !from.clientHeight || !to.clientHeight) return;
  const top = from.getBoundingClientRect().top;
  marker?.cancel();
  const delta = top - to.getBoundingClientRect().top;
  if (Math.abs(delta) < 1) return;
  marker = play(to, [{ translate: "0 " + delta + "px" }, { translate: "0 0" }], 220, "--ease-in-out");
}

export function revealSection(pane: HTMLElement | null) {
  if (!pane || !canSmoothMotion() || !pane.clientWidth) return;
  // Keep the scroll container, focus and fixed-position descendants in place.
  const animation = play(pane, [{ opacity: 0.55 }, { opacity: 1 }], 180, "--ease-out");
  return () => animation.cancel();
}

// Size the workspace once at its final width, then ease the centered content
// to the new midpoint. The observer never writes layout properties.
export function followChatCenter(chat: HTMLElement) {
  let previous: { left: number; right: number; center: number } | undefined;
  let windowWidth = window.innerWidth;
  let width = 0;
  let active: Animation[] = [];
  const cancel = () => {
    for (const animation of active) animation.cancel();
    active = [];
  };
  const observer = new ResizeObserver(([entry]) => {
    if (width === entry.contentRect.width) return;
    width = entry.contentRect.width;
    const rect = chat.getBoundingClientRect();
    // Inspector padding narrows the reading column but leaves the header full width.
    const center = rect.left + entry.contentRect.x + width / 2;
    const before = previous;
    previous = width ? { left: rect.left, right: rect.right, center } : undefined;
    const resizing = windowWidth !== window.innerWidth || document.body.classList.contains("cy-is-resizing")
      || document.querySelector(".cy-browser-dock-resizer.is-dragging, .cy-resize-handle.is-dragging");
    windowWidth = window.innerWidth;
    if (!before || !width || resizing || !canSmoothMotion()) {
      cancel();
      return;
    }
    const left = before.left - rect.left;
    const right = before.right - rect.right;
    const parts = chat.querySelectorAll<HTMLElement>(
      ".cy-chat-header-left, .cy-chat-header-actions, .cy-chat-scroll-wrap, .cy-composer-dock-inner"
    );
    const shifts = Array.from(parts, part => {
      const shift = part.classList.contains("cy-chat-header-left") ? left
        : part.classList.contains("cy-chat-header-actions") ? right : before.center - center;
      const carry = active.length ? parseFloat(getComputedStyle(part).translate) || 0 : 0;
      return { part, offset: shift + carry };
    });
    cancel();
    for (const { part, offset } of shifts) {
      if (Math.abs(offset) < 1) continue;
      active.push(play(part, [{ translate: offset + "px" }, { translate: "0px" }], 250, "--ease-drawer"));
    }
  });
  observer.observe(chat);
  return () => { observer.disconnect(); cancel(); };
}
