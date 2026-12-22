import { useLayoutEffect, useState } from "react";
import { canSmoothMotion, EXIT_HOLD_MS } from "./smoothMotion";

/** Keep a closing surface painted briefly, with no input or accessibility target. */
export function useRoomDisclosure<T>(value: T | null) {
  const animate = canSmoothMotion() || (typeof document !== "undefined" && document.documentElement.hasAttribute("data-ui-3d") &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  return useDisclosure(value, animate);
}

export function useSmoothPresence<T>(value: T | null) {
  return useDisclosure(value, canSmoothMotion());
}

function useDisclosure<T>(value: T | null, animate: boolean) {
  const [last, setLast] = useState<T | null>(value);
  useLayoutEffect(() => {
    if (value !== null || !animate) { setLast(value); return; }
    if (last === null) return;
    const timer = window.setTimeout(() => setLast(null), EXIT_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [value, last, animate]);
  const shown = value ?? (animate ? last : null);
  const closingProps = value === null && shown !== null
    ? { "data-room-closing": true, "aria-hidden": true, inert: "" } as const : {};
  return { shown, closingProps };
}

