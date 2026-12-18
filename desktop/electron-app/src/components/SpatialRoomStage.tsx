import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import type { AppPageId } from "../types/protocol";
import { focalLength, STATIONS, WALLS, type RoomSize, type RoomWall } from "../lib/roomGeometry";
import { RoomArchitecture } from "./room/RoomArchitecture";
import { StudioContext } from "./room/RoomStation";
import { useRoomCamera } from "./room/useRoomCamera";
import { IconSidebarLeft, IconArrowLeft, IconBox3d } from "./Icons";

interface Props {
  enabled: boolean;
  focus: AppPageId | null;
  settled: AppPageId | null;
  onSettle: (page: AppPageId | null) => void;
  onSelect: (page: AppPageId) => void;
  onOverview: () => void;
  navOpen: boolean;
  onToggleNav: () => void;
  children: React.ReactNode;
}

export function SpatialRoomStage({ enabled, focus, settled, onSettle, onSelect, onOverview, navOpen, onToggleNav, children }: Props) {
  const { t } = useI18n();
  const lens = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const navToggle = useRef<HTMLButtonElement>(null);
  const [size, setSize] = useState<RoomSize>({ width: 0, height: 0 });
  const [wall, setWall] = useState<RoomWall>("conversation");
  const gesture = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
  const ignoreClick = useRef(false);
  const returnTarget = useRef<AppPageId | null>(null);

  useLayoutEffect(() => {
    const node = lens.current;
    if (!enabled || !node) return;
    const measure = () => {
      const width = node.clientWidth, height = node.clientHeight;
      setSize(old => old.width === width && old.height === height ? old : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !navOpen) return;
    document.querySelector<HTMLElement>("[data-room-nav] > .cy-navrail .cy-navrail-btn.is-active")
      ?.focus({ preventScroll: true });
    const dismiss = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(".cy-navrail, .cy-room-nav-toggle")) onToggleNav();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing) {
        e.preventDefault();
        onToggleNav();
        navToggle.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", escape);
    };
  }, [enabled, navOpen, onToggleNav]);

  const camera = useRoomCamera(world, size, enabled, focus, onSettle, setWall);
  const studio = useMemo(() => enabled && size.width && size.height
    ? { size, wall, page: focus, settled, select: onSelect } : null,
    [enabled, size, wall, focus, settled, onSelect]);
  const chooseWall = (next: RoomWall) => {
    camera.turnToWall(next);
    if (focus) {
      returnTarget.current = STATIONS[focus].wall === next ? focus : null;
      onOverview();
    }
  };
  useLayoutEffect(() => {
    if (!focus && returnTarget.current) {
      // Chromium can leave focus inside the old screen until its inert state
      // is applied. Restore focus before it falls back to the document body.
      if (enabled && (document.activeElement === document.body || world.current?.contains(document.activeElement))) {
        world.current?.querySelector<HTMLElement>('[data-room-target="' + returnTarget.current + '"]')?.focus({ preventScroll: true });
      }
      returnTarget.current = null;
    }
  }, [enabled, focus]);
  const dragEnd = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (gesture.current?.id !== e.pointerId) return;
    gesture.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    delete e.currentTarget.dataset.dragging;
  }, []);
  const previousSettled = useRef<AppPageId | null>(null);
  useLayoutEffect(() => {
    if (enabled && settled && settled === focus && previousSettled.current !== settled) {
      world.current?.querySelector<HTMLElement>('[data-room-screen="' + settled + '"]')?.focus({ preventScroll: true });
    }
    previousSettled.current = settled;
  }, [enabled, settled, focus]);

  return <StudioContext.Provider value={studio}>
    <div className="cy-room-bay" data-studio={enabled || undefined} data-focus={enabled && focus || undefined}
      onKeyDown={e => {
        if (!enabled || e.defaultPrevented || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
        const el = e.target as HTMLElement;
        if (el.closest("input,textarea,select,[contenteditable=true],[role=dialog],[role=menu],[role=listbox]")) return;
        if (navOpen) return;
        if (e.key === "Escape" && focus) {
          // A picker and its toolbar close in separate steps. Give the open
          // control priority over moving the camera back to the wall.
          const overlays = document.querySelectorAll(
            '[aria-modal=true],.cy-popover-menu,.cy-select-menu,.cy-ctx-menu,.cy-tb-popover,.cy-target-popover,' +
            '.cy-composer-shell.is-dot-tools-open,.cy-chat-search-bar,[role=menu]'
          );
          if (Array.from(overlays).some(item => !item.closest("[inert]") && item.getClientRects().length)) return;
          e.preventDefault();
          chooseWall(STATIONS[focus].wall);
          return;
        }
        if (!focus && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
          e.preventDefault();
          const next = WALLS[(WALLS.indexOf(wall) + (e.key === "ArrowRight" ? 1 : 3)) % WALLS.length];
          chooseWall(next);
          e.currentTarget.querySelector<HTMLElement>('[data-wall-link="' + next + '"]')?.focus({ preventScroll: true });
        }
      }}>
      <div className="cy-room-lens" ref={lens}
        style={enabled && size.width ? { perspective: focalLength(size) } : undefined}
        onPointerDownCapture={e => {
          ignoreClick.current = false;
          if (!enabled || focus || !e.isPrimary || e.button !== 0) return;
          gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
        }}
        onPointerMoveCapture={e => {
          const g = gesture.current;
          if (!g || g.id !== e.pointerId || focus || !enabled) return;
          if (e.buttons === 0) { dragEnd(e); return; }
          const dx = e.clientX - g.x, dy = e.clientY - g.y;
          if (!g.moved && Math.hypot(dx, dy) < 5) return;
          if (!g.moved) {
            g.moved = true;
            ignoreClick.current = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            e.currentTarget.dataset.dragging = "true";
          }
          g.x = e.clientX; g.y = e.clientY;
          camera.drag(dx, dy);
          e.preventDefault();
        }}
        onPointerUpCapture={dragEnd} onPointerCancelCapture={dragEnd} onLostPointerCapture={dragEnd}
        onClickCapture={e => {
          if (ignoreClick.current) { ignoreClick.current = false; e.preventDefault(); e.stopPropagation(); }
        }}>
        <div className="cy-room-world" ref={world}>
          {enabled && <RoomArchitecture />}
          {children}
        </div>
      </div>
      {enabled && <nav className="cy-room-controls" aria-label={t("settings.roomCameraBar")}>
        <button type="button" className="cy-room-nav-toggle" ref={navToggle} aria-label={t("room.navigation")}
          title={t("room.navigation")} aria-expanded={navOpen} onClick={onToggleNav}><IconSidebarLeft size={17} /></button>
        {focus ? <button className="cy-room-back" type="button" onClick={() => chooseWall(STATIONS[focus].wall)}>
          <IconArrowLeft size={16} />{t("room.overview")}
        </button> : <span className="cy-room-compass" title={t("room.dragHint")}><IconBox3d size={16} /></span>}
        <div className="cy-room-directions">
          {WALLS.map(id => <button key={id} type="button" data-wall-link={id}
            className={wall === id ? "is-current" : undefined} aria-pressed={wall === id}
            onClick={() => chooseWall(id)}>{t("room." + id)}</button>)}
        </div>
      </nav>}
    </div>
  </StudioContext.Provider>;
}

