import type { SnowClearance } from "./snowBank";

export type SnowAnchor = {
  element: Element;
  x: number;
  y: number;
  width: number;
  maxDepth: number;
};

// These controls sit in front of the snowfall. Do not mask the top edge of
// the composer itself, where flakes land and can still be picked up.
export const foregroundControls = [
  ".cy-composer-input-row", ".cy-composer-toolbar", ".cy-chat-search-bar",
  ".cy-mention-popover", ".cy-popover-menu", ".cy-target-popover",
  ".cy-ctx-menu", ".cy-select-menu",
].join(",");

const surfaces = [
  ".cy-composer-shell",
  ".cy-msg-user-bubble",
  ".cy-msg-assistant-bubble",
  ".cy-sb-global-card",
  ".cy-sb-project-card",
  ".cy-sb-models-card",
  ".cy-chat-work-proposal",
  ".cy-reminder-card",
  ".cy-work-card",
  ".cy-work-editor",
  ".cy-page-card",
  ".cy-plugin-card",
  ".cy-cu-session-card",
  ".cy-agent-card",
  ".cy-task-card",
  ".cy-mp-kpi-card",
  ".cy-mp-panel",
  ".cy-card",
].join(",");

const excluded = [
  "[inert]",
  "[hidden]",
  "[aria-hidden=true]",
  "[role=menu]",
  "[role=dialog]",
  ".cy-keepalive-pane.is-hidden",
  ".cy-tb-popover",
  ".cy-modal-overlay",
].join(",");

function measure(element: Element, top: number): SnowAnchor | null {
  if (!element.isConnected || element.closest(excluded)) return null;
  const classes = element.classList;
  // In the regular transcript the assistant's text has no bubble.
  if (classes.contains("cy-msg-assistant-bubble") && !element.closest(".cy-chat-bubbles")) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width < 42 || rect.height < 20 || rect.top < top + 8 || rect.top > innerHeight - 4) return null;
  const style = getComputedStyle(element);
  if (style.visibility !== "visible" || style.opacity === "0") return null;
  const inset = Math.min(rect.width * 0.19, Math.max(5, parseFloat(style.borderTopLeftRadius) || 0));
  const x = Math.max(0, rect.left + inset);
  const width = Math.min(innerWidth, rect.right - inset) - x;
  if (width < 26) return null;
  const depth = classes.contains("cy-composer-shell")
    ? 28
    : classes.contains("cy-msg-user-bubble")
      ? 16
      : classes.contains("cy-msg-assistant-bubble")
        ? 18
        : classes.contains("cy-sb-project-card")
          ? 12
          : element.matches(".cy-sb-global-card,.cy-sb-models-card")
            ? 18
            : 23;
  const maxDepth = Math.min(depth, rect.top - top);
  // A card may still intersect its scrollport while the upper edge is clipped
  // behind a sticky heading or another panel. Do not float snow over that panel.
  for (const fraction of [0.5, 0.04, 0.96]) {
    const px = x + width * fraction;
    if (!element.contains(document.elementFromPoint(px, rect.top + 3))) return null;
    const above = document.elementFromPoint(px, rect.top - maxDepth * 0.48);
    if (
      above?.closest(
        "[role=menu], [role=dialog], .cy-tb-popover, .cy-md, button, input, textarea, h1, h2, h3",
      )
    ) {
      return null;
    }
  }
  return { element, x, y: rect.top + 1, width, maxDepth };
}

