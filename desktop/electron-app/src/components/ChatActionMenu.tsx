import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";

export type ChatMenuAction = {
  id: string;
  icon: React.ReactNode;
  label: string;
  run: () => void;
  dividerBefore?: boolean;
  danger?: boolean;
};

interface Props {
  x: number;
  y: number;
  alignRight?: boolean;
  onClose: () => void;
  actions: ChatMenuAction[];
  trigger?: HTMLElement;
  popoverOwner?: string;
  label?: string;
}

/** All chat menus render outside the scroll container, including the first and last rows. */
export function ChatActionMenu({ x, y, alignRight, actions, onClose, trigger, popoverOwner, label }: Props) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; ready: boolean }>({
    left: x,
    top: y,
    ready: false,
  });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = alignRight ? x - rect.width : x;
    if (left + rect.width > vw - pad) {
      left = vw - rect.width - pad;
    }
    if (left < pad) left = pad;

    let top = y;
    if (top + rect.height > vh - pad) {
      top = Math.max(pad, y - rect.height - 4);
    }
    const safeTop = (document.querySelector(".cy-titlebar")?.getBoundingClientRect().bottom ?? 0) + pad;
    if (top < safeTop) top = safeTop;

    setCoords({ left, top, ready: true });
  }, [x, y, alignRight, actions.length]);

  useLayoutEffect(() => {
    if (coords.ready)
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [coords.ready]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node) && !trigger?.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        trigger?.focus({ preventScroll: true });
        onClose();
        return;
      }
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
        const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
        if (!items || items.length === 0) return;
        e.preventDefault();
        const list = Array.from(items);
        const current = list.indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          current === -1 ? (delta > 0 ? 0 : list.length - 1) : (current + delta + list.length) % list.length;
        const target = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : nextIdx;
        list[target]?.focus();
      }
    };
    const onResize = () => onClose();
    const onBlur = () => onClose();
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node) || menuRef.current?.contains(e.target)) return;
      // A streaming reply, a resize or a background panel can scroll without
      // moving the menu's anchor. Dismiss only when the anchor itself moves.
      if (trigger?.isConnected && !e.target.contains(trigger)) return;
      onClose();
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
    };
  }, [onClose, trigger]);

  return createPortal(
    <div
      ref={menuRef}
      data-cy-popover={popoverOwner}
      className={cn("cy-ctx-menu cy-context-menu cy-chat-actions", coords.ready && "is-ready")}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      role="menu"
      aria-label={label ?? t("sidebar.chatActions")}
    >
      {actions.map((action) => (
        <React.Fragment key={action.id}>
          {action.dividerBefore && <div className="cy-ctx-divider" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={cn("cy-ctx-item", action.danger && "is-danger")}
            data-action={action.id}
            onClick={() => {
              trigger?.focus({ preventScroll: true });
              onClose();
              action.run();
            }}
          >
            <span className="cy-ctx-icon" aria-hidden="true">
              {action.icon}
            </span>
            <span className="cy-ctx-label">{action.label}</span>
          </button>
        </React.Fragment>
      ))}
    </div>,
    document.body
  );
}
