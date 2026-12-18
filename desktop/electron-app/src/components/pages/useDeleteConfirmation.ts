import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";

// Two distinct activations of the same visible button are required. A shared
// row/details view must not confirm an action that was armed in the other view.
export function useDeleteConfirmation() {
  const [pending, setPending] = useState<{ id: string; button: HTMLElement } | null>(null);
  const armed = useRef<typeof pending>(null);
  const clear = useCallback(() => {
    armed.current = null;
    setPending(null);
  }, []);

  useEffect(() => {
    if (!pending) return;
    const offButton = (event: Event) => {
      if (!event.composedPath().includes(pending.button)) clear();
    };
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") clear();
      if (event.repeat && event.target === pending.button && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const timer = window.setTimeout(clear, 4000);
    window.addEventListener("pointerdown", offButton, true);
    window.addEventListener("focusin", offButton, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", clear);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", offButton, true);
      window.removeEventListener("focusin", offButton, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", clear);
    };
  }, [pending, clear]);

  const confirm = useCallback((event: MouseEvent<HTMLElement>, id: string) => {
    event.stopPropagation();
    if (event.detail > 1) return false;
    const target = event.currentTarget;
    if (armed.current?.id === id && armed.current.button === target) {
      clear();
      return true;
    }
    armed.current = { id, button: target };
    setPending(armed.current);
    return false;
  }, [clear]);

  return { pending: pending?.id ?? null, confirm, clear };
}
