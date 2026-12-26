import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePaneResize } from "../lib/usePaneResize";
import { activeModal } from "../lib/dialogFocus";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import type { BuiltinBrowserStatus, BuiltinBrowserTabSummary, V1Project } from "../types/protocol";
import {
  BROWSER_VIEWPORT_PRESETS,
  computeFittedViewport,
  loadStoredBrowserViewport,
  minDockWidthForViewport,
  saveStoredBrowserViewport,
} from "../lib/browserViewport";
import {
  SubwakeMarkSmall,
  IconArrowLeft,
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconExternalLink,
  IconFolder,
  IconGlobe,
  IconMaximize,
  IconMinimize,
  IconMonitor,
  IconPanelRightClose,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconShield,
  IconTerminal,
  IconX,
} from "./Icons";
import "../styles/browser.css";

export interface BrowserPanelProps {
  /** Whether this panel currently owns and renders the native embedded Chromium viewport. */
  active: boolean;
  /** True when a modal, command palette, or titlebar dropdown is open above the workspace. */
  occluded: boolean;
  roomPlacement?: "wall" | "focused";
  /** Display mode: full workspace page or right-side split dock alongside chat. */
  mode: "page" | "dock";
  projectId: string | null | undefined;
  projects: ReadonlyMap<string, V1Project>;
  /** Coordinator display name (e.g. "Kevin") for personalized start page title. */
  coordinatorName?: string | null;
  /** Dock width in pixels (only used when mode === "dock"). */
  dockWidth?: number;
  maxDockWidth?: number;
  onChangeDockWidth?: (width: number) => void;
  status: BuiltinBrowserStatus | null;
  onStatusChange?: (status: BuiltinBrowserStatus) => void;
  onSwitchMode: () => void;
  onCloseDock?: () => void;
}

