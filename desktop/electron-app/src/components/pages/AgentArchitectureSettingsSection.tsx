import React, { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { v1Api } from "../../lib/v1Client";
import type { V1AgentArchitectureSettings } from "../../types/protocol";
import { CustomSelect } from "../CustomSelect";
import { useSectionDraft, type DraftListener } from "./settingsDraft";

export function AgentArchitectureSettingsSection({ onDraft }: { onDraft?: DraftListener }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<V1AgentArchitectureSettings | null>(null);
  const [draft, setDraft] = useState<V1AgentArchitectureSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [applied, setApplied] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    v1Api.getAgentArchitecture(controller.signal).then(
      (settings) => {
        if (controller.signal.aborted) return;
        setSaved(settings);
        setDraft(settings);
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    );
    return () => controller.abort();
  }, [reload]);

  const options = [
    { value: "codex", label: t("settings.architecture.codex") },
    { value: "ledger", label: t("settings.architecture.ledger") },
    { value: "checkpoint", label: t("settings.architecture.checkpoint") },
    { value: "rolling_history", label: t("settings.architecture.rolling") },
  ] as const;
  const usesThresholds = draft?.architecture === "checkpoint" || draft?.architecture === "ledger";
  const dirty = draft !== null && saved !== null && (
    draft.architecture !== saved.architecture ||
    (usesThresholds && (
      draft.compact_after_tokens !== saved.compact_after_tokens ||
      draft.retain_recent_tokens !== saved.retain_recent_tokens
    ))
  );
  const hintKey =
    draft?.architecture === "codex"
      ? "settings.architecture.codexHint"
      : draft?.architecture === "ledger"
        ? "settings.architecture.ledgerHint"
        : draft?.architecture === "checkpoint"
          ? "settings.architecture.checkpointHint"
          : "settings.architecture.rollingHint";
  const maxRetained = Math.floor((draft?.compact_after_tokens ?? 0) / 2);
  const inRange = (value: number, min: number, max: number) =>
    Number.isInteger(value) && value >= min && value <= max;
  const invalidThreshold = usesThresholds && draft && !inRange(draft.compact_after_tokens, 4096, 160000);
  const invalidTail = usesThresholds && draft && !invalidThreshold && !inRange(draft.retain_recent_tokens, 512, maxRetained);
  useSectionDraft("architecture", dirty, onDraft);

  const edit = (patch: Partial<V1AgentArchitectureSettings>) => {
    setDraft((current) => current && { ...current, ...patch });
    setApplied(false);
    setError("");
  };

  const apply = async (settings: V1AgentArchitectureSettings) => {
    setSaving(true);
    setError("");
    try {
      const next = await v1Api.setAgentArchitecture(settings);
      setSaved(next);
      setDraft(next);
      setApplied(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="cy-settings-section-head">
        <div>
          <h1 className="cy-settings-section-title">{t("settings.architecture.title")}</h1>
          <p className="cy-settings-section-desc">{t("settings.architecture.subtitle")}</p>
        </div>
      </div>
      {error && <div className="cy-settings-offline-banner" role="alert">{error}</div>}
      {!draft ? (
        <div className="cy-page-card">
          {error ? (
            <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" onClick={() => {
              setError("");
              setReload((count) => count + 1);
            }}>
              {t("common.refresh")}
            </button>
          ) : <p role="status">{t("common.loading")}</p>}
        </div>
      ) : (
        <form className="cy-page-card" onSubmit={(event) => {
          event.preventDefault();
          if (!dirty || saving || invalidThreshold || invalidTail) return;
          // A switch keeps the last saved threshold parameters available.
          const settings = usesThresholds || !saved ? draft : { ...saved, architecture: draft.architecture };
          void apply(settings);
        }}>
          <div className="cy-setting-row">
            <div className="cy-setting-info">
              <span className="cy-setting-label">{t("settings.architecture.mode")}</span>
              <span className="cy-setting-desc" id="agent-architecture-hint">
                {t(hintKey)}
              </span>
            </div>
            <div className="cy-setting-control">
              <CustomSelect
                ariaLabel={t("settings.architecture.mode")}
                ariaDescribedBy="agent-architecture-hint"
                value={draft.architecture}
                options={options}
                disabled={saving}
                onChange={(value) => {
                  const option = options.find((option) => option.value === value);
                  if (option) edit({ architecture: option.value });
                }}
              />
            </div>
          </div>
          {usesThresholds && (
            <>
              <div className="cy-setting-row">
                <label className="cy-setting-info" htmlFor="agent-compact-threshold">
                  <span className="cy-setting-label">{t("settings.architecture.trigger")}</span>
                  <span className="cy-setting-desc">{t("settings.architecture.triggerHint")}</span>
                  {invalidThreshold && <span className="cy-settings-validation" role="alert">
                    {t("settings.invalidRange", { min: 4096, max: 160000 })}
                  </span>}
                </label>
                <div className="cy-setting-control">
                  <input
                    className="cy-input cy-tabular"
                    id="agent-compact-threshold"
                    aria-invalid={Boolean(invalidThreshold)}
                    type="number"
                    required
                    min={4096}
                    max={160000}
                    disabled={saving}
                    value={Number.isNaN(draft.compact_after_tokens) ? "" : draft.compact_after_tokens}
                    onChange={(event) => edit({ compact_after_tokens: event.currentTarget.valueAsNumber })}
                  />
                </div>
              </div>
              <div className="cy-setting-row">
                <label className="cy-setting-info" htmlFor="agent-compact-tail">
                  <span className="cy-setting-label">{t("settings.architecture.retain")}</span>
                  <span className="cy-setting-desc">{t("settings.architecture.retainHint")}</span>
                  {invalidTail && <span className="cy-settings-validation" role="alert">
                    {t("settings.invalidRange", { min: 512, max: maxRetained })}
                  </span>}
                </label>
                <div className="cy-setting-control">
                  <input
                    className="cy-input cy-tabular"
                    id="agent-compact-tail"
                    aria-invalid={Boolean(invalidTail)}
                    type="number"
                    required
                    min={512}
                    max={Number.isNaN(maxRetained) ? undefined : maxRetained}
                    disabled={saving}
                    value={Number.isNaN(draft.retain_recent_tokens) ? "" : draft.retain_recent_tokens}
                    onChange={(event) => edit({ retain_recent_tokens: event.currentTarget.valueAsNumber })}
                  />
                </div>
              </div>
            </>
          )}
          <div className="cy-models-card-footer">
            {applied && <span className="cy-pill" data-tone="done" role="status">{t("settings.architecture.saved")}</span>}
            {dirty && saved && (
              <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm"
                disabled={saving} onClick={() => edit(saved)}>
                {t("settings.resetEdits")}
              </button>
            )}
            <button type="submit" className="cy-btn cy-btn-primary cy-btn-sm"
              disabled={!dirty || saving || Boolean(invalidThreshold || invalidTail)}>
              {t("settings.architecture.save")}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
