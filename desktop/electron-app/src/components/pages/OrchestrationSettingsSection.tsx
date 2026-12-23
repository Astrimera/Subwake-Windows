import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  V1Capabilities,
  V1Model,
  V1OrchestrationRole,
  V1OrchestrationSettings,
} from "../../types/protocol";
import { isSettingsConflict, ruleBytes, useSectionDraft, type DraftListener } from "./settingsDraft";
import { useI18n } from "../../i18n";
import { modelLabel } from "../../lib/modelSelection";
import { hasV1Feature, v1Api } from "../../lib/v1Client";
import {
  DEFAULT_ORCHESTRATION_SETTINGS,
  ORCHESTRATION_ROLES,
  buildOrchestrationPreview,
  normalizeOrchestrationSettings,
  parseCommaOrLineList,
  parseMultilineList,
} from "../../lib/orchestration";
import { cn } from "../../lib/format";
import { CustomSelect, type CustomSelectOption } from "../CustomSelect";
import {
  IconCheck,
  IconRefresh,
  IconSave,
  IconShield,
  IconSliders,
  IconSparkles,
  IconUsers,
} from "../Icons";

export interface OrchestrationSettingsSectionProps {
  onDraft?: DraftListener;
  v1Capabilities?: V1Capabilities | null;
  v1Models?: V1Model[];
  orchestrationSettings?: V1OrchestrationSettings | null;
  onOrchestrationSettingsSaved?: (settings: V1OrchestrationSettings) => void;
  onNavigateModels?: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

const EFFORT_CHOICES = ["minimal", "low", "medium", "high", "xhigh", "max"];

export function OrchestrationSettingsSection({
  onDraft,
  v1Capabilities,
  v1Models = [],
  orchestrationSettings,
  onOrchestrationSettingsSaved,
  onNavigateModels,
  onNotify,
}: OrchestrationSettingsSectionProps) {
  const { t } = useI18n();
  const supported = hasV1Feature(v1Capabilities, "multi_model_orchestration");
  const canSetWakeups = hasV1Feature(v1Capabilities, "progress_wakeups");

  const [saved, setSaved] = useState<V1OrchestrationSettings>(() =>
    normalizeOrchestrationSettings(orchestrationSettings)
  );
  const [draft, setDraft] = useState<V1OrchestrationSettings>(() =>
    normalizeOrchestrationSettings(orchestrationSettings)
  );
  const [highRiskText, setHighRiskText] = useState<string>(() =>
    normalizeOrchestrationSettings(orchestrationSettings).review_gate.high_risk_patterns.join(", ")
  );
  const [blockingText, setBlockingText] = useState<string>(() =>
    normalizeOrchestrationSettings(orchestrationSettings).review_gate.blocking_categories.join("\n")
  );
  const [askFirstText, setAskFirstText] = useState<string>(() =>
    normalizeOrchestrationSettings(orchestrationSettings).ask_first_checklist.join("\n")
  );
  const [activeRuleRole, setActiveRuleRole] = useState<V1OrchestrationRole>("lead");

  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [conflict, setConflict] = useState(false);
  const [savedBadge, setSavedBadge] = useState<boolean>(false);

  const syncFromServer = useCallback((nextRaw: V1OrchestrationSettings) => {
    const norm = normalizeOrchestrationSettings(nextRaw);
    setSaved(norm);
    setDraft(norm);
    setHighRiskText(norm.review_gate.high_risk_patterns.join(", "));
    setBlockingText(norm.review_gate.blocking_categories.join("\n"));
    setAskFirstText(norm.ask_first_checklist.join("\n"));
  }, []);



  const loadSettings = useCallback(async () => {
    if (!supported) return;
    setLoading(true);
    try {
      const res = await v1Api.getOrchestrationSettings();
      setConflict(false);
      setSavedBadge(false);
      syncFromServer(res);
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setLoading(false);
    }
  }, [onNotify, supported, syncFromServer]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const modelsById = useMemo(
    () => new Map(v1Models.map((m) => [m.id, m])),
    [v1Models]
  );

  const modelOptions = useMemo<CustomSelectOption[]>(() => {
    return [
      { value: "", label: t("orchestration.autoModelOption") },
      ...v1Models.map((m) => ({
        value: m.id,
        label: modelLabel(m),
        sub: m.spec.model,
      })),
    ];
  }, [t, v1Models]);

  const effortOptionsFor = useCallback(
    (modelId?: string | null): CustomSelectOption[] => {
      const model = modelId ? modelsById.get(modelId) : undefined;
      const list = model && model.spec.efforts.length > 0 ? model.spec.efforts : [];
      return [
        { value: "", label: t("orchestration.autoEffortOption") },
        ...list.map((eff) => ({ value: eff, label: eff })),
      ];
    },
    [modelsById, t]
  );

  const reviewEffortOptions = useMemo<CustomSelectOption[]>(
    () => EFFORT_CHOICES.map((e) => ({ value: e, label: e })),
    []
  );

  const maxRoundsOptions = useMemo<CustomSelectOption[]>(
    () => [1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: `${n}` })),
    []
  );