/** Track the visible top edges in viewport CSS pixels, independently of the snow animation loop. */
export function watchSnowSurfaces(
  publish: (anchors: SnowAnchor[], clearance: SnowClearance[]) => void,
  foreground: (rects: DOMRect[]) => void,
): () => void {
  const visible = new Set<Element>();
  const tracked = new Set<Element>();
  let frame = 0;
  let previous: SnowAnchor[] | undefined;
  let protectedAreas: SnowClearance[] = [];
  function update() {
    frame = 0;
    const covers: DOMRect[] = [];
    for (const control of document.querySelectorAll(foregroundControls)) {
      if (control.closest("[inert], [hidden], .cy-keepalive-pane.is-hidden")) continue;
      const rect = control.getBoundingClientRect();
      if (rect.height && rect.width && rect.bottom > 0 && rect.top < innerHeight) covers.push(rect);
    }
    foreground(covers);
    const top = document.querySelector(".cy-titlebar")?.getBoundingClientRect().bottom ?? 0;
    const next: SnowAnchor[] = [];
    for (const el of visible) {
      const a = measure(el, top);
      if (
        !a ||
        next.some(
          (b) =>
            Math.abs(a.y - b.y) < Math.max(a.maxDepth, b.maxDepth) &&
            a.x < b.x + b.width &&
            b.x < a.x + a.width,
        )
      )
        continue;
      next.push(a);
    }
    const clearance: SnowClearance[] = [];
    for (const el of document.querySelectorAll(".cy-composer-shell,.cy-sb-models-main,.cy-navrail-btn")) {
      if (el.closest(excluded)) continue;
      // The visible glyph itself can be aria-hidden inside a labelled button.
      const bounds = el.matches(".cy-navrail-btn") ? (el.querySelector("svg") ?? el) : el;
      const { left, right, bottom, width } = bounds.getBoundingClientRect();
      if (!width || bottom < innerHeight - 32 || bottom > innerHeight || right < 0 || left > innerWidth)
        continue;
      clearance.push({ left: left - 8, right: right + 8, depth: Math.max(6, innerHeight - bottom - 2) });
    }
    const sameFloor =
      clearance.length === protectedAreas.length &&
      clearance.every((a, i) => {
        const b = protectedAreas[i];
        return a.left === b.left && a.right === b.right && a.depth === b.depth;
      });
    const last = previous;
    if (
      sameFloor &&
      last &&
      next.length === last.length &&
      next.every((a, i) => {
        const b = last[i];
        return (
          a.element === b.element &&
          a.x === b.x &&
          a.y === b.y &&
          a.width === b.width &&
          a.maxDepth === b.maxDepth
        );
      })
    )
      return;
    previous = next;
    if (!sameFloor) protectedAreas = clearance;
    publish(next, protectedAreas);
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(update);
  }
  const size = new ResizeObserver(schedule);
  const view = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!tracked.has(entry.target)) continue;
      if (entry.isIntersecting) {
        visible.add(entry.target);
        size.observe(entry.target);
      } else {
        visible.delete(entry.target);
        size.unobserve(entry.target);
      }
    }
    schedule();
  });
  function track(el: Element) {
    if (tracked.has(el)) return;
    tracked.add(el);
    view.observe(el);
  }
  function untrack(el: Element) {
    tracked.delete(el);
    visible.delete(el);
    view.unobserve(el);
    size.unobserve(el);
  }
  // Index only new subtrees. Scroll and resize never scan the full conversation.
  const changes = new MutationObserver((records) => {
    let removed = false;
    for (const record of records) {
      if (
        record.type === "attributes" &&
        record.attributeName === "class" &&
        record.target instanceof Element
      ) {
        if (record.target.matches(surfaces)) track(record.target);
        else if (tracked.has(record.target)) untrack(record.target);
      }
      record.addedNodes.forEach((node) => {
        if (!(node instanceof Element) || !node.isConnected) return;
        if (node.matches(surfaces)) track(node);
        node.querySelectorAll(surfaces).forEach(track);
      });
      if (!removed)
        record.removedNodes.forEach((node) => {
          if (node instanceof Element) removed = true;
        });
    }
    if (removed) for (const el of tracked) if (!el.isConnected) untrack(el);
    schedule();
  });
  changes.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["class", "hidden", "aria-hidden", "inert", "open"],
  });
  document.querySelectorAll(surfaces).forEach(track);
  size.observe(document.body);
  const events = [
    "scroll",
    "resize",
    "load",
    "animationend",
    "animationcancel",
    "transitionend",
    "transitioncancel",
  ];
  for (const event of events) window.addEventListener(event, schedule, { capture: true, passive: true });
  // Position-only changes, e.g. a sibling growing during a stream, need not resize the card.
  const timer = window.setInterval(schedule, 800);
  schedule();
  return () => {
    window.clearInterval(timer);
    for (const event of events) window.removeEventListener(event, schedule, true);
    changes.disconnect();
    size.disconnect();
    view.disconnect();
    cancelAnimationFrame(frame);
  };
}