export function resolveOmniboxTarget(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^(https?|about):/i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  // Treat single token containing a dot (no spaces) as a hostname/URL; otherwise run web search.
  if (!/\s/.test(trimmed) && /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(:\d+)?(\/.*)?$/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return `https://cn.bing.com/search?q=${encodeURIComponent(trimmed)}`;
}

function isBlankTab(tab: BuiltinBrowserTabSummary | null): boolean {
  if (!tab) return true;
  if (tab.loading) return false;
  const u = (tab.url || "").trim().toLowerCase();
  return !u || u === "about:blank";
}

function tabDisplayTitle(tab: BuiltinBrowserTabSummary, newTabLabel: string): string {
  const title = (tab.title || "").trim();
  if (title && title.toLowerCase() !== "about:blank") return title;
  const u = (tab.url || "").trim();
  if (!u || u.toLowerCase() === "about:blank") return newTabLabel;
  try {
    return new URL(u).hostname || u;
  } catch {
    return u;
  }
}

export const BrowserPanel = React.memo(function BrowserPanel({
  active,
  occluded,
  roomPlacement,
  mode,
  projectId,
  projects,
  coordinatorName = null,
  dockWidth = 560,
  maxDockWidth = 1200,
  onChangeDockWidth,
  status,
  onStatusChange,
  onSwitchMode,
  onCloseDock,
}: BrowserPanelProps) {
  const { t } = useI18n();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const tabStrip = useRef<HTMLDivElement>(null);
  const groupStrip = useRef<HTMLElement>(null);
  const omniboxRef = useRef<HTMLInputElement | null>(null);
  const resMenuRef = useRef<HTMLDivElement | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [omniboxFocused, setOmniboxFocused] = useState(false);
  const [startSearchDraft, setStartSearchDraft] = useState("");
  const [dismissedNotice, setDismissedNotice] = useState("");
  const actionId = useRef(0);
  const [actionError, setActionError] = useState<"external" | "action" | null>(null);
  const [resMenuOpen, setResMenuOpen] = useState(false);
  const [preferredViewport, setPreferredViewport] = useState(() => loadStoredBrowserViewport());
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const [pickedProject, setPickedProject] = useState<string | null | undefined>();
  useEffect(() => {
    if (!active && mode === "page") setPickedProject(undefined);
  }, [active, mode]);
  const groupId = mode === "page" && pickedProject !== undefined ? pickedProject : projectId;
  const groups = useMemo(() => {
    const result = new Map<string | null, BuiltinBrowserTabSummary[]>([[null, []]]);
    for (const tab of status?.tabs ?? []) {
      const id = tab.project_id ?? null;
      if (!result.has(id)) result.set(id, []);
      result.get(id)!.push(tab);
    }
    if (groupId !== undefined && !result.has(groupId)) result.set(groupId, []);
    return result;
  }, [status?.tabs, groupId]);
  const tabs = groupId === undefined ? [] : groups.get(groupId) ?? [];
  const activeTab = tabs.find(tab => tab.selected_in_project) ?? tabs.find(tab => tab.active) ?? tabs[0] ?? null;
  const groupName = (id: string | null) => id === null ? t("browser.noProject") : projects.get(id)?.title || id;

  const tabId = activeTab?.id;
  const tabUrl = activeTab?.url;
  const tabLoading = !!activeTab?.loading;

  // Scroll only the strip, leaving the containing workspace and WebContentsView in place.
  useLayoutEffect(() => {
    if (!active) return;
    const reveal = (strip: HTMLElement | null, selector: string) => {
      const item = strip?.querySelector<HTMLElement>(selector);
      if (!strip || !item) return;
      const clip = strip.getBoundingClientRect();
      const bounds = item.getBoundingClientRect();
      if (bounds.left < clip.left) strip.scrollLeft += bounds.left - clip.left;
      else if (bounds.right > clip.right) strip.scrollLeft += bounds.right - clip.right;
    };
    reveal(tabStrip.current, '[role="tab"][aria-selected="true"]');
    reveal(groupStrip.current, '[aria-pressed="true"]');
  }, [active, tabId, groupId, tabs.length, groups.size, stageSize.width]);

  useEffect(() => {
    if (!active) return;
    const addressShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "l") return;
      const address = omniboxRef.current;
      if (!address?.checkVisibility() || address.closest("[inert]") || activeModal()) return;
      event.preventDefault();
      address.focus({ preventScroll: true });
      address.select();
    };
    window.addEventListener("keydown", addressShortcut);
    return () => window.removeEventListener("keydown", addressShortcut);
  }, [active]);
  const loadNotice = activeTab?.navigation_error || (activeTab?.can_retry_stopped ? "stopped" : null);
  const noticeKey = tabId + "/" + activeTab?.navigation_id + "/" + loadNotice;
  const inRoom = roomPlacement !== undefined;
  const nativeVisible = !!status?.window_visible;
  const source = useMemo(() => inRoom && tabId && tabUrl && tabUrl !== "about:blank" && !tabLoading
    ? { id: tabId, url: tabUrl } : null, [inRoom, tabId, tabUrl, tabLoading]);
  const currentSource = useRef(source);
  const [preview, setPreview] = useState<{ id: string; url: string; image: string } | null>(null);
  useEffect(() => {
    currentSource.current = source;
    setPreview(null);
    return () => { currentSource.current = null; };
  }, [source]);
  useEffect(() => {
    if (!source || !hasDesktopBridge()) return;
    // Sample while Chromium is attached as well. A detached view can have no compositor frame.
    void desktopBridge.previewBuiltinBrowserTab(source.id, source.url).then(image => {
      if (image && currentSource.current === source) setPreview({ ...source, image });
    }).catch(() => {});
  }, [source, nativeVisible]);

  const logicalWidth = status?.viewport?.width || preferredViewport.width;
  const logicalHeight = status?.viewport?.height || preferredViewport.height;
  const fittedViewport = useMemo(() => {
    if (stageSize.width < 80 || stageSize.height < 80) return null;
    return computeFittedViewport(stageSize.width, stageSize.height, logicalWidth, logicalHeight);
  }, [stageSize.width, stageSize.height, logicalWidth, logicalHeight]);

  const showStartPage = isBlankTab(activeTab);
  // Native WebContentsView is always above the renderer, regardless of z-index.
  // Include independently mounted portals (worker editor, dialogs in pages, etc.).
  const [modalVisible, setModalVisible] = useState(false);
  useLayoutEffect(() => {
    if (!active) return;
    const selector = '[aria-modal="true"], dialog[open]';
    const sync = () => {
      setModalVisible(Array.from(document.querySelectorAll<HTMLElement>(selector)).some(
        (dialog) => !dialog.closest('[hidden], [inert], [aria-hidden="true"]')
          && dialog.getClientRects().length > 0 && getComputedStyle(dialog).visibility !== "hidden"
      ));
    };
    const containsDialog = (node: Node) => node instanceof Element &&
      (node.matches(selector) || !!node.querySelector(selector));
    const observer = new MutationObserver((records) => {
      // Avoid a layout read on every streamed chat token.
      if (records.some((r) => r.type === "attributes"
          ? r.attributeName === "aria-modal" || r.attributeName === "open" || containsDialog(r.target)
          : Array.from(r.addedNodes).some(containsDialog) || Array.from(r.removedNodes).some(containsDialog))) sync();
    });
    observer.observe(document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ["aria-modal", "open", "hidden", "inert", "aria-hidden"],
    });
    sync();
    return () => observer.disconnect();
  }, [active]);
  const effectiveOccluded = occluded || resMenuOpen || modalVisible;
  const shouldShowNativeView = active && !effectiveOccluded && !showStartPage;
  useLayoutEffect(() => {
    omniboxRef.current?.blur();
    setOmniboxFocused(false);
    setStartSearchDraft("");
    setResMenuOpen(false);
    setActionError(null);
    return () => { actionId.current++; };
  }, [active, groupId, tabId]);

  // Close resolution preset menu on outside click or Escape
  useEffect(() => {
    if (!resMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (resMenuRef.current && !resMenuRef.current.contains(ev.target as Node)) {
        setResMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setResMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [resMenuOpen]);

  // Sync omnibox text from active tab URL when user is not typing
  useLayoutEffect(() => {
    if (omniboxFocused) return;
    const rawUrl = activeTab?.url || "";
    setUrlDraft(rawUrl === "about:blank" ? "" : rawUrl);
  }, [activeTab?.id, activeTab?.url, omniboxFocused]);

  const runAction = useCallback(
    async (payload: Record<string, unknown>) => {
      if (!hasDesktopBridge() || groupId === undefined) return;
      const serial = ++actionId.current;
      setActionError(null);
      const external = payload.action === "external";
      try {
        if (external) {
          if (typeof tabUrl === "string" && !(await desktopBridge.openExternal(tabUrl)).ok && serial === actionId.current) {
            setActionError("external");
          }
          return;
        }
        const result = await desktopBridge.runBuiltinBrowserAction({ project_id: groupId, tab_id: tabId, ...payload });
        if (serial !== actionId.current || result?.cancelled || result?.canceled) return;
        if (result?.ok === false) setActionError("action");
        // A refresh failure does not mean that a navigation action failed.
        const fresh = await desktopBridge.getBuiltinBrowserStatus().catch(() => null);
        if (fresh && serial === actionId.current) onStatusChange?.(fresh);
      } catch {
        if (serial === actionId.current) setActionError(external ? "external" : "action");
      }
    },
    [onStatusChange, groupId, tabId, tabUrl]
  );

  const syncViewport = useCallback(() => {
    if (!active) return;
    const el = viewportRef.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      setStageSize((prev) =>
        prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
      );
      if (!hasDesktopBridge()) return;
      if (!shouldShowNativeView || nextW < 80 || nextH < 80) {
        void desktopBridge
          .setBuiltinBrowserViewport({ visible: false, owner: mode, project_id: groupId })
          .catch(() => {});
        return;
      }
      void desktopBridge
        .setBuiltinBrowserViewport({
          visible: true,
          owner: mode,
          project_id: groupId,
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: nextW,
          height: nextH,
        })
        .catch(() => {});
      return;
    }
    if (hasDesktopBridge()) {
      void desktopBridge
        .setBuiltinBrowserViewport({ visible: false, owner: mode, project_id: groupId })
        .catch(() => {});
    }
  }, [active, mode, shouldShowNativeView, groupId]);

  // Keep native Chromium WebContentsView pixel-locked to viewportRef (and measure stage size for framed bezel)
  useLayoutEffect(() => {
    let rafId = 0;
    const schedule = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncViewport();
      });
    };
    syncViewport();

    const el = viewportRef.current;
    let observer: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      observer.observe(el);
    }
    window.addEventListener("resize", schedule);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [syncViewport, dockWidth, mode, activeTab?.id, logicalWidth, logicalHeight]);

  const skipHideOnDeactivateRef = useRef(false);

  // Ensure native view hides when this panel deactivates or unmounts while active
  // (unless explicitly handing off directly between page <-> dock via onSwitchMode).
  useLayoutEffect(() => {
    if (active) {
      skipHideOnDeactivateRef.current = false;
    }
    return () => {
      if (active && !skipHideOnDeactivateRef.current && hasDesktopBridge()) {
        void desktopBridge
          .setBuiltinBrowserViewport({ visible: false, owner: mode })
          .catch(() => {});
      }
      skipHideOnDeactivateRef.current = false;
    };
  }, [active, mode]);

  const navigateTo = useCallback(
    (rawInput: string) => {
      const target = resolveOmniboxTarget(rawInput);
      if (!target) return;
      setUrlDraft(target);
      void runAction({
        action: "navigate",
        url: target,
        include_snapshot: false,
        background: false,
      });
    },
    [runAction]
  );

  const handleSelectViewportPreset = useCallback(
    (width: number, height: number) => {
      setResMenuOpen(false);
      setPreferredViewport({ width, height });
      saveStoredBrowserViewport(width, height);
      if (mode === "dock" && onChangeDockWidth) {
        const minW = minDockWidthForViewport(width);
        if (dockWidth < minW) {
          onChangeDockWidth(minW);
        }
      }
      void runAction({
        action: "set_viewport_size",
        width,
        height,
      });
    },
    [dockWidth, mode, onChangeDockWidth, runAction]
  );

  const dockMax = Math.max(360, Math.min(1200, maxDockWidth));
  const dockMin = Math.min(dockMax, minDockWidthForViewport(logicalWidth));
  const { dragging: draggingDock, start: handleDockResizeStart, keyDown: handleDockKey } = usePaneResize({
    side: "right", enabled: active && mode === "dock" && !!onChangeDockWidth,
    min: dockMin, max: dockMax, width: dockWidth, onResize: next => onChangeDockWidth?.(next),
  });

  const zoomPct = Math.round((activeTab?.zoom_factor ?? 1) * 100);
  const displayScalePct = Math.round((fittedViewport?.scale ?? status?.viewport?.scale ?? 1) * 100);
  const canOpenExternal = Boolean(activeTab?.url && /^https?:\/\//i.test(activeTab.url));
  const presetLabel = useCallback(
    (id: string) => {
      switch (id) {
        case "1280x960":
          return t("browser.viewportPresetTall");
        case "1440x900":
          return t("browser.viewportPresetWide");
        case "1920x1080":
          return t("browser.viewportPresetFhd");
        default:
          return t("browser.viewportPresetDefault");
      }
    },
    [t]
  );

  return (
    <section
      className={cn("cy-browser-root", mode === "dock" && "is-docked")}
      style={mode === "dock" ? { width: `${dockWidth}px` } : undefined}
      aria-label={t("nav.browser")}
    >
      {mode === "dock" ? (
        <div
          className={cn("cy-browser-dock-resizer", draggingDock && "is-dragging")}
          onPointerDown={handleDockResizeStart}
          role="separator"
          aria-orientation="vertical"
          aria-label={t("browser.resizeDock")}
          tabIndex={onChangeDockWidth ? 0 : -1}
          aria-valuemin={dockMin}
          aria-valuemax={dockMax}
          aria-valuenow={dockWidth}
          onKeyDown={handleDockKey}
        />
      ) : null}

      {mode === "page" && (
        <nav className="cy-browser-groups" aria-label={t("browser.projectGroups")}
          ref={groupStrip} onKeyDown={stepBrowserStrip} onWheel={scrollBrowserStrip}>
          {[...groups].map(([id, items]) => (
            <button type="button" key={id ?? ""} aria-pressed={id === groupId}
              title={id ? projects.get(id)?.root || groupName(id) : groupName(id)}
              onClick={() => setPickedProject(id)}>
              {id ? <IconFolder size={14} /> : <IconGlobe size={14} />}
              <span className="cy-browser-group-title">{groupName(id)}</span>
              <span className="cy-browser-group-count">{items.length}</span>
            </button>
          ))}
        </nav>
      )}
      {mode === "dock" && (
        <header className="cy-browser-dock-caption">
          <span className="cy-browser-dock-group" title={groupId === undefined ? t("nav.browser") : groupName(groupId)}>
            {groupId ? <IconFolder size={15} /> : <IconGlobe size={15} />}
            <span className="cy-browser-group-title">{groupId === undefined ? t("nav.browser") : groupName(groupId)}</span>
            {tabs.length > 0 && <span className="cy-browser-group-count">{tabs.length}</span>}
          </span>
        </header>
      )}
      <div className="cy-browser-tabstrip">
        <div className="cy-browser-tabs-scroll" role="tablist" ref={tabStrip}
          onKeyDown={stepBrowserStrip} onWheel={scrollBrowserStrip}>
          {tabs.length === 0 ? (
            <button
              type="button"
              role="tab"
              aria-selected="true"
              className="cy-browser-tab is-active"
              onClick={() => void runAction({ action: "open_tab", url: "about:blank" })}
            >
              <span className="cy-browser-tab-icon">
                <IconGlobe size={13} />
              </span>
              <span className="cy-browser-tab-title">{t("browser.newTab")}</span>
            </button>
          ) : (
            tabs.map((tab) => {
              const title = tabDisplayTitle(tab, t("browser.newTab"));
              return (
                <div
                  key={tab.id}
                  role="tab"
                  tabIndex={tab.id === tabId ? 0 : -1}
                  aria-selected={tab.id === tabId}
                  title={tab.url || title}
                  className={cn("cy-browser-tab", tab.id === tabId && "is-active")}
                  onClick={() => void runAction({ action: "switch_tab", tab_id: tab.id })}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void runAction({ action: "switch_tab", tab_id: tab.id });
                    }
                  }}
                >
                  <span className="cy-browser-tab-icon" aria-hidden="true">
                    {tab.loading ? (
                      <span className="cy-browser-tab-spinner" />
                    ) : tab.favicon?.startsWith("data:image/") ? (
                      <img
                        src={tab.favicon}
                        alt=""
                        className="cy-browser-tab-favicon"
                        onError={(ev) => {
                          (ev.currentTarget as HTMLImageElement).style.display = "none";
                        }}
                      />
                    ) : (
                      <IconGlobe size={13} />
                    )}
                  </span>
                  <span className="cy-browser-tab-title">{title}</span>
                  <button
                    type="button"
                    className="cy-browser-tab-close"
                    tabIndex={tab.id === tabId ? 0 : -1}
                    aria-label={t("browser.closeTab")}
                    title={t("browser.closeTab")}
                    onClick={(e) => {
                      e.stopPropagation();
                      const current = e.currentTarget.closest<HTMLElement>('[role="tab"]');
                      const next = current?.nextElementSibling?.matches('[role="tab"]')
                        ? current.nextElementSibling : current?.previousElementSibling ?? current?.nextElementSibling;
                      if (e.detail === 0 && next instanceof HTMLElement) next.focus();
                      void runAction({ action: "close_tab", tab_id: tab.id });
                    }}
                  >
                    <IconX size={11} />
                  </button>
                </div>
              );
            })
          )}

          <button
            type="button"
            className="cy-browser-newtab-btn"
            aria-label={t("browser.newTab")}
            title={t("browser.newTab")}
            onClick={() => void runAction({ action: "open_tab", url: "about:blank" })}
          >
            <IconPlus size={14} />
          </button>
        </div>

        <div
          className={cn("cy-browser-ai-pill", status?.ai_busy && "is-busy")}
          title={t("browser.aiReadyHint")}
        >
          <span className="cy-browser-ai-dot" aria-hidden="true" />
          <span>
            {status?.ai_busy
              ? status.ai_action
                ? t("browser.aiAction", { action: status.ai_action })
                : t("nav.browserAiBusy")
              : t("browser.aiReady")}
          </span>
        </div>
      </div>

      {/* Unified Address & Control Toolbar */}
      <div className="cy-browser-toolbar">
        <div className="cy-browser-nav-group">
          <button
            type="button"
            className="cy-browser-icon-btn"
            disabled={!activeTab?.can_go_back}
            title={t("browser.back")}
            aria-label={t("browser.back")}
            onClick={() => void runAction({ action: "back" })}
          >
            <IconArrowLeft size={15} />
          </button>
          <button
            type="button"
            className="cy-browser-icon-btn"
            disabled={!activeTab?.can_go_forward}
            title={t("browser.forward")}
            aria-label={t("browser.forward")}
            onClick={() => void runAction({ action: "forward" })}
          >
            <IconChevronRight size={15} />
          </button>
          <button
            type="button"
            className="cy-browser-icon-btn"
            disabled={!activeTab || (showStartPage && !activeTab.can_retry_stopped)}
            title={activeTab?.loading ? t("browser.stop") : t("browser.reload")}
            aria-label={activeTab?.loading ? t("browser.stop") : t("browser.reload")}
            onClick={() =>
              void runAction(activeTab?.loading
                ? { action: "stop", navigation_id: activeTab.navigation_id }
                : { action: "reload", retry_stopped: activeTab?.can_retry_stopped, navigation_id: activeTab?.navigation_id })
            }
          >
            {activeTab?.loading ? <IconX size={14} /> : <IconRefresh size={14} />}
          </button>
        </div>

        <form
          className="cy-browser-omnibox"
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(urlDraft);
            omniboxRef.current?.blur();
          }}
        >
          <span
            className={cn(
              "cy-browser-omnibox-icon",
              activeTab?.is_secure && "is-secure"
            )}
            aria-hidden="true"
          >
            {activeTab?.is_secure ? <IconShield size={13} /> : <IconSearch size={13} />}
          </span>
          <input
            ref={omniboxRef}
            type="text"
            className="cy-browser-omnibox-input"
            aria-keyshortcuts="Control+L"
            title={t("browser.urlPlaceholder") + " (Ctrl+L)"}
            spellCheck={false}
            value={urlDraft}
            placeholder={t("browser.urlPlaceholder")}
            aria-label={t("browser.urlPlaceholder")}
            onFocus={(e) => {
              setOmniboxFocused(true);
              e.currentTarget.select();
            }}
            onBlur={() => setOmniboxFocused(false)}
            onKeyDown={e => {
              if (e.key !== "Escape" || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              e.stopPropagation();
              setUrlDraft(tabUrl && tabUrl !== "about:blank" ? tabUrl : "");
              e.currentTarget.blur();
            }}
            onChange={(e) => setUrlDraft(e.target.value)}
          />
        </form>

        <div className="cy-browser-res-wrap" ref={resMenuRef}>
          <button
            type="button"
            className={cn("cy-browser-res-btn", resMenuOpen && "is-open")}
            title={`${t("browser.viewportResolution")} (${logicalWidth}×${logicalHeight} · ${displayScalePct}%)\n${t("browser.viewportResolutionHint")}`}
            aria-label={t("browser.viewportResolution")}
            aria-haspopup="menu"
            aria-expanded={resMenuOpen}
            onClick={() => setResMenuOpen((v) => !v)}
          >
            <IconMonitor size={12} />
            <span className="cy-tabular">
              {logicalWidth}×{logicalHeight}
            </span>
            <IconChevronDown size={11} className="cy-browser-res-caret" />
          </button>

          {resMenuOpen ? (
            <div className="cy-browser-res-menu" role="menu" aria-label={t("browser.viewportResolution")}>
              <div className="cy-browser-res-menu-head">
                <span className="cy-browser-res-menu-title">{t("browser.viewportResolution")}</span>
                <span className="cy-browser-res-menu-sub">{t("browser.viewportLockNote")}</span>
              </div>
              {BROWSER_VIEWPORT_PRESETS.map((preset) => {
                const isSelected =
                  preset.width === logicalWidth && preset.height === logicalHeight;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    className={cn("cy-browser-res-item", isSelected && "is-selected")}
                    onClick={() => handleSelectViewportPreset(preset.width, preset.height)}
                  >
                    <span className="cy-browser-res-item-main">
                      <span className="cy-browser-res-item-dim cy-tabular">
                        {preset.width} × {preset.height}
                      </span>
                      <span className="cy-browser-res-item-desc">
                        {presetLabel(preset.id)} · {preset.ratioLabel}
                      </span>
                    </span>
                    {isSelected ? <IconCheck size={13} className="cy-browser-res-check" /> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        {zoomPct !== 100 && !showStartPage ? (
          <button
            type="button"
            className="cy-browser-zoom-chip"
            title={t("browser.resetZoom")}
            onClick={() => void runAction({ action: "set_zoom", zoom_factor: 1 })}
          >
            {zoomPct}%
          </button>
        ) : null}

        <div className="cy-browser-nav-group">
          <button
            type="button"
            className="cy-browser-icon-btn"
            title={mode === "page" ? t("browser.dockSideBySide") : t("browser.expandFull")}
            aria-label={mode === "page" ? t("browser.dockSideBySide") : t("browser.expandFull")}
            onClick={() => {
              skipHideOnDeactivateRef.current = true;
              onSwitchMode();
            }}
          >
            {mode === "page" ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
          </button>

          <button
            type="button"
            className="cy-browser-icon-btn"
            disabled={!activeTab || showStartPage}
            title={t("browser.devtools")}
            aria-label={t("browser.devtools")}
            onClick={() => void runAction({ action: "devtools" })}
          >
            <IconTerminal size={14} />
          </button>

          <button
            type="button"
            className="cy-browser-icon-btn"
            disabled={!canOpenExternal}
            title={t("browser.openExternal")}
            aria-label={t("browser.openExternal")}
            onClick={() => void runAction({ action: "external" })}
          >
            <IconExternalLink size={14} />
          </button>

          {mode === "dock" && onCloseDock ? (
            <button
              type="button"
              className="cy-browser-icon-btn"
              title={t("browser.collapseDock")}
              aria-label={t("browser.collapseDock")}
              onClick={(e) => {
                e.stopPropagation();
                if (hasDesktopBridge()) {
                  void desktopBridge.setBuiltinBrowserViewport({ visible: false }).catch(() => {});
                }
                onCloseDock();
              }}
            >
              <IconPanelRightClose size={15} />
            </button>
          ) : null}
        </div>

        {activeTab?.loading ? (
          <div className="cy-browser-progress-track" aria-hidden="true">
            <div className="cy-browser-progress-bar" />
          </div>
        ) : null}
      </div>

      {activeTab && !tabLoading && loadNotice && dismissedNotice !== noticeKey && (
        <div className="cy-browser-failure" role="status">
          <span>
            {loadNotice === "timeout" ? t("browser.loadTimeout")
              : loadNotice === "failed" ? t("browser.loadFailure") : t("browser.loadStopped")}
            {activeTab.retry_host && <bdi>{activeTab.retry_host}</bdi>}
          </span>
          {activeTab.can_retry_stopped && (
            <button type="button" className="cy-btn cy-btn-sm" onClick={() => void runAction({
              action: "reload", retry_stopped: true, navigation_id: activeTab.navigation_id,
            })}>{t("common.retry")}</button>
          )}
          <button type="button" className="cy-browser-icon-btn" onClick={() => setDismissedNotice(noticeKey)}
            aria-label={t("common.close")} title={t("common.close")}><IconX size={14} /></button>
        </div>
      )}

      {actionError && !loadNotice && (
        <div className="cy-browser-failure" role="alert">
          <span>{t(actionError === "external" ? "browser.externalFailed" : "browser.actionFailed")}</span>
          <button type="button" className="cy-browser-icon-btn" onClick={() => setActionError(null)}
            aria-label={t("common.close")} title={t("common.close")}><IconX size={14} /></button>
        </div>
      )}

      {/* Embedded Native Chromium Viewport Stage */}
      <div className={cn("cy-browser-stage", !showStartPage && "is-framed")}>
        <div ref={viewportRef} className="cy-browser-viewport-host">
          {groupId === undefined ? <div className="cy-browser-occluded">{t("app.loading")}</div> : showStartPage ? (
            <div className="cy-browser-start">
              <div className="cy-browser-start-inner">
                <div className="cy-browser-start-brand">
                  <div className="cy-browser-start-emblem">
                    <SubwakeMarkSmall size={24} />
                  </div>
                  <h2 className="cy-browser-start-title">
                    {coordinatorName?.trim()
                      ? t("browser.titleNamed", { name: coordinatorName.trim() })
                      : t("browser.startTitle")}
                  </h2>
                </div>

                <form
                  className="cy-browser-start-search"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!startSearchDraft.trim()) return;
                    navigateTo(startSearchDraft);
                    setStartSearchDraft("");
                  }}
                >
                  <IconSearch size={16} className="cy-browser-start-search-icon" />
                  <input
                    type="text"
                    spellCheck={false}
                    value={startSearchDraft}
                    onChange={(e) => setStartSearchDraft(e.target.value)}
                    placeholder={t("browser.startPlaceholder")}
                    aria-label={t("browser.startPlaceholder")}
                  />
                  <button
                    type="submit"
                    className="cy-browser-start-go"
                    aria-label={t("browser.go")}
                    title={t("browser.go")}
                  >
                    <IconArrowRight size={15} />
                  </button>
                </form>
              </div>
            </div>
          ) : roomPlacement === "wall" ? (
            preview && preview.id === tabId && preview.url === tabUrl
              ? <img className="cy-room-browser-frame" src={preview.image} alt={activeTab?.title || ""} />
              : <div className="cy-browser-occluded"><IconGlobe size={22} /><span>{activeTab?.title || tabUrl}</span></div>
          ) : effectiveOccluded ? (
            <div className="cy-browser-occluded">
              <IconGlobe size={22} />
              <span>{t("browser.pausedForModal")}</span>
            </div>
          ) : fittedViewport ? (
            <>
              <div
                className="cy-browser-viewport-frame"
                style={{
                  left: `${fittedViewport.offsetX}px`,
                  top: `${fittedViewport.offsetY}px`,
                  width: `${fittedViewport.width}px`,
                  height: `${fittedViewport.height}px`,
                }}
                aria-hidden="true"
              />
              {mode === "dock" &&
              stageSize.height - (fittedViewport.offsetY + fittedViewport.height) >= 40 ? (
                <div
                  className="cy-browser-viewport-caption"
                  style={{
                    top: `${fittedViewport.offsetY + fittedViewport.height + 12}px`,
                  }}
                >
                  <span className="cy-tabular">
                    {t("browser.viewportScaleMeta", {
                      width: logicalWidth,
                      height: logicalHeight,
                      scale: displayScalePct,
                    })}
                  </span>
                  <span className="cy-browser-viewport-caption-sep" aria-hidden="true">·</span>
                  <span>{t("browser.viewportLockNote")}</span>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
});

function stepBrowserStrip(event: React.KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
    !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(':scope > :is([role="tab"],button[aria-pressed])'));
  const index = items.findIndex(item => item.contains(event.target as Node));
  if (index === -1) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
    (index + (event.key === "ArrowLeft" ? -1 : 1) + items.length) % items.length;
  if (next === index) return;
  items[next].focus({ preventScroll: true });
  items[next].click();
}

function scrollBrowserStrip(event: React.WheelEvent<HTMLElement>) {
  const strip = event.currentTarget;
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.deltaX || strip.scrollWidth <= strip.clientWidth) return;
  strip.scrollLeft += event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 32 : 1);
}