  const effectiveDraft = useMemo<V1OrchestrationSettings>(() => {
    return {
      ...draft,
      review_gate: {
        ...draft.review_gate,
        high_risk_patterns: parseCommaOrLineList(highRiskText),
        blocking_categories: parseMultilineList(blockingText),
      },
      ask_first_checklist: parseMultilineList(askFirstText),
    };
  }, [askFirstText, blockingText, draft, highRiskText]);

  const dirty = useMemo(() => {
    const strip = (s: V1OrchestrationSettings) => ({
      enabled: s.enabled,
      progress_wakeups: s.progress_wakeups,
      roles: s.roles,
      review_gate: s.review_gate,
      ask_first_checklist: s.ask_first_checklist,
      global_rules: (s.global_rules || "").trim(),
      role_rules: s.role_rules || {},
    });
    return JSON.stringify(strip(effectiveDraft)) !== JSON.stringify(strip(saved));
  }, [effectiveDraft, saved]);

  useSectionDraft("orchestration", dirty, onDraft);
  const stale = conflict || (orchestrationSettings?.revision ?? 0) > saved.revision;
  const busy = loading || saving;
  useEffect(() => {
    if (!dirty && !busy && orchestrationSettings && orchestrationSettings.revision > saved.revision) {
      syncFromServer(orchestrationSettings);
    }
  }, [busy, dirty, orchestrationSettings, saved.revision, syncFromServer]);

  const invalidList = (items: string[]) =>
    items.length > 24 || items.some((item) => ruleBytes(item) > 200);
  const invalidPatterns = invalidList(effectiveDraft.review_gate.high_risk_patterns);
  const invalidBlocking = invalidList(effectiveDraft.review_gate.blocking_categories);
  const invalidAsk = invalidList(effectiveDraft.ask_first_checklist);
  const invalidEfforts = ORCHESTRATION_ROLES.filter(({ id }) => {
    const binding = draft.roles[id];
    return binding?.model_id && binding.effort && !modelsById.get(binding.model_id)?.spec.efforts.includes(binding.effort);
  });
  const validation = [
    ...invalidEfforts.map((role) => t("orchestration.unsupportedEffort", {
      role: t(role.labelKey), effort: draft.roles[role.id].effort || "",
    })),
    invalidPatterns && t("settings.invalidRuleList", { label: t("orchestration.reviewHighRiskPatternsLabel") }),
    invalidBlocking && t("settings.invalidRuleList", { label: t("orchestration.reviewBlockingLabel") }),
    invalidAsk && t("settings.invalidRuleList", { label: t("orchestration.askFirstLabel") }),
  ].filter(Boolean);

  const previewText = useMemo(
    () => buildOrchestrationPreview(effectiveDraft, v1Models),
    [effectiveDraft, v1Models]
  );

  const handleRoleModelChange = (role: V1OrchestrationRole, modelId: string) => {
    const model = modelId ? modelsById.get(modelId) : undefined;
    setDraft((prev) => {
      const currentEffort = prev.roles[role]?.effort || null;
      const validEffort =
        model && currentEffort && model.spec.efforts.includes(currentEffort)
          ? currentEffort
          : null;
      return {
        ...prev,
        roles: {
          ...prev.roles,
          [role]: {
            model_id: modelId || null,
            effort: modelId ? validEffort : null,
          },
        },
      };
    });
    setSavedBadge(false);
  };

