import { useLayoutEffect, useState } from "react";

/** Keep an already closed room menu painted briefly while removing it from input and accessibility. */
export function useRoomDisclosure<T>(value: T | null) {
  const [last, setLast] = useState<T | null>(value);
  const animate = document.documentElement.hasAttribute("data-ui-3d") &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  useLayoutEffect(() => {
    if (value !== null || !animate) { setLast(value); return; }
    if (last === null) return;
    const timer = window.setTimeout(() => setLast(null), 150);
    return () => window.clearTimeout(timer);
  }, [value, last, animate]);
  const shown = value ?? (animate ? last : null);
  const closingProps = value === null && shown !== null
    ? { "data-room-closing": true, "aria-hidden": true, inert: "" } as const : {};
  return { shown, closingProps };
}

