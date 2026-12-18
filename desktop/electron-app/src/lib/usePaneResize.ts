import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

interface PaneResize {
  enabled: boolean;
  side: "left" | "right";
  width: number;
  min: number;
  max: number;
  reset?: number;
  onResize: (next: number) => void;
}

// Only the pointer that grabbed a separator may change or release its pane.
// The window listeners also cover a lost capture and switching to another app.
export function usePaneResize({ enabled, side, width, min, max, reset, onResize }: PaneResize) {
  const endDrag = useRef<(() => void) | null>(null);
  const [dragging, setDragging] = useState(false);
  const direction = side === "left" ? 1 : -1;
  const resize = (next: number) => onResize(Math.max(min, Math.min(max, Math.round(next))));

  useLayoutEffect(() => () => { endDrag.current?.(); }, [enabled, min, max, side]);

  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled || endDrag.current || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const { pointerId, clientX, currentTarget: handle } = event;
    setDragging(true);
    const move = (e: PointerEvent) => {
      if (e.pointerId === pointerId) resize(width + direction * (e.clientX - clientX));
    };
    const stop = (e: PointerEvent) => { if (e.pointerId === pointerId) finish(); };
    const finish = () => {
      endDrag.current = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", finish);
      handle.removeEventListener("lostpointercapture", stop);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      setDragging(false);
    };
    endDrag.current = finish;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", finish);
    handle.addEventListener("lostpointercapture", stop);
    try { handle.setPointerCapture(pointerId); } catch { /* Window handlers remain active. */ }
  };

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!enabled || event.nativeEvent.isComposing || event.keyCode === 229 || endDrag.current) return;
    const step = direction * (event.shiftKey ? 64 : 16);
    if (event.key === "ArrowLeft") resize(width - step);
    else if (event.key === "ArrowRight") resize(width + step);
    else if (event.key === "Home") resize(min);
    else if (event.key === "End") resize(max);
    else if (event.key === "Enter" && reset !== undefined) resize(reset);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return { dragging, start, keyDown };
}
