import { useLayoutEffect, useRef, type RefObject } from "react";

/** Native modality prevents background keyboard and pointer interactions. */
export function useModalDialog(open: boolean, input: RefObject<HTMLElement>) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    input.current?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected && opener.getClientRects().length &&
          document.activeElement === document.body) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open, input]);
  return ref;
}

// Portals opened inside individual pages are not tracked by the app shell.
// Prefer the focused native modal when multiple dialogs are stacked.
export function activeModal() {
  return document.activeElement?.closest<HTMLElement>("dialog:modal")
    ?? document.querySelector<HTMLElement>("dialog:modal")
    ?? Array.from(document.querySelectorAll<HTMLElement>('.cy-modal-backdrop, [aria-modal="true"]'))
      .reverse().find(node => !node.closest('[inert], [hidden], [aria-hidden="true"]') &&
        node.checkVisibility({ visibilityProperty: true }));
}

// Edge tabs must never reach keyboard shortcuts or the editor behind an open dialog.
export function loopDialogTab(event: KeyboardEvent) {
  if (event.key !== "Tab" || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
  const modal = activeModal();
  if (!modal) return;
  const items = Array.from(modal.querySelectorAll<HTMLElement>(
    'button, input, textarea, select, a[href], [tabindex], [contenteditable="true"]'
  )).filter(node => node.tabIndex >= 0 && !node.matches(":disabled") &&
    !node.closest('[inert], [aria-hidden="true"]') && node.checkVisibility({ visibilityProperty: true }));
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (index < 0 || (event.shiftKey ? index === 0 : index === items.length - 1)) {
    event.preventDefault();
    (event.shiftKey ? items.at(-1) : items[0])?.focus();
  }
}
