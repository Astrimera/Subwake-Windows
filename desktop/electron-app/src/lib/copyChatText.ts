/** Copy a chat selection even on desktop builds without the async clipboard API. */
export async function copyChatText(text: string): Promise<boolean> {
  try {
    if (typeof navigator.clipboard?.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // The selection-based fallback still works in some desktop environments.
  }

  const focused = document.activeElement;
  const editor = focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement
    ? focused : null;
  const start = editor?.selectionStart;
  const end = editor?.selectionEnd;
  const direction = editor?.selectionDirection;
  const selected = editor ? null : document.getSelection();
  const ranges = selected && Array.from({ length: selected.rangeCount }, (_, i) =>
    selected.getRangeAt(i).cloneRange());
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.tabIndex = -1;
  Object.assign(area.style, { position: "fixed", inset: "0 auto auto 0", opacity: "0", pointerEvents: "none" });
  try {
    document.body.appendChild(area);
    area.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    if (focused instanceof HTMLElement && focused.isConnected) focused.focus({ preventScroll: true });
    if (editor?.isConnected && start != null && end != null && editor.selectionStart != null) {
      editor.setSelectionRange(start, end, direction ?? undefined);
    } else if (selected && ranges) {
      selected.removeAllRanges();
      for (const range of ranges) {
        if (range.commonAncestorContainer.isConnected) selected.addRange(range);
      }
    }
  }
}
