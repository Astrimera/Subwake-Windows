// Composer menus are absolutely positioned inside a clipped conversation.
// Keep their controls inside that pane even if a long draft wraps the toolbar
// or a docked browser takes part of the window.
export function positionComposerPopup(shell: HTMLElement, selector: string) {
  const panel = shell.querySelector<HTMLElement>(selector);
  const anchor = panel?.parentElement;
  const workspace = shell.closest<HTMLElement>(".cy-chat-workspace");
  if (!anchor || !panel || !workspace) return;

  const alignEnd = panel.matches(".cy-perm-popover, .cy-popover-prompt-injection");
  let frame = 0;
  const place = () => {
    frame = 0;
    if (!panel.isConnected || !anchor.offsetWidth) return;
    const rect = workspace.getBoundingClientRect();
    const button = anchor.getBoundingClientRect();
    const top = Math.ceil(Math.max(0, rect.top) + 8);
    const left = Math.ceil(Math.max(0, rect.left) + 8);
    const right = Math.floor(Math.min(window.innerWidth, rect.right) - 8);
    const bottom = Math.floor(Math.min(window.innerHeight, rect.bottom) - 8);
    if (bottom <= top || right <= left) return;

    // Prefer the space above the trigger. In short windows keep at least
    // the search box and the first few options accessible.
    const above = Math.floor(button.top - 8 - top);
    const height = Math.min(bottom - top, Math.max(204, above));
    panel.style.setProperty("--popup-height", height + "px");
    panel.style.setProperty("--popup-width", (right - left) + "px");
    const width = panel.offsetWidth;
    const x = Math.max(left, Math.min(alignEnd ? button.right - width : button.left, right - width));
    panel.style.setProperty("--popup-origin", Math.round(button.left + button.width / 2 - x) + "px");
    const y = Math.max(top, button.top - 8 - panel.offsetHeight);
    panel.style.inset = (y - button.top - anchor.clientTop) + "px auto auto " +
      (x - button.left - anchor.clientLeft) + "px";
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };
  place();
  const observer = new ResizeObserver(schedule);
  for (const element of new Set([panel, anchor, shell, workspace])) observer.observe(element);
  window.addEventListener("resize", schedule);
  shell.addEventListener("animationend", schedule);
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    window.removeEventListener("resize", schedule);
    shell.removeEventListener("animationend", schedule);
  };
}
