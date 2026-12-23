// Composer menus are absolutely positioned inside a clipped conversation.
// Keep their controls inside that pane even if a long draft wraps the toolbar
// or a docked browser takes part of the window.
export function positionComposerPopup(shell: HTMLElement, selector: string) {
  const panel = shell.querySelector<HTMLElement>(selector);
  const anchor = panel?.parentElement;
  const workspace = shell.closest<HTMLElement>(".cy-chat-workspace");
  if (!anchor || !panel || !workspace) return;

  const header = workspace.querySelector<HTMLElement>(":scope > .cy-chat-header");
  const alignEnd = anchor.closest(".cy-composer-tools-right") || panel.matches(".cy-popover-prompt-injection");
  let frame = 0;
  const place = () => {
    frame = 0;
    if (!panel.isConnected || !anchor.offsetWidth) return;
    const rect = workspace.getBoundingClientRect();
    const button = anchor.getBoundingClientRect();
    // The titlebar floats above the workspace. Its buttons remain interactive
    // even if the workspace itself can paint behind them.
    const top = Math.ceil(Math.max(0, rect.top, header?.getBoundingClientRect().bottom ?? 0) + 8);
    const left = Math.ceil(Math.max(0, rect.left) + 8);
    const right = Math.floor(Math.min(window.innerWidth, rect.right) - 8);
    const bottom = Math.floor(Math.min(window.innerHeight, rect.bottom) - 8);
    if (bottom <= top || right <= left) return;

    // New conversations start near the center. A long draft can put the
    // trigger closer to either edge, so let the larger side take a tall menu.
    const above = Math.floor(button.top - 8 - top);
    const below = Math.floor(bottom - button.bottom - 8);
    const opensDown = below > above && above < 310;
    const height = Math.min(bottom - top, Math.max(140, opensDown ? below : above));
    panel.style.setProperty("--popup-height", height + "px");
    panel.style.setProperty("--popup-width", (right - left) + "px");
    const width = panel.offsetWidth;
    const x = Math.max(left, Math.min(alignEnd ? button.right - width : button.left, right - width));
    panel.style.setProperty("--popup-origin", Math.round(button.left + button.width / 2 - x) + "px");
    const y = opensDown ? Math.max(top, Math.min(button.bottom + 8, bottom - panel.offsetHeight))
      : Math.max(top, button.top - 8 - panel.offsetHeight);
    panel.style.transformOrigin = "var(--popup-origin) " + (opensDown ? "top" : "bottom");
    panel.style.inset = (y - button.top - anchor.clientTop) + "px auto auto " +
      (x - button.left - anchor.clientLeft) + "px";
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };
  place();
  const observer = new ResizeObserver(schedule);
  for (const element of new Set([panel, anchor, shell, workspace])) observer.observe(element);
  if (header) observer.observe(header);
  window.addEventListener("resize", schedule);
  shell.addEventListener("animationend", schedule);
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    window.removeEventListener("resize", schedule);
    shell.removeEventListener("animationend", schedule);
  };
}
