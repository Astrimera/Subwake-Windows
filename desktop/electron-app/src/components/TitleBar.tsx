import { languageOptions } from "../i18n";
import { useRoomDisclosure } from "../lib/useRoomDisclosure";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  ModelConnections,
  ResolvedTheme,
  StatusTone,
  ThemePreference,
  WindowStateInfo,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import {
  getActivePrismToneConfig,
  isDefaultPrismToneConfig,
  matchingPrismPresetId,
  PRISM_COLOR_PRESETS,
  type PrismEffectStyle,
  type PrismSettings,
  type PrismTone,
  type PrismToneConfig,
} from "../lib/prismSettings";
import { ChatAppearanceControls, type ChatAppearance } from "./ChatAppearanceControls";
import {
  SubwakeMarkSmall,
  IconActivity,
  IconBox3d,
  IconCheck,
  IconChevronRight,
  IconCpu,
  IconGlobe,
  IconLanguages,
  IconMoon,
  IconSearch,
  IconSidebarLeft,
  IconSliders,
  IconSparkles,
  IconSun,
  IconWinMax,
  IconWinMin,
  IconWinRestore,
  IconX,
} from "./Icons";
import { SnowControls, type SnowControlProps } from "./SnowControls";
import "../styles/christmas-controls.css";

export interface TitleBarProps extends SnowControlProps {
  workspaceHost?: HTMLDivElement | null;
  chatOptionsHost?: HTMLDivElement | null;
  onDismissWorkspace?: () => void;
  desktopPrompt?: React.ReactNode;
  sidebarOpen: boolean;
  onToggleSidebar?: () => void;
  onOpenCommandPalette: () => void;
  onOpenMonitor: () => void;
  onToggleBrowserDock?: () => void;
  browserDockActive?: boolean;
  onOpenModels: () => void;
  onPopoverOpenChange?: (open: boolean) => void;
  connections: ModelConnections | null;
  themePref: ThemePreference;
  resolvedTheme: ResolvedTheme;
  onChangeTheme: (pref: ThemePreference) => void;
  chatAppearance: ChatAppearance;
  ui3dMode?: boolean;
  onToggleUi3dMode?: (next?: boolean) => void;
  christmasMode: boolean;
  onToggleChristmasMode: (enabled: boolean) => void;
  prismSettings?: PrismSettings;
  onUpdatePrismSettings?: (patch: {
    tone?: PrismTone;
    effectStyle?: PrismEffectStyle;
    toneConfig?: Partial<PrismToneConfig>;
  }) => void;
  onResetPrismSettings?: () => void;
  onOpenAppearanceSettings?: () => void;
  windowState: WindowStateInfo;
  onWindowAction: (action: "minimize" | "maximize" | "close") => void;
  backendStatus: string;
  syncRetry?: { retry: () => Promise<void>; retrying: boolean };
}

type PopoverKind = "tools" | "lang" | "theme" | null;

function SnowflakeIcon() {
  return (
    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {[0, 60, 120].map((angle) => (
        <path key={angle} transform={`rotate(${angle} 12 12)`}
          d="M12 1.5v21M9 4l3 2.5L15 4M9 20l3-2.5 3 2.5" />
      ))}
    </svg>
  );
}

function resolveBackendDot(
  status: string,
  t: (key: string) => string
): { tone: StatusTone; label: string } {
  const normalized = (status || "").toLowerCase();
  if (normalized === "running" || normalized === "connected") {
    return { tone: "done", label: t("status.running") };
  }
  if (normalized === "ready") {
    return { tone: "done", label: t("status.ready") };
  }
  if (normalized === "starting") {
    return { tone: "active", label: t("app.backendStarting") };
  }
  if (normalized === "recovering") {
    return { tone: "warn", label: t("app.syncUnavailable") };
  }
  if (normalized === "recovery_failed") {
    return { tone: "error", label: t("status.recovery_failed") };
  }
  if (
    normalized === "offline" ||
    normalized === "disconnected" ||
    normalized === "error" ||
    normalized === "failed"
  ) {
    return { tone: "error", label: t("app.backendOffline") };
  }
  return { tone: "idle", label: t("status.unknown") };
}

