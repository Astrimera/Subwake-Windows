import { useCallback, useEffect, useRef, useState } from "react";
import type { V1StreamStatusPayload } from "../types/protocol";

/** Main owns transport reconnects. A missing initial snapshot or a rejected
 * stream-start IPC leaves no transport at all, so the renderer owns that gap. */
export function useStreamRecovery(ready: boolean, state: V1StreamStatusPayload["state"],
  refresh: (options: { startStream: boolean }) => Promise<void>) {
  const [delayed, setDelayed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const inFlight = useRef(false);
  const attempts = useRef(0);
  const recovering = ready && state !== "connected";

  useEffect(() => {
    if (!recovering) {
      attempts.current = 0;
      setDelayed(false);
      return;
    }
    const timer = window.setTimeout(() => setDelayed(true), 1200);
    return () => window.clearTimeout(timer);
  }, [recovering]);

  const retry = useCallback(async () => {
    if (!recovering || inFlight.current) return;
    inFlight.current = true;
    setRetrying(true);
    attempts.current++;
    try {
      await refresh({ startStream: true });
    } finally {
      inFlight.current = false;
      setRetrying(false);
    }
  }, [recovering, refresh]);

  useEffect(() => {
    if (!recovering || state !== "disconnected" || retrying) return;
    const delay = Math.min(30000, 2400 * 2 ** Math.min(4, attempts.current));
    const timer = window.setTimeout(() => void retry(), delay);
    return () => window.clearTimeout(timer);
  }, [recovering, state, retrying, retry]);

  return { showRetry: recovering && delayed, retrying, retry };
}
