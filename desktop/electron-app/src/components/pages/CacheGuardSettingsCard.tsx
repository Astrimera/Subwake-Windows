import React, { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { cn } from "../../lib/format";
import { v1Api } from "../../lib/v1Client";
import type { V1CacheGuardMode } from "../../types/protocol";
import { IconGauge } from "../Icons";

interface CacheGuardSettingsCardProps {
  disabled?: boolean;
}

export function CacheGuardSettingsCard({ disabled = false }: CacheGuardSettingsCardProps) {
  const { t } = useI18n();
  const [mode, setMode] = useState<V1CacheGuardMode>("daily_report");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (disabled) return;
    const controller = new AbortController();
    v1Api.getCacheGuardSettings(controller.signal).then(
      (settings) => {
        if (controller.signal.aborted) return;
        setMode(settings.mode === "interrupt" ? "interrupt" : "daily_report");
        setLoaded(true);
        setError("");
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    );
    return () => controller.abort();
  }, [disabled]);

  const handleSelect = async (nextMode: V1CacheGuardMode) => {
    if (disabled || saving || nextMode === mode) return;
    const previous = mode;
    setMode(nextMode);
    setSaving(true);
    setSavedNotice(false);
    setError("");
    try {
      const updated = await v1Api.setCacheGuardSettings({ mode: nextMode });
      setMode(updated.mode === "interrupt" ? "interrupt" : "daily_report");
      setSavedNotice(true);
    } catch (failure) {
      setMode(previous);
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const options: { value: V1CacheGuardMode; label: string }[] = [
    { value: "interrupt", label: t("v1.cacheGuardInterrupt") },
    { value: "daily_report", label: t("v1.cacheGuardDailyReport") },
  ];

  return (
    <section className="cy-page-card">
      <div className="cy-page-card-head">
        <div>
          <div className="cy-page-card-title-row">
            <span className="cy-page-card-icon"><IconGauge size={15} /></span>
            <h2 data-setting="cache-guard" className="cy-page-card-title">
              {t("v1.cacheGuardTitle")}
            </h2>
          </div>
          <p className="cy-page-card-desc">{t("v1.cacheGuardDesc")}</p>
        </div>
        {savedNotice && (
          <div className="cy-page-card-actions">
            <span className="cy-pill" data-tone="done" role="status">
              {t("v1.cacheGuardSaved")}
            </span>
          </div>
        )}
      </div>

      {error && (
        <div className="cy-settings-offline-banner" role="alert">
          {error}
        </div>
      )}

      <div className="cy-setting-list">
        <div className="cy-setting-row">
          <div className="cy-setting-info">
            <span className="cy-setting-label">{t("v1.cacheGuardModeLabel")}</span>
            <span className="cy-setting-desc">
              {mode === "daily_report"
                ? t("v1.cacheGuardDailyReportDesc")
                : t("v1.cacheGuardInterruptDesc")}
            </span>
          </div>
          <div
            className="cy-lang-pills"
            role="radiogroup"
            aria-label={t("v1.cacheGuardModeLabel")}
          >
            {options.map((opt) => {
              const active = mode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={disabled || saving || (!loaded && !error)}
                  className={cn("cy-lang-pill", active && "is-active")}
                  onClick={() => void handleSelect(opt.value)}
                >
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