function ControlHost({ host, children }: { host?: HTMLDivElement | null; children: React.ReactNode }) {
  return host ? createPortal(children, host) : <>{children}</>;
}

export function TitleBar({
  workspaceHost,
  chatOptionsHost,
  onDismissWorkspace,
  sidebarOpen,
  desktopPrompt,
  onToggleSidebar,
  onOpenCommandPalette,
  onOpenMonitor,
  onToggleBrowserDock,
  browserDockActive = false,
  onOpenModels,
  onPopoverOpenChange,
  connections,
  themePref,
  resolvedTheme,
  onChangeTheme,
  chatAppearance,
  ui3dMode = false,
  onToggleUi3dMode,
  christmasMode,
  onToggleChristmasMode,
  snowPlayEnabled,
  onToggleSnowPlay,
  snowDensity,
  onChangeSnowDensity,
  onClearSnow,
  prismSettings,
  onUpdatePrismSettings,
  onResetPrismSettings,
  onOpenAppearanceSettings,
  windowState,
  onWindowAction,
  backendStatus,
  syncRetry,
}: TitleBarProps) {
  const { preference: localePref, setPreference: setLocalePref, t } = useI18n();
  const [openPopover, setOpenPopover] = useState<PopoverKind>(null);
  const { shown: paintedPopover, closingProps } = useRoomDisclosure(openPopover);
  const popoverHostRef = useRef<HTMLDivElement>(null);
  const toolsButtonRef = useRef<HTMLButtonElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);

  // Electron can hit-test the window before the next ResizeObserver delivery.
  // Restore each arrangement's measured width synchronously on portal changes.
  const placement = chatOptionsHost ? "split" : workspaceHost ? "inspector" : "window";
  const toolWidths = useRef(new Map<string, number>());
  React.useLayoutEffect(() => {
    const controls = controlsRef.current;
    const root = controls?.closest<HTMLElement>(".cy-app-root");
    if (!controls || !root) return;
    const widths = toolWidths.current;
    const reserve = (width: number) => {
      if (!width) return;
      widths.set(placement, width);
      const value = Math.round(width) + 18 + "px";
      if (root.style.getPropertyValue("--window-tools-w") !== value) {
        root.style.setProperty("--window-tools-w", value);
      }
    };
    reserve(widths.get(placement) ?? controls.offsetWidth);
    const observer = new ResizeObserver(([entry]) => reserve(entry.borderBoxSize[0].inlineSize));
    observer.observe(controls, { box: "border-box" });
    // A discovery action can be inserted asynchronously, even in the background.
    const discovery = new MutationObserver(() => reserve(controls.offsetWidth));
    const tools = controls.querySelector(".cy-tb-actions");
    if (tools) discovery.observe(tools, { childList: true });
    return () => {
      discovery.disconnect();
      observer.disconnect();
    };
  }, [placement]);
  React.useLayoutEffect(() => {
    const root = controlsRef.current?.closest<HTMLElement>(".cy-app-root");
    const forgetWidths = () => toolWidths.current.clear();
    window.addEventListener("resize", forgetWidths);
    return () => {
      window.removeEventListener("resize", forgetWidths);
      root?.style.removeProperty("--window-tools-w");
    };
  }, []);
  const colorInputActivatedAtRef = useRef<number>(0);

  useEffect(() => {
    setOpenPopover(null);
  }, [workspaceHost, chatOptionsHost]);

  // Portal events bubble through the caption, outside the inspector's React
  // tree. Return focus to the inspector toggle when search is dismissed.
  useEffect(() => {
    if (!workspaceHost || !onDismissWorkspace || openPopover) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
          !workspaceHost.contains(event.target as Node)) return;
      event.preventDefault();
      onDismissWorkspace();
      workspaceHost.closest(".cy-inspector")?.parentElement
        ?.querySelector<HTMLButtonElement>("[data-inspector-toggle]")?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [workspaceHost, onDismissWorkspace, openPopover]);

  useEffect(() => {
    onPopoverOpenChange?.(openPopover !== null);
  }, [openPopover, onPopoverOpenChange]);

  useEffect(() => {
    if (!openPopover) return;
    const opener = toolsButtonRef;
    const choices = () => Array.from(
      popoverHostRef.current?.querySelectorAll<HTMLButtonElement>(
        '.cy-tb-popover :is([role="menuitemradio"], [role="menuitem"], [role="menuitemcheckbox"]):enabled'
      ) ?? []
    );
    const focusInitial = requestAnimationFrame(() => {
      const items = choices();
      const target = items.find(item => item.getAttribute("aria-checked") === "true") || items[0];
      if (target && document.hasFocus()) target.focus({ preventScroll: true });
    });
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (popoverHostRef.current?.contains(target)) {
        if (target?.closest?.('input[type="color"], label:has(input[type="color"])')) {
          colorInputActivatedAtRef.current = Date.now();
        }
        return;
      }
      if (popoverHostRef.current && !popoverHostRef.current.contains(target)) {
        setOpenPopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setOpenPopover(null);
        opener.current?.focus({ preventScroll: true });
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      const buttons = choices();
      const position = buttons.findIndex(item => item === e.target);
      if (!buttons.length || (position < 0 && e.target !== opener.current)) return;
      e.preventDefault();
      const count = buttons.length;
      const next = e.key === "Home" ? 0 : e.key === "End" ? count - 1
        : e.key === "ArrowUp" ? (position <= 0 ? count - 1 : position - 1) : (position + 1) % count;
      buttons[next].focus();
    };
    const onBlur = () => {
      const active = document.activeElement;
      if (
        (active instanceof HTMLInputElement &&
          active.type === "color" &&
          popoverHostRef.current?.contains(active)) ||
        Date.now() - colorInputActivatedAtRef.current < 800
      ) {
        return;
      }
      setOpenPopover(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      cancelAnimationFrame(focusInitial);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [openPopover]);

  const backendDot = useMemo(
    () => resolveBackendDot(backendStatus, t),
    [backendStatus, t]
  );

  const modelStatus = useMemo(() => {
    if (!connections) {
      return {
        state: "loading" as const,
        label: t("sidebar.modelsAndConnections"),
      };
    }
    const prefCount = connections.preferenceModels?.length ?? 0;
    const customCount = connections.models?.length ?? 0;
    const subCount = (connections.chatgpt ? 1 : 0) + (connections.openai ? 1 : 0);
    const count = prefCount > 0 ? prefCount : customCount + subCount;
    const health = connections.probeCounts;
    if (count > 0) {
      return {
        state: health && health.verified === count ? "connected" as const : "configured" as const,
        label: health ? t("titlebar.modelsVerified", { verified: health.verified, count })
          : t("titlebar.modelsConfigured", { count }),
        detail: health ? t("titlebar.modelsProbeDetails", health) : undefined,
      };
    }
    return {
      state: "unconfigured" as const,
      label: t("titlebar.modelsStatusUnconfigured"),
    };
  }, [connections, t]);

  const commandPaletteFullLabel = t("titlebar.commandPalette");

  const localeOptions = languageOptions(t("app.langSystem"));

  const themeOptions: Array<{
    value: ThemePreference;
    label: string;
    icon: React.ReactNode;
  }> = [
    { value: "dark", label: t("app.themeDark"), icon: <IconMoon size={13} /> },
    { value: "light", label: t("app.themeLight"), icon: <IconSun size={13} /> },
    {
      value: "prism",
      label: t("app.themePrism"),
      icon: (
        <IconSparkles
          size={13}
          className={
            prismSettings?.tone === "light"
              ? "cy-prism-light-accent-icon"
              : "cy-prism-accent-icon"
          }
        />
      ),
    },
    { value: "system", label: t("app.themeSystem"), icon: <IconSliders size={13} /> },
  ];

  return (
    <header className="cy-titlebar" role="banner">
      {/* The open sidebar owns its collapse control. Keep an accessible way back when folded. */}
      <div className="cy-tb-left">
        {!sidebarOpen && onToggleSidebar && <button
          type="button"
          className="cy-tb-icon-btn cy-reopen-sidebar"
          onClick={onToggleSidebar}
          title={t("titlebar.toggleSidebar")}
          aria-label={t("titlebar.toggleSidebar")}
          aria-pressed={sidebarOpen}
        >
          <IconSidebarLeft size={15} />
        </button>}

        <div className={cn("cy-tb-brand", syncRetry && "has-retry")}>
          <SubwakeMarkSmall size={17} className="cy-tb-brand-mark" />
          {christmasMode && (
            <svg aria-hidden="true" className="cy-tb-winter-hat" viewBox="0 0 25 17">
              <path fill="#d63649" d="M1 12C3 3 12 0 17 2q4 1 5 7l-6-3 1 7Z" />
              <path fill="#ff6470" d="M3 10Q7 1 15 3Q9 4 7 11Z" />
              <g fill="#f3fbff" stroke="#90b5d6" strokeWidth=".55">
                <rect x=".5" y="10.5" width="18" height="5" rx="2.5" />
                <circle cx="21" cy="9" r="3" />
              </g>
            </svg>
          )}
          {syncRetry ? (
            <button type="button" className="cy-tb-sync-retry" disabled={syncRetry.retrying}
              title={t("app.syncRetryHint")} onClick={() => void syncRetry.retry()}>
              {syncRetry.retrying ? t("app.syncRetrying") : t("app.syncRetry")}
            </button>
          ) : <span className="cy-tb-wordmark">{t("app.name")}</span>}
          <span
            className="cy-tb-backend-dot"
            data-tone={backendDot.tone}
            title={backendDot.label}
            aria-label={backendDot.label}
            role="status"
          />
        </div>
      </div>

      <div className="cy-tb-right" ref={controlsRef}>
        <ControlHost host={workspaceHost}>
          <button
            type="button"
            className="cy-tb-cmd-pill"
            onClick={() => { onDismissWorkspace?.(); onOpenCommandPalette(); }}
            title={commandPaletteFullLabel}
            aria-label={commandPaletteFullLabel}
            aria-keyshortcuts="Control+K"
          >
            <IconSearch size={16} className="cy-tb-cmd-icon" />
            <span className="cy-tb-cmd-label">{t("app.searchPlaceholder")}</span>
            <kbd className="cy-kbd cy-tb-cmd-kbd">{t("app.shortcutHint")}</kbd>
          </button>
        </ControlHost>
        <ControlHost host={chatOptionsHost}>
        <div className="cy-tb-actions">
        {!workspaceHost && desktopPrompt}
        {!workspaceHost && onToggleBrowserDock ? (
          <button
            type="button"
            className={cn("cy-tb-icon-btn", browserDockActive && "is-active")}
            onClick={onToggleBrowserDock}
            title={t("titlebar.toggleBrowserDock")}
            aria-label={t("titlebar.toggleBrowserDock")}
            aria-pressed={browserDockActive}
          >
            <IconGlobe size={16} />
          </button>
        ) : null}
        <div className="cy-tb-popover-host" ref={popoverHostRef}>
          <div className="cy-tb-popover-wrap">

            <button type="button" ref={toolsButtonRef}
              className={cn("cy-tb-icon-btn cy-tb-tools-trigger", chatOptionsHost && "cy-chat-hdr-btn", openPopover && "is-active")}
              aria-expanded={Boolean(openPopover)} aria-haspopup="menu" aria-label={t("v1.quickOptions")}
              title={t("v1.quickOptions")} onClick={() => {
                if (!openPopover) onDismissWorkspace?.();
                setOpenPopover(prev => prev ? null : "tools");
              }}>
              <IconSliders size={16} />
            </button>
            {paintedPopover === "tools" && (
              <div {...closingProps} className="cy-tb-popover cy-tb-tools-menu" role="menu" aria-label={t("v1.quickOptions")}>
                <button type="button" role="menuitem" className="cy-tb-popover-item"
                  title={modelStatus.detail || t("sidebar.modelsAndConnections")}
                  onClick={() => { setOpenPopover(null); onOpenModels(); }}>
                  <IconCpu size={15} />
                  <span className="cy-tb-popover-label">{t("sidebar.modelsAndConnections")}</span>
                  {modelStatus.state !== "loading" && <small>{modelStatus.label}</small>}
                </button>
                <button type="button" role="menuitem" className="cy-tb-popover-item"
                  onClick={() => { setOpenPopover(null); onOpenMonitor(); }}>
                  <IconActivity size={15} />
                  <span className="cy-tb-popover-label">{t("titlebar.agentsMonitor")}</span>
                </button>
                <div className="cy-popover-divider" />
                <button type="button" role="menuitem" className="cy-tb-popover-item" aria-haspopup="menu"
                  onClick={() => setOpenPopover("theme")}>
                  {resolvedTheme === "prism" ? (
                    <IconSparkles size={15} className="cy-prism-accent-icon" />
                  ) : resolvedTheme === "prism-light" ? (
                    <IconSparkles size={15} className="cy-prism-light-accent-icon" />
                  ) : resolvedTheme === "dark" ? (
                    <IconMoon size={15} />
                  ) : (
                    <IconSun size={15} />
                  )}
                  <span className="cy-tb-popover-label">{t("titlebar.themeAndChat")}</span>
                  <small>{themeOptions.find(opt => opt.value === themePref)?.label}</small>
                  <IconChevronRight size={13} />
                </button>
                <button type="button" role="menuitem" className="cy-tb-popover-item" aria-haspopup="menu"
                  onClick={() => setOpenPopover("lang")}>
                  <IconLanguages size={15} />
                  <span className="cy-tb-popover-label">{t("app.language")}</span>
                  <IconChevronRight size={13} />
                </button>
                {onToggleUi3dMode && (
                  <button type="button" role="menuitemcheckbox" className="cy-tb-popover-item"
                    aria-checked={ui3dMode} onClick={() => { setOpenPopover(null); onToggleUi3dMode(!ui3dMode); }}>
                    <IconBox3d size={15} />
                    <span className="cy-tb-popover-label">{t("titlebar.toggle3dMode")}</span>
                    {ui3dMode && <IconCheck size={14} />}
                  </button>
                )}
                {christmasMode && (
                  <button type="button" role="menuitemcheckbox" className="cy-tb-popover-item"
                    aria-checked={snowPlayEnabled} onClick={onToggleSnowPlay}
                    title={snowPlayEnabled ? t("snowPlay.hint") + " " + t("snowPlay.playOff") : t("snowPlay.playOn")}>
                    <SnowflakeIcon />
                    <span className="cy-tb-popover-label">{t("snowPlay.playLabel")}</span>
                    {snowPlayEnabled && <IconCheck size={14} />}
                  </button>
                )}
              </div>
            )}
            {paintedPopover === "lang" && (
              <div
                {...closingProps}
                className="cy-tb-popover"
                role="menu"
                aria-label={t("app.language")}
              >
                <div className="cy-tb-popover-heading">{t("app.language")}</div>
                {localeOptions.map((opt) => {
                  const selected = localePref === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={cn("cy-tb-popover-item", selected && "is-selected")}
                      onClick={() => {
                        setLocalePref(opt.value);
                        setOpenPopover(null);
                        toolsButtonRef.current?.focus({ preventScroll: true });
                      }}
                    >
                      <span className="cy-tb-popover-label" lang={opt.value === "system" ? undefined : opt.value}>{opt.label}</span>
                      {selected && <IconCheck size={13} className="cy-tb-popover-check" />}
                    </button>
                  );
                })}
              </div>
            )}
            {paintedPopover === "theme" && (
              <div
                {...closingProps}
                className={cn(
                  "cy-tb-popover cy-tb-popover-theme",
                  themePref === "prism" && prismSettings && "cy-tb-popover-prism"
                )}
                role="menu"
                aria-label={t("titlebar.themeAndChat")}
              >
                <label className="cy-tb-christmas-toggle" title={t("settings.christmasModeDesc")}>
                  <SnowflakeIcon />
                  <span>{t("settings.christmasModeLabel")}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-label={t("settings.christmasModeLabel")}
                    aria-checked={christmasMode}
                    className="cy-switch cy-switch-sm"
                    onClick={() => onToggleChristmasMode(!christmasMode)}
                  >
                    <span className="cy-switch-thumb" />
                  </button>
                </label>
                {christmasMode && (
                  <SnowControls
                    snowDensity={snowDensity} onChangeSnowDensity={onChangeSnowDensity}
                    snowPlayEnabled={snowPlayEnabled} onToggleSnowPlay={onToggleSnowPlay}
                    onClearSnow={onClearSnow}
                  />
                )}
                <div className="cy-tb-popover-heading">{t("titlebar.switchTheme")}</div>
                {themeOptions.map((opt) => {
                  const selected = themePref === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={cn("cy-tb-popover-item", selected && "is-selected")}
                      onClick={() => {
                        onChangeTheme(opt.value);
                      }}
                    >
                      <span className="cy-tb-popover-item-icon">{opt.icon}</span>
                      <span className="cy-tb-popover-label">{opt.label}</span>
                      {selected && <IconCheck size={13} className="cy-tb-popover-check" />}
                    </button>
                  );
                })}
                <ChatAppearanceControls {...chatAppearance} compact />
                {onToggleUi3dMode && (
                  <div
                    className="cy-tb-appearance-sec"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="cy-tb-3d-row">
                      <span className="cy-tb-3d-row-label">
                        <IconBox3d size={14} />
                        <span>{t("settings.ui3dModeLabel")}</span>
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={ui3dMode}
                        aria-label={t("settings.ui3dModeLabel")}
                        className="cy-switch cy-switch-sm"
                        onClick={() => onToggleUi3dMode(!ui3dMode)}
                      >
                        <span className="cy-switch-thumb" />
                      </button>
                    </div>
                  </div>
                )}
                {themePref === "prism" &&
                  prismSettings &&
                  onUpdatePrismSettings && (() => {
                    const tone = prismSettings.tone;
                    const effectStyle = prismSettings.effectStyle;
                    const cfg = getActivePrismToneConfig(prismSettings);
                    const presets = PRISM_COLOR_PRESETS[tone];
                    const isCustomColorMode = cfg.colorMode === "custom";
                    const activePreset = isCustomColorMode
                      ? null
                      : matchingPrismPresetId(cfg.colors, tone);
                    const isDefault = isDefaultPrismToneConfig(cfg, tone);
                    return (
                      <div
                        className="cy-tb-prism-tune"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="cy-tb-prism-toggles">
                          <div
                            className="cy-tb-prism-seg"
                            role="radiogroup"
                            aria-label={t("settings.prismEffectLabel")}
                          >
                            {(["fluid", "glow"] as const).map((style) => (
                              <button
                                key={style}
                                type="button"
                                role="radio"
                                aria-checked={effectStyle === style}
                                className={cn(
                                  "cy-tb-prism-seg-btn",
                                  effectStyle === style && "is-active"
                                )}
                                onClick={() =>
                                  onUpdatePrismSettings({ effectStyle: style })
                                }
                              >
                                {style === "fluid"
                                  ? t("settings.prismEffectFluid")
                                  : t("settings.prismEffectGlowShort")}
                              </button>
                            ))}
                          </div>
                          <div
                            className="cy-tb-prism-seg"
                            role="radiogroup"
                            aria-label={t("settings.prismToneLabel")}
                          >
                            {(["dark", "light"] as const).map((nextTone) => (
                              <button
                                key={nextTone}
                                type="button"
                                role="radio"
                                aria-checked={tone === nextTone}
                                className={cn(
                                  "cy-tb-prism-seg-btn",
                                  tone === nextTone && "is-active"
                                )}
                                onClick={() =>
                                  onUpdatePrismSettings({ tone: nextTone })
                                }
                              >
                                {nextTone === "dark"
                                  ? t("settings.prismToneDark")
                                  : t("settings.prismToneLight")}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="cy-tb-prism-slider-row">
                          <div className="cy-tb-prism-slider-head">
                            <span>{t("settings.prismFlowSpeed")}</span>
                            <span className="cy-tabular">
                              {cfg.flowSpeed === 0
                                ? t("settings.prismFlowPaused")
                                : `${cfg.flowSpeed}%`}
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={100}
                            step={1}
                            value={cfg.flowSpeed}
                            className="cy-prism-range"
                            style={{ "--range-pct": `${cfg.flowSpeed}%` } as React.CSSProperties}
                            aria-label={t("settings.prismFlowSpeed")}
                            onChange={(e) =>
                              onUpdatePrismSettings({
                                toneConfig: { flowSpeed: Number(e.target.value) },
                              })
                            }
                          />
                        </div>

                        <div className="cy-tb-prism-slider-row">
                          <div className="cy-tb-prism-slider-head">
                            <span>{t("settings.prismMouseStrength")}</span>
                            <span className="cy-tabular">
                              {cfg.mouseStrength === 0
                                ? t("settings.prismMouseOff")
                                : `${cfg.mouseStrength}%`}
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={100}
                            step={1}
                            value={cfg.mouseStrength}
                            className="cy-prism-range"
                            style={{ "--range-pct": `${cfg.mouseStrength}%` } as React.CSSProperties}
                            aria-label={t("settings.prismMouseStrength")}
                            onChange={(e) =>
                              onUpdatePrismSettings({
                                toneConfig: { mouseStrength: Number(e.target.value) },
                              })
                            }
                          />
                        </div>

                        <div
                          className="cy-tb-prism-presets"
                          role="radiogroup"
                          aria-label={
                            effectStyle === "glow"
                              ? t("settings.prismGlowColorsLabel")
                              : t("settings.prismColorsLabel")
                          }
                        >
                          {presets.map((preset) => {
                            const active = !isCustomColorMode && activePreset === preset.id;
                            const bg = `linear-gradient(135deg, ${preset.colors[0]}, ${preset.colors[1]}, ${preset.colors[2]}, ${preset.colors[3]})`;
                            return (
                              <button
                                key={preset.id}
                                type="button"
                                role="radio"
                                className={cn("cy-tb-prism-dot", active && "is-active")}
                                style={{ background: bg }}
                                title={t(preset.labelKey)}
                                aria-label={t(preset.labelKey)}
                                aria-checked={active}
                                onClick={() =>
                                  onUpdatePrismSettings({
                                    toneConfig: {
                                      colorMode: "preset",
                                      colors: [...preset.colors] as [
                                        string,
                                        string,
                                        string,
                                        string,
                                      ],
                                    },
                                  })
                                }
                              />
                            );
                          })}
                          <button
                            type="button"
                            role="radio"
                            className={cn(
                              "cy-tb-prism-dot cy-tb-prism-dot-custom",
                              isCustomColorMode && "is-active"
                            )}
                            style={{
                              background: `conic-gradient(from 0deg, ${cfg.customColors[0]}, ${cfg.customColors[1]}, ${cfg.customColors[2]}, ${cfg.customColors[3]}, ${cfg.customColors[0]})`,
                            }}
                            title={t("settings.prismPresetCustom")}
                            aria-label={t("settings.prismPresetCustom")}
                            aria-checked={isCustomColorMode}
                            onClick={() => {
                              const targetCustom = [...cfg.customColors] as [
                                string,
                                string,
                                string,
                                string,
                              ];
                              onUpdatePrismSettings({
                                toneConfig: {
                                  colorMode: "custom",
                                  colors: targetCustom,
                                  customColors: targetCustom,
                                },
                              });
                            }}
                          />
                        </div>

                        {isCustomColorMode && (
                          <div className="cy-tb-prism-custom-row">
                            {cfg.colors.map((hex, idx) => {
                              const streamLabel = t(
                                effectStyle === "glow"
                                  ? "settings.prismGlowStream"
                                  : "settings.prismColorStream",
                                { index: idx + 1 }
                              );
                              return (
                                <label
                                  key={`${tone}-tb-color-${idx}`}
                                  className="cy-tb-prism-swatch"
                                  style={{ backgroundColor: hex }}
                                  title={`${streamLabel} (${hex.toUpperCase()})`}
                                >
                                  <input
                                    type="color"
                                    value={hex}
                                    className="cy-prism-color-input"
                                    aria-label={streamLabel}
                                    onChange={(e) => {
                                      const nextColors = [...cfg.colors] as [
                                        string,
                                        string,
                                        string,
                                        string,
                                      ];
                                      nextColors[idx] = e.target.value;
                                      onUpdatePrismSettings({
                                        toneConfig: {
                                          colorMode: "custom",
                                          colors: nextColors,
                                          customColors: [...nextColors] as [
                                            string,
                                            string,
                                            string,
                                            string,
                                          ],
                                        },
                                      });
                                    }}
                                  />
                                </label>
                              );
                            })}
                          </div>
                        )}

                        <div className="cy-tb-prism-foot">
                          {onResetPrismSettings && !isDefault ? (
                            <button
                              type="button"
                              className="cy-tb-prism-link"
                              onClick={() => onResetPrismSettings()}
                            >
                              {t("settings.prismReset")}
                            </button>
                          ) : (
                            <span />
                          )}
                          {onOpenAppearanceSettings ? (
                            <button
                              type="button"
                              className="cy-tb-prism-link is-accent"
                              onClick={() => {
                                setOpenPopover(null);
                                onOpenAppearanceSettings();
                              }}
                            >
                              {t("settings.prismCustomizeMore")}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })()}
              </div>
            )}
          </div>
        </div>
        </div>
        </ControlHost>

        {window.subwake?.developmentBuild && (
          <span className="cy-tb-dev-badge">开发版</span>
        )}
        <div className="cy-tb-win-controls">
          <button
            type="button"
            className="cy-tb-win-btn"
            onClick={() => onWindowAction("minimize")}
            title={t("app.windowMinimize")}
            aria-label={t("app.windowMinimize")}
          >
            <IconWinMin size={12} />
          </button>
          <button
            type="button"
            className="cy-tb-win-btn"
            onClick={() => onWindowAction("maximize")}
            title={windowState.maximized ? t("app.windowRestore") : t("app.windowMaximize")}
            aria-label={windowState.maximized ? t("app.windowRestore") : t("app.windowMaximize")}
          >
            {windowState.maximized ? <IconWinRestore size={12} /> : <IconWinMax size={12} />}
          </button>
          <button
            type="button"
            className="cy-tb-win-btn cy-tb-win-close"
            onClick={() => onWindowAction("close")}
            title={t("app.windowClose")}
            aria-label={t("app.windowClose")}
          >
            <IconX size={13} />
          </button>
        </div>
      </div>
    </header>
  );
}
