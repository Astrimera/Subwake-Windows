import type { ChatStyle } from "./appearanceSettings";
import type { CoordinatorMessage } from "../types/protocol";

type Viewport = Pick<HTMLElement, "clientHeight" | "scrollHeight" | "scrollTop">;

export function chatReplySignature(messages?: CoordinatorMessage[]) {
  const last = messages?.at(-1);
  if (!last) return "";
  const id = last.stable_key || (last.role === "user" && last.request_id
    ? `user-req:${last.request_id}` : last.id);
  return `${id}\0${last.text || ""}`;
}

// Anchor a visible block, so replies arriving at the other end during the
// request don't affect the offset. Chromium may already have anchored it.
export function captureHistoryAnchor(viewport: HTMLElement) {
  const top = viewport.getBoundingClientRect().top;
  const blocks = viewport.querySelectorAll<HTMLElement>("[data-block-id]");
  const anchor = Array.from(blocks).find(block => block.getBoundingClientRect().bottom > top);
  const offset = anchor && anchor.getBoundingClientRect().top - top;
  const height = viewport.scrollHeight;
  const scrollTop = viewport.scrollTop;
  return () => {
    if (anchor && offset != null && viewport.contains(anchor)) {
      viewport.scrollTop += anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset;
    } else if (height > 0 && viewport.scrollHeight > height) {
      viewport.scrollTop = scrollTop + viewport.scrollHeight - height;
    }
  };
}

// Reflow only on a user-initiated switch. Preserve the middle visible block
// rather than a pixel offset, which changes when earlier replies wrap.
export function switchChatStyle(
  workspace: HTMLElement,
  viewport: HTMLElement,
  style: ChatStyle,
  followTail: boolean,
) {
  if (!workspace.dataset.chatStyle || !viewport.clientHeight || viewport.classList.contains("is-empty")) {
    workspace.dataset.chatStyle = style;
    return;
  }
  if (followTail) {
    workspace.dataset.chatStyle = style;
    viewport.scrollTop = viewport.scrollHeight;
    return;
  }
  const middle = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
  const blocks = viewport.querySelectorAll<HTMLElement>("[data-block-id]");
  const anchor = Array.from(blocks).find((block) => block.getBoundingClientRect().bottom >= middle);
  const oldTop = anchor?.getBoundingClientRect().top;
  workspace.dataset.chatStyle = style;
  if (anchor && oldTop !== undefined) {
    viewport.scrollTop += anchor.getBoundingClientRect().top - oldTop;
  }
}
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