  const handleRoleEffortChange = (role: V1OrchestrationRole, effort: string) => {
    setDraft((prev) => ({
      ...prev,
      roles: {
        ...prev.roles,
        [role]: {
          ...prev.roles[role],
          effort: effort || null,
        },
      },
    }));
    setSavedBadge(false);
  };

  const handleRoleRuleChange = (role: V1OrchestrationRole, text: string) => {
    setDraft((prev) => {
      const nextRules = { ...(prev.role_rules || {}) };
      if (!text.trim()) {
        delete nextRules[role];
      } else {
        nextRules[role] = text;
      }
      return { ...prev, role_rules: nextRules };
    });
    setSavedBadge(false);
  };

  const handleResetDefaults = () => {
    const reset = normalizeOrchestrationSettings({
      ...DEFAULT_ORCHESTRATION_SETTINGS,
      roles: draft.roles,
      revision: saved.revision,
    });
    setDraft(reset);
    setHighRiskText(reset.review_gate.high_risk_patterns.join(", "));
    setBlockingText(reset.review_gate.blocking_categories.join("\n"));
    setAskFirstText(reset.ask_first_checklist.join("\n"));
    setSavedBadge(false);
  };

  const handleSave = async () => {
    if (!supported || busy || stale || validation.length) return;
    setSaving(true);
    setSavedBadge(false);
    try {
      const res = await v1Api.updateOrchestrationSettings({
        expected_revision: hasV1Feature(v1Capabilities, "settings_revision_guard") ? saved.revision : undefined,
        enabled: effectiveDraft.enabled,
        progress_wakeups: canSetWakeups ? effectiveDraft.progress_wakeups : undefined,
        roles: effectiveDraft.roles,
        review_gate: effectiveDraft.review_gate,
        ask_first_checklist: effectiveDraft.ask_first_checklist,
        global_rules: (effectiveDraft.global_rules || "").trim(),
        role_rules: effectiveDraft.role_rules || {},
      });
      syncFromServer(res);
      onOrchestrationSettingsSaved?.(res);
      setSavedBadge(true);
      onNotify?.(t("orchestration.savedToast"), "success");
    } catch (error) {
      if (isSettingsConflict(error)) setConflict(true);
      else onNotify?.(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setSaving(false);
    }
  };

  const activeRoleRuleValue = draft.role_rules?.[activeRuleRole] || "";

  return (
    <>
      <div className="cy-settings-section-head">
        <div>
          <h1 className="cy-settings-section-title">{t("orchestration.title")}</h1>
          <p className="cy-settings-section-desc">{t("orchestration.subtitle")}</p>
        </div>
        {supported && (
          <button
            type="button"
            className="cy-btn cy-btn-ghost cy-btn-sm"
            disabled={busy}
            onClick={() => void loadSettings()}
          >
            <IconRefresh size={13} className={cn(loading && "cy-spin")} />
            <span>{t(dirty ? "settings.reloadDraft" : "common.refresh")}</span>
          </button>
        )}
      </div>

      {stale && dirty && (
        <div className="cy-settings-offline-banner" role="alert">{t("settings.conflictHint")}</div>
      )}
      {!supported && (
        <div className="cy-settings-offline-banner" role="status">
          <span>{t("orchestration.upgradeBackend")}</span>
        </div>
      )}

      {/* Card 1: Specialist Role Roster */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">{t("orchestration.rolesCardTitle")}</h2>
            <p className="cy-page-card-desc">{t("orchestration.rolesCardDesc")}</p>
          </div>
          {onNavigateModels && (
            <button
              type="button"
              className="cy-btn cy-btn-ghost cy-btn-sm"
              onClick={onNavigateModels}
            >
              <IconSliders size={13} />
              <span>{t("intensity.studio.goToModels")}</span>
            </button>
          )}
        </div>

        <div className="cy-setting-row">
          <div className="cy-setting-info">
            <span className="cy-setting-label">{t("orchestration.enabledLabel")}</span>
            <span className="cy-setting-desc">{t("orchestration.enabledHint")}</span>
          </div>
          <label className="cy-orch-toggle">
            <input
              type="checkbox"
              checked={draft.enabled}
              disabled={!supported || busy}
              onChange={(e) => {
                setDraft((prev) => ({ ...prev, enabled: e.target.checked }));
                setSavedBadge(false);
              }}
            />
            <span className="cy-pill" data-tone={draft.enabled ? "done" : "idle"}>
              {draft.enabled
                ? t("orchestration.stateEnabled")
                : t("orchestration.stateDisabled")}
            </span>
          </label>
        </div>

        {canSetWakeups && (
          <div className="cy-setting-row">
            <div className="cy-setting-info">
              <span className="cy-setting-label">{t("orchestration.wakeupsLabel")}</span>
              <span className="cy-setting-desc" id="progress-wakeups-hint">
                {draft.progress_wakeups === "all" ? t("orchestration.wakeupsAllHint")
                  : draft.progress_wakeups === "manual_only" ? t("orchestration.wakeupsManualHint")
                  : t("orchestration.wakeupsAdaptiveHint")} {t("orchestration.wakeupsAlways")}
              </span>
            </div>
            <div className="cy-setting-control">
              <CustomSelect
                ariaLabel={t("orchestration.wakeupsLabel")}
                ariaDescribedBy="progress-wakeups-hint"
                value={draft.progress_wakeups ?? "adaptive"}
                options={[
                  { value: "adaptive", label: t("orchestration.wakeupsAdaptive") },
                  { value: "all", label: t("orchestration.wakeupsAll") },
                  { value: "manual_only", label: t("orchestration.wakeupsManual") },
                ]}
                disabled={!supported || busy}
                onChange={(value) => {
                  if (value !== "all" && value !== "manual_only" && value !== "adaptive") return;
                  setDraft((prev) => ({ ...prev, progress_wakeups: value }));
                  setSavedBadge(false);
                }}
              />
            </div>
          </div>
        )}

        <div className="cy-orch-role-list">
          {ORCHESTRATION_ROLES.map((role) => {
            const binding = draft.roles[role.id] || {};
            const boundModel = binding.model_id ? modelsById.get(binding.model_id) : undefined;
            const hasEfforts = Boolean(boundModel && boundModel.spec.efforts.length > 0);
            return (
              <div key={role.id} className="cy-orch-role-card">
                <div className="cy-orch-role-head">
                  <div className="cy-orch-role-title-row">
                    <IconUsers size={13} />
                    <span className="cy-orch-role-name">{t(role.labelKey)}</span>
                    <code className="cy-orch-role-key cy-mono">{role.id}</code>
                    {role.readOnlyDefault && (
                      <span className="cy-pill" data-tone="idle">
                        {t("orchestration.readOnlyBadge")}
                      </span>
                    )}
                  </div>
                  <p className="cy-orch-role-desc">{t(role.descKey)}</p>
                </div>
                <div className="cy-orch-role-controls">
                  <div className="cy-orch-control-col">
                    <span className="cy-field-label">{t("orchestration.roleModelLabel")}</span>
                    <CustomSelect
                      value={binding.model_id || ""}
                      options={modelOptions}
                      disabled={!supported || busy || !draft.enabled}
                      onChange={(val) => handleRoleModelChange(role.id, val)}
                    />
                  </div>
                  <div className="cy-orch-control-col is-effort">
                    <span className="cy-field-label">{t("orchestration.roleEffortLabel")}</span>
                    <CustomSelect
                      value={binding.effort || ""}
                      options={[
                        ...effortOptionsFor(binding.model_id),
                        ...(invalidEfforts.includes(role) && binding.effort
                          ? [{ value: binding.effort, label: binding.effort, disabled: true }] : []),
                      ]}
                      disabled={!supported || busy || (!draft.enabled && !invalidEfforts.includes(role)) || (!hasEfforts && !binding.effort)}
                      onChange={(val) => handleRoleEffortChange(role.id, val)}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Card 2: Two-Tier Code Review Gate */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">{t("orchestration.reviewCardTitle")}</h2>
            <p className="cy-page-card-desc">{t("orchestration.reviewCardDesc")}</p>
          </div>
          <span className="cy-pill" data-tone="active">
            <IconShield size={11} />
            <span>≤ {draft.review_gate.max_rounds}R</span>
          </span>
        </div>

        <div className="cy-setting-row">
          <div className="cy-setting-info">
            <span className="cy-setting-label">{t("orchestration.reviewEnabledLabel")}</span>
            <span className="cy-setting-desc">{t("orchestration.reviewMaxRoundsHint")}</span>
          </div>
          <label className="cy-orch-toggle">
            <input
              type="checkbox"
              checked={draft.review_gate.enabled}
              disabled={!supported || busy || !draft.enabled}
              onChange={(e) => {
                setDraft((prev) => ({
                  ...prev,
                  review_gate: { ...prev.review_gate, enabled: e.target.checked },
                }));
                setSavedBadge(false);
              }}
            />
            <span className="cy-pill" data-tone={draft.review_gate.enabled ? "done" : "idle"}>
              {draft.review_gate.enabled
                ? t("orchestration.stateEnabled")
                : t("orchestration.stateDisabled")}
            </span>
          </label>
        </div>

        <div className="cy-orch-grid-3">
          <div className="cy-orch-field">
            <span className="cy-field-label">{t("orchestration.reviewMaxRoundsLabel")}</span>
            <CustomSelect
              value={String(draft.review_gate.max_rounds)}
              options={maxRoundsOptions}
              disabled={!supported || busy || !draft.enabled || !draft.review_gate.enabled}
              onChange={(val) => {
                setDraft((prev) => ({
                  ...prev,
                  review_gate: {
                    ...prev.review_gate,
                    max_rounds: Math.max(1, Math.min(5, Number(val) || 2)),
                  },
                }));
                setSavedBadge(false);
              }}
            />
          </div>
          <div className="cy-orch-field">
            <span className="cy-field-label">{t("orchestration.reviewDefaultEffortLabel")}</span>
            <CustomSelect
              value={draft.review_gate.default_effort}
              options={reviewEffortOptions}
              disabled={!supported || busy || !draft.enabled || !draft.review_gate.enabled}
              onChange={(val) => {
                setDraft((prev) => ({
                  ...prev,
                  review_gate: { ...prev.review_gate, default_effort: val },
                }));
                setSavedBadge(false);
              }}
            />
          </div>
          <div className="cy-orch-field">
            <span className="cy-field-label">{t("orchestration.reviewHighRiskEffortLabel")}</span>
            <CustomSelect
              value={draft.review_gate.high_risk_effort}
              options={reviewEffortOptions}
              disabled={!supported || busy || !draft.enabled || !draft.review_gate.enabled}
              onChange={(val) => {
                setDraft((prev) => ({
                  ...prev,
                  review_gate: { ...prev.review_gate, high_risk_effort: val },
                }));
                setSavedBadge(false);
              }}
            />
          </div>
        </div>

        <div className="cy-orch-field">
          <span className="cy-field-label">{t("orchestration.reviewHighRiskPatternsLabel")}</span>
          <p className="cy-setting-desc">{t("orchestration.reviewHighRiskPatternsHint")}</p>
          <textarea
            className="cy-intensity-prompt-textarea cy-mono"
            rows={2}
            disabled={!supported || busy || !draft.enabled || !draft.review_gate.enabled}
            aria-label={t("orchestration.reviewHighRiskPatternsLabel")}
            aria-invalid={invalidPatterns}
            value={highRiskText}
            onChange={(e) => {
              setHighRiskText(e.target.value);
              setSavedBadge(false);
            }}
          />
        </div>

        <div className="cy-orch-field">
          <span className="cy-field-label">{t("orchestration.reviewBlockingLabel")}</span>
          <p className="cy-setting-desc">{t("orchestration.reviewBlockingHint")}</p>
          <textarea
            className="cy-intensity-prompt-textarea"
            rows={4}
            disabled={!supported || busy || !draft.enabled || !draft.review_gate.enabled}
            aria-label={t("orchestration.reviewBlockingLabel")}
            aria-invalid={invalidBlocking}
            value={blockingText}
            onChange={(e) => {
              setBlockingText(e.target.value);
              setSavedBadge(false);
            }}
          />
        </div>
      </section>

      {/* Card 3: Ask-First Checklist & Per-Role Rules */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">{t("orchestration.rulesCardTitle")}</h2>
            <p className="cy-page-card-desc">{t("orchestration.rulesCardDesc")}</p>
          </div>
          <span className="cy-pill" data-tone="active">
            <IconSparkles size={11} />
            <span>CLAUDE / CODEX / GEMINI</span>
          </span>
        </div>

        <div className="cy-orch-field">
          <span className="cy-field-label">{t("orchestration.askFirstLabel")}</span>
          <p className="cy-setting-desc">{t("orchestration.askFirstHint")}</p>
          <textarea
            className="cy-intensity-prompt-textarea"
            rows={4}
            disabled={!supported || busy || !draft.enabled}
            aria-label={t("orchestration.askFirstLabel")}
            aria-invalid={invalidAsk}
            value={askFirstText}
            onChange={(e) => {
              setAskFirstText(e.target.value);
              setSavedBadge(false);
            }}
          />
        </div>

        <div className="cy-orch-field">
          <span className="cy-field-label">{t("orchestration.globalRulesLabel")}</span>
          <textarea
            className="cy-intensity-prompt-textarea cy-mono"
            rows={3}
            disabled={!supported || busy || !draft.enabled}
            placeholder={t("orchestration.globalRulesPlaceholder")}
            aria-label={t("orchestration.globalRulesLabel")}
            value={draft.global_rules || ""}
            onChange={(e) => {
              setDraft((prev) => ({ ...prev, global_rules: e.target.value }));
              setSavedBadge(false);
            }}
          />
        </div>

        <div className="cy-orch-field">
          <span className="cy-field-label">{t("orchestration.roleRulesLabel")}</span>
          <div className="cy-intensity-tier-chips">
            {ORCHESTRATION_ROLES.map((role) => {
              const selected = activeRuleRole === role.id;
              const customized = Boolean(draft.role_rules?.[role.id]?.trim());
              return (
                <button
                  key={role.id}
                  type="button"
                  className={cn("cy-intensity-tier-chip", selected && "is-selected")}
                  aria-pressed={selected}
                  onClick={() => setActiveRuleRole(role.id)}
                >
                  <span>{t(role.labelKey)}</span>
                  {customized && <span className="cy-intensity-custom-dot" />}
                </button>
              );
            })}
          </div>
          <textarea
            className="cy-intensity-prompt-textarea cy-mono"
            rows={3}
            disabled={!supported || busy || !draft.enabled}
            placeholder={t("orchestration.roleRulesPlaceholder")}
            aria-label={t("orchestration.roleRulesLabel")}
            value={activeRoleRuleValue}
            onChange={(e) => handleRoleRuleChange(activeRuleRole, e.target.value)}
          />
        </div>

        {validation.length > 0 && (
          <div className="cy-settings-validation" role="alert">
            {validation.map((message, index) => <div key={index}>{message}</div>)}
          </div>
        )}
        <div className="cy-models-card-footer">
          {savedBadge && (
            <span className="cy-pill" data-tone="done" role="status">
              <IconCheck size={11} />
              {t("orchestration.savedToast")}
            </span>
          )}
          <button
            type="button"
            className="cy-btn cy-btn-ghost cy-btn-sm"
            disabled={!supported || busy}
            onClick={handleResetDefaults}
          >
            {t("orchestration.resetDefaultsBtn")}
          </button>
          <button
            type="button"
            className="cy-btn cy-btn-primary cy-btn-sm"
            disabled={!supported || stale || busy || !dirty || validation.length > 0}
            onClick={() => void handleSave()}
          >
            <IconSave size={13} />
            <span>{t("orchestration.saveBtn")}</span>
          </button>
        </div>
      </section>

      {/* Card 4: Live Injected Policy Preview */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">{t("orchestration.previewCardTitle")}</h2>
            <p className="cy-page-card-desc">{t("orchestration.previewCardDesc")}</p>
          </div>
        </div>
        <pre className="cy-intensity-preview-code cy-mono">{previewText}</pre>
      </section>
    </>
  );
}
