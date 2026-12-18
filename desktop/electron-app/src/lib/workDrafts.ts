import { useSyncExternalStore, type SetStateAction } from "react";

// Owned by a page or a single inspector chat. Fields (especially credentials)
// must never go to localStorage, the server, or a cache shared across chats.
export function draftField<T>(initial: T) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    subscribe(callback: () => void) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
    read: () => current,
    write(next: SetStateAction<T>) {
      const value = typeof next === "function" ? (next as (prior: T) => T)(current) : next;
      if (Object.is(current, value)) return;
      current = value;
      listeners.forEach(callback => callback());
    },
  };
}

export function useDraftField<T>(field: ReturnType<typeof draftField<T>>) {
  return [useSyncExternalStore(field.subscribe, field.read), field.write] as const;
}
