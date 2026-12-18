import { useCallback, useEffect, useRef, useState } from "react";
import { desktopBridge } from "../lib/ipc";
import { workApi, type Responsibility, type ResponsibilityView } from "../lib/responsibilities";

export function useResponsibilities(enabled: boolean) {
  const [items, setItems] = useState<ResponsibilityView[]>([]);
  const [listedAt, setListedAt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    // A request already in flight when the schedule was created can omit it.
    // Only a successful list started after its receipt can establish removal.
    const startedAt = Date.now();
    try {
      const { items } = await workApi.list();
      if (ticket === latest.current) {
        setItems(items);
        setListedAt(startedAt);
        setError("");
      }
    } catch (failure) {
      if (ticket === latest.current) {
        setError((failure instanceof Error ? failure.message : String(failure))
          .replace(/^Error invoking remote method '[^']+': Error: /, ""));
      }
    } finally {
      if (ticket === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let pending: ReturnType<typeof setTimeout> | undefined;
    void refresh();
    const off = desktopBridge.onV1Event((event) => {
      if (!/^(responsibility\.|run\.|approval\.|message\.)/.test(event.kind)) return;
      if (pending) clearTimeout(pending);
      pending = setTimeout(() => void refresh(), 160);
    });
    const timer = setInterval(() => void refresh(), 8000);
    return () => {
      latest.current++;
      if (pending) clearTimeout(pending);
      clearInterval(timer);
      off();
    };
  }, [enabled, refresh]);

  function created(item: Responsibility) {
    setItems((current) => current.some(({ id }) => id === item.id) ? current : [{ ...item, runs: [] }, ...current]);
    void refresh();
  }

  return { items, listedAt, loading, error, refresh, created };
}
