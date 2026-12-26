import React, { useState } from "react";
import { useI18n } from "../../i18n";
import { cn } from "../../lib/format";
import { desktopBridge } from "../../lib/ipc";
import { handleRadioKeyDown } from "../../lib/radioGroup";
import type { DesktopUpdatePreferences, DesktopUpdateStatus } from "../../types/protocol";
import {
  IconAlert,
  IconArrowUp,
  IconDownload,
  IconInfo,
  IconRefresh,
  IconSparkles,
} from "../Icons";

function formatVersionTag(version: string | null | undefined): string {
  if (!version) return "";
  const trimmed = version.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

export function UpdateSettings({ status }: { status: DesktopUpdateStatus }) {
  const { t, locale } = useI18n();
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [installingClick, setInstallingClick] = useState(false);
  const [checking, setChecking] = useState(false);
  const [actionError, setActionError] = useState<"check" | "install" | null>(null);
  const disabled = saving || status.phase === "installing" || status.phase === "unavailable";

  async function save(patch: Partial<DesktopUpdatePreferences>) {
    if (disabled) return;
    setSaving(true);
    setSaveFailed(false);
    setActionError(null);
    try {
      await desktopBridge.setUpdatePreferences(patch);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  async function checkNow() {
    if (checking || disabled) return;
    setChecking(true);
    setSaveFailed(false);
    setActionError(null);
    try {
      await desktopBridge.checkForUpdate();
    } catch {
      setActionError("check");
    } finally {
      setChecking(false);
    }
  }

  async function handleInstallNow() {
    if (installingClick || status.phase !== "ready") return;
    setInstallingClick(true);
    setActionError(null);
    try {
      await desktopBridge.installUpdate();
    } catch {
      setActionError("install");
    } finally {
      setInstallingClick(false);
    }
  }

  const problems = {
    busy: "updates.busy",
    instance: "updates.instance",
    check: status.enabled ? "updates.checkFailed" : "updates.manualCheckFailed",
    download: status.enabled ? "updates.downloadFailed" : "updates.manualDownloadFailed",
    install: "updates.installFailed",
  } as const;
  const problem = actionError || status.problem;
  const feedbackKey = saveFailed ? "updates.saveFailed" : problem ? problems[problem] : null;
  const canCheck = ["idle", "off", "error", "checking"].includes(status.phase);

  const currentTag = formatVersionTag(status.currentVersion);
  const nextTag = formatVersionTag(status.version);
  const progressPct = Math.max(0, Math.min(100, Math.round(status.progress || 0)));

  const statusMeta = (() => {
    switch (status.phase) {
      case "ready":
        return {
          tone: "mint" as const,
          label: t("updates.readyBadge", { version: nextTag }),
          icon: <IconSparkles size={11} />,
        };
      case "downloading":
        return {
          tone: "active" as const,
          label: t("updates.downloadingShort", { progress: progressPct }),
          dot: true,
        };
      case "installing":
        return {
          tone: "active" as const,
          label: t("updates.installingNow"),
          icon: <IconRefresh size={11} className="cy-spin" />,
        };
      case "checking":
        return {
          tone: "active" as const,
          label: t("updates.checking"),
          icon: <IconRefresh size={11} className="cy-spin" />,
        };
      case "error":
        return {
          tone: "error" as const,
          label: t("updates.errorBadge"),
          dot: true,
        };
      case "off":
        return {
          tone: "idle" as const,
          label: t("updates.disabledBadge"),
          dot: true,
        };
      case "unavailable":
        return {
          tone: "idle" as const,
          label: t("updates.unavailableBadge"),
          dot: true,
        };
      default:
        return {
          tone: "done" as const,
          label: t("updates.upToDate"),
          dot: true,
        };
    }
  })();

  const channelOptions: Array<{ value: "stable" | "beta"; label: string }> = [
    { value: "stable", label: t("updates.stable") },
    { value: "beta", label: t("updates.beta") },
  ];

  return (
    <section className="cy-page-card cy-update-card" aria-labelledby="cy-updates-title">
      <div className="cy-page-card-head">
        <div className="cy-page-card-title-row">
          <span className="cy-page-card-icon">
            <IconDownload size={15} />
          </span>
          <h2 data-setting="updates" id="cy-updates-title" className="cy-page-card-title">
            {t("updates.title")}
          </h2>
          {currentTag && (
            <span
              className="cy-update-version-pill cy-mono"
              title={t("updates.currentVersion", { version: status.currentVersion ?? "" })}
            >
              {currentTag}
            </span>
          )}
        </div>
        <div className="cy-page-card-actions">
          <span className="cy-update-status-pill" data-tone={statusMeta.tone}>
            {statusMeta.icon ? (
              <span className="cy-update-status-icon" aria-hidden="true">
                {statusMeta.icon}
              </span>
            ) : (
              <span
                className={cn(
                  "cy-update-status-dot",
                  status.phase === "downloading" && "is-breathing"
                )}
                aria-hidden="true"
              />
            )}
            <span className="cy-tabular">{statusMeta.label}</span>
          </span>
        </div>
      </div>

      {canCheck && (
        <div className="cy-update-manual-row">
          <span>
            {status.checkedAt
              ? t("updates.lastCheck", { time: new Date(status.checkedAt).toLocaleString(locale) })
              : t("updates.manualHint")}
          </span>
          <button type="button" className="cy-btn cy-btn-sm cy-update-manual"
            disabled={disabled || checking || status.phase === "checking"}
            onClick={() => void checkNow()}>
            <IconRefresh size={13} className={checking ? "cy-spin" : undefined} />
            {t("updates.checkNow")}
          </button>
        </div>
      )}

      {/* Active Download Progress Banner */}
      {status.phase === "downloading" && (
        <div className="cy-update-banner is-downloading" role="status" aria-live="polite">
          <div className="cy-update-banner-top">
            <span className="cy-update-banner-title">
              <IconDownload size={14} className="cy-update-banner-inline-icon" />
              <span>{t("updates.downloading", { version: nextTag })}</span>
            </span>
            <span className="cy-update-banner-pct cy-tabular">{progressPct}%</span>
          </div>
          <div
            className="cy-update-progress-track"
            role="progressbar"
            aria-valuenow={progressPct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={t("updates.downloading", { version: nextTag })}
          >
            <div
              className="cy-update-progress-fill"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Ready / Installing Action Banner */}
      {(status.phase === "ready" || status.phase === "installing") && (
        <div className="cy-update-banner is-ready" role="status" aria-live="polite">
          <div className="cy-update-banner-body">
            <span className="cy-update-banner-emblem" aria-hidden="true">
              {status.phase === "installing" ? (
                <IconRefresh size={15} className="cy-spin" />
              ) : (
                <IconSparkles size={15} />
              )}
            </span>
            <div className="cy-update-banner-copy">
              <div className="cy-update-banner-title">
                {t("updates.readyTitle", { version: nextTag })}
              </div>
              <div className="cy-update-banner-desc">{t("updates.readyDesc")}</div>
            </div>
          </div>
          <button
            type="button"
            className="cy-btn cy-btn-primary cy-btn-sm cy-update-install-cta"
            disabled={status.phase === "installing" || installingClick}
            onClick={() => void handleInstallNow()}
          >
            {status.phase === "installing" || installingClick ? (
              <IconRefresh size={13} className="cy-spin" />
            ) : (
              <IconArrowUp size={13} />
            )}
            <span>
              {status.phase === "installing" || installingClick
                ? t("updates.installingNow")
                : t("updates.installNow")}
            </span>
          </button>
        </div>
      )}

      {/* Controls Stack */}
      <div className="cy-settings-toggle-stack">
        <div className="cy-setting-row">
          <div className="cy-setting-info">
            <span id="cy-auto-update-label" className="cy-setting-label">
              {t("updates.automatic")}
            </span>
            <span className="cy-setting-desc">{t("updates.automaticDesc")}</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={status.enabled}
            aria-labelledby="cy-auto-update-label"
            className="cy-switch"
            disabled={disabled}
            onClick={() => void save({ enabled: !status.enabled })}
          >
            <span className="cy-switch-thumb" />
          </button>
        </div>

        <div className="cy-setting-row">
          <div className="cy-setting-info">
            <span id="cy-update-channel-label" className="cy-setting-label">
              {t("updates.channel")}
            </span>
            <span className="cy-setting-desc">{t("updates.channelDesc")}</span>
          </div>
          <div
            className={cn("cy-settings-segmented", disabled && "is-disabled")}
            role="radiogroup"
            aria-labelledby="cy-update-channel-label"
          >
            {channelOptions.map((opt, index) => {
              const selected = status.channel === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  onKeyDown={(event) => handleRadioKeyDown(event, channelOptions, index, channel => void save({ channel }))}
                  disabled={disabled}
                  className={cn("cy-settings-seg-btn", selected && "is-active")}
                  onClick={() => void save({ channel: opt.value })}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Contextual Notice / Error Callout */}
      {status.phase === "unavailable" && (
        <div className="cy-update-callout" data-tone="info">
          <IconInfo size={14} className="cy-update-callout-icon" />
          <span>{status.unavailableReason === "publisher" ? t("updates.noPublisher")
            : status.unavailableReason === "feed" ? t("updates.noFeed") : t("updates.unavailable")}</span>
        </div>
      )}

      {feedbackKey && (
        <div
          className="cy-update-callout"
          data-tone={(status.problem === "busy" || status.problem === "instance") && !saveFailed ? "warn" : "error"}
          role="status"
        >
          <IconAlert size={14} className="cy-update-callout-icon" />
          <span>{t(feedbackKey)}</span>
        </div>
      )}
    </section>
  );
}
