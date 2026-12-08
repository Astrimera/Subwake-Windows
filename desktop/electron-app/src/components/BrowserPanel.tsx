import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import type { BuiltinBrowserStatus, BuiltinBrowserTabSummary } from "../types/protocol";
import {
  SubwakeMarkSmall,
  IconArrowLeft,
  IconArrowRight,
  IconChevronRight,
  IconExternalLink,
  IconGlobe,
  IconMaximize,
  IconMinimize,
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
  /** Coordinator display name (e.g. "Kevin") for personalized start page title. */
  coordinatorName?: string | null;
  /** Dock width in pixels (only used when mode === "dock"). */
  dockWidth?: number;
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
  coordinatorName = null,
  dockWidth = 560,
  onChangeDockWidth,
  status,
  onStatusChange,
  onSwitchMode,
  onCloseDock,
}: BrowserPanelProps) {
  const { t } = useI18n();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const omniboxRef = useRef<HTMLInputElement | null>(null);
  const unmountedRef = useRef(false);
  const [urlDraft, setUrlDraft] = useState("");
  const [omniboxFocused, setOmniboxFocused] = useState(false);
  const [startSearchDraft, setStartSearchDraft] = useState("");
  const [draggingDock, setDraggingDock] = useState(false);

  const tabs = status?.tabs ?? [];
  const activeTab = useMemo(
    () => tabs.find((item) => item.active) ?? tabs[0] ?? null,
    [tabs]
  );

  const tabId = activeTab?.id;
  const tabUrl = activeTab?.url;
  const tabLoading = !!activeTab?.loading;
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

  const showStartPage = isBlankTab(activeTab);
  const shouldShowNativeView = active && !occluded && !showStartPage;

  // Sync omnibox text from active tab URL when user is not typing
  useEffect(() => {
    if (omniboxFocused) return;
    const rawUrl = activeTab?.url || "";
    setUrlDraft(rawUrl === "about:blank" ? "" : rawUrl);
  }, [activeTab?.id, activeTab?.url, omniboxFocused]);

  const runAction = useCallback(
    async (payload: Record<string, unknown>) => {
      if (!hasDesktopBridge()) return;
      try {
        await desktopBridge.runBuiltinBrowserAction(payload);
        const fresh = await desktopBridge.getBuiltinBrowserStatus();
        if (fresh && onStatusChange) onStatusChange(fresh);
      } catch {
        // non-fatal UI command error
      }
    },
    [onStatusChange]
  );

  const syncViewport = useCallback(() => {
    if (!active || !hasDesktopBridge() || unmountedRef.current) return;
    if (!shouldShowNativeView || !viewportRef.current) {
      void desktopBridge.setBuiltinBrowserViewport({ visible: false }).catch(() => {});
      return;
    }
    const rect = viewportRef.current.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 80) {
      void desktopBridge.setBuiltinBrowserViewport({ visible: false }).catch(() => {});
      return;
    }
    void desktopBridge
      .setBuiltinBrowserViewport({
        visible: true,
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
      .catch(() => {});
  }, [active, shouldShowNativeView]);

  // Keep native Chromium WebContentsView pixel-locked to viewportRef
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    let rafId = 0;
    const schedule = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncViewport();
      });
    };
    schedule();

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
  }, [syncViewport, dockWidth, mode, activeTab?.id]);

  // Ensure native view hides when this panel unmounts while active
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (active && hasDesktopBridge()) {
        void desktopBridge.setBuiltinBrowserViewport({ visible: false }).catch(() => {});
      }
    };
  }, [active]);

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

  const handleDockResizeStart = useCallback(
    (e: React.PointerEvent) => {
      if (mode !== "dock" || !onChangeDockWidth) return;
      e.preventDefault();
      setDraggingDock(true);
      const startX = e.clientX;
      const startW = dockWidth;
      const onMove = (ev: PointerEvent) => {
        const maxW = Math.max(460, Math.floor(window.innerWidth * 0.68));
        const next = Math.max(360, Math.min(maxW, Math.round(startW + (startX - ev.clientX))));
        onChangeDockWidth(next);
      };
      const onUp = () => {
        setDraggingDock(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [mode, dockWidth, onChangeDockWidth]
  );

  const zoomPct = Math.round((activeTab?.zoom_factor ?? 1) * 100);
  const canOpenExternal = Boolean(activeTab?.url && /^https?:\/\//i.test(activeTab.url));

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
          aria-label="Resize browser panel"
        />
      ) : null}

      {/* Top Tab Strip */}
      <div className="cy-browser-tabstrip">
        <div className="cy-browser-tabs-scroll" role="tablist">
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
                  tabIndex={0}
                  aria-selected={tab.active}
                  title={tab.url || title}
                  className={cn("cy-browser-tab", tab.active && "is-active")}
                  onClick={() => void runAction({ action: "switch_tab", tab_id: tab.id })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void runAction({ action: "switch_tab", tab_id: tab.id });
                    }
                  }}
                >
                  <span className="cy-browser-tab-icon" aria-hidden="true">
                    {tab.loading ? (
                      <span className="cy-browser-tab-spinner" />
                    ) : tab.favicon ? (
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
                    aria-label={t("browser.closeTab")}
                    title={t("browser.closeTab")}
                    onClick={(e) => {
                      e.stopPropagation();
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
            disabled={!activeTab || showStartPage}
            title={activeTab?.loading ? t("browser.stop") : t("browser.reload")}
            aria-label={activeTab?.loading ? t("browser.stop") : t("browser.reload")}
            onClick={() =>
              void runAction({ action: "reload", stop_if_loading: true })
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
            spellCheck={false}
            value={urlDraft}
            placeholder={t("browser.urlPlaceholder")}
            aria-label={t("browser.urlPlaceholder")}
            onFocus={(e) => {
              setOmniboxFocused(true);
              e.currentTarget.select();
            }}
            onBlur={() => setOmniboxFocused(false)}
            onChange={(e) => setUrlDraft(e.target.value)}
          />
        </form>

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
            onClick={onSwitchMode}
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
            onClick={() => {
              if (activeTab?.url) {
                void desktopBridge.openExternal(activeTab.url).catch(() => {});
              }
            }}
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
                unmountedRef.current = true;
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

      {/* Embedded Native Chromium Viewport Stage */}
      <div className="cy-browser-stage">
        <div ref={viewportRef} className="cy-browser-viewport-host">
          {showStartPage ? (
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
          ) : occluded ? (
            <div className="cy-browser-occluded">
              <IconGlobe size={22} />
              <span>{t("browser.pausedForModal")}</span>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
});
