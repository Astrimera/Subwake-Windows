import { effectivePrices, PRICE_AS_OF } from "../../lib/modelDefaults";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ModelIntensity,
  TaskPrecision,
  V1Capabilities,
  V1GlobalIntensitySettings,
  V1IntensityCatalog,
  V1Model,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import { modelLabel } from "../../lib/modelSelection";
import { hasV1Feature, v1Api } from "../../lib/v1Client";
import {
  DEFAULT_MODEL_INTENSITY,
  DEFAULT_TASK_PRECISION,
  INTENSITY_PRESETS,
  MODEL_INTENSITY_LEVELS,
  TASK_PRECISION_LEVELS,
  getModelIntensityMeta,
  getTaskPrecisionMeta,
} from "../../lib/intensity";
import { cn } from "../../lib/format";
import { isSettingsConflict, ruleBytes, useSectionDraft, type DraftListener } from "./settingsDraft";
import { IntensitySliders } from "../IntensitySliders";
import {
  IconCheck,
  IconRefresh,
  IconSave,
  IconSliders,
} from "../Icons";

export interface IntensitySettingsSectionProps {
  developerMode?: boolean;
  onDraft?: DraftListener;
  v1Capabilities?: V1Capabilities | null;
  v1Models?: V1Model[];
  intensitySettings?: V1GlobalIntensitySettings | null;
  onIntensitySettingsSaved?: (settings: V1GlobalIntensitySettings) => void;
  onNavigateModels?: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

const DEFAULT_FALLBACK_SETTINGS: V1GlobalIntensitySettings = {
  default_model_intensity: DEFAULT_MODEL_INTENSITY,
  default_task_precision: DEFAULT_TASK_PRECISION,
  model_prompt_overrides: {},
  precision_prompt_overrides: {},
  revision: 0,
};

function combinedModelPrice(model: V1Model): number | null {
  const { input_price, output_price } = effectivePrices(model.spec);
  if (typeof input_price === "number" && typeof output_price === "number") {
    return input_price + output_price;
  }
  if (typeof input_price === "number") return input_price;
  if (typeof output_price === "number") return output_price;
  return null;
}

export function IntensitySettingsSection({
  developerMode = false,
  onDraft,
  v1Capabilities,
  v1Models = [],
  intensitySettings,
  onIntensitySettingsSaved,
  onNavigateModels,
  onNotify,
}: IntensitySettingsSectionProps) {
  const { t } = useI18n();
  const supported = hasV1Feature(v1Capabilities, "prompt_driven_intensity");

  const [settings, setSettings] = useState<V1GlobalIntensitySettings>(
    intensitySettings ?? DEFAULT_FALLBACK_SETTINGS
  );
  const [catalog, setCatalog] = useState<V1IntensityCatalog | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [savingDefaults, setSavingDefaults] = useState<boolean>(false);
  const [defaultsSaved, setDefaultsSaved] = useState<boolean>(false);

  const [draftModel, setDraftModel] = useState<ModelIntensity>(
    intensitySettings?.default_model_intensity ?? DEFAULT_MODEL_INTENSITY
  );
  const [draftPrecision, setDraftPrecision] = useState<TaskPrecision>(
    intensitySettings?.default_task_precision ?? DEFAULT_TASK_PRECISION
  );

  const [studioTab, setStudioTab] = useState<"model" | "precision">("model");
  const [selectedModelTier, setSelectedModelTier] = useState<ModelIntensity>(
    intensitySettings?.default_model_intensity ?? DEFAULT_MODEL_INTENSITY
  );
  const [selectedPrecisionTier, setSelectedPrecisionTier] = useState<TaskPrecision>(
    intensitySettings?.default_task_precision ?? DEFAULT_TASK_PRECISION
  );
  const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState(false);
  const [savingPrompt, setSavingPrompt] = useState<boolean>(false);
  const [promptNotice, setPromptNotice] = useState<string>("");

  const syncFromSettings = useCallback((next: V1GlobalIntensitySettings) => {
    setSettings(next);
    setDraftModel(next.default_model_intensity);
    setDraftPrecision(next.default_task_precision);
  }, []);

  const defaultsChanged =
    draftModel !== settings.default_model_intensity ||
    draftPrecision !== settings.default_task_precision;
  const dirty = defaultsChanged || Object.keys(promptDrafts).length > 0;
  useSectionDraft("intensity", dirty, onDraft);
  const stale = conflict || (intensitySettings?.revision ?? 0) > settings.revision;
  const expectedRevision = hasV1Feature(v1Capabilities, "settings_revision_guard")
    ? settings.revision : undefined;
  const busy = loading || savingDefaults || savingPrompt;

  useEffect(() => {
    if (!dirty && !busy && intensitySettings && intensitySettings.revision > settings.revision) {
      syncFromSettings(intensitySettings);
    }
  }, [busy, dirty, intensitySettings, settings.revision, syncFromSettings]);

  const loadSettings = useCallback(async () => {
    if (!supported) return;
    setLoading(true);
    try {
      const res = await v1Api.getIntensitySettings();
      setConflict(false);
      setDefaultsSaved(false);
      setPromptDrafts({});
      syncFromSettings(res.settings);
      setCatalog(res.catalog);
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setLoading(false);
    }
  }, [onNotify, supported, syncFromSettings]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const activeTierId = studioTab === "model" ? selectedModelTier : selectedPrecisionTier;

  const builtinPromptMap = useMemo(() => {
    const modelMap = new Map<string, string>();
    const precisionMap = new Map<string, string>();
    for (const item of catalog?.model_intensities || []) {
      modelMap.set(item.id, item.builtin_prompt);
    }
    for (const item of catalog?.task_precisions || []) {
      precisionMap.set(item.id, item.builtin_prompt);
    }
    return { modelMap, precisionMap };
  }, [catalog]);

  const activeBuiltinPrompt = useMemo(() => {
    return studioTab === "model"
      ? builtinPromptMap.modelMap.get(activeTierId) || ""
      : builtinPromptMap.precisionMap.get(activeTierId) || "";
  }, [activeTierId, builtinPromptMap, studioTab]);

  const activeOverridePrompt = useMemo(() => {
    const map =
      studioTab === "model"
        ? settings.model_prompt_overrides || {}
        : settings.precision_prompt_overrides || {};
    return map[activeTierId] || "";
  }, [activeTierId, settings, studioTab]);

  const draftKey = studioTab + "/" + activeTierId;
  const basePrompt = activeOverridePrompt || activeBuiltinPrompt;
  const promptDraft = promptDrafts[draftKey] ?? basePrompt;
  const promptDirty = promptDraft.trim() !== basePrompt.trim();
  const byteCount = ruleBytes(promptDraft);
  const updatePrompt = (text?: string) => {
    setPromptDrafts((prev) => {
      const next = { ...prev };
      if (text == null || text === basePrompt) delete next[draftKey];
      else next[draftKey] = text;
      return next;
    });
    setPromptNotice("");
  };
  useEffect(() => setPromptNotice(""), [draftKey]);

  const handleSaveDefaults = async () => {
    if (!supported || stale || busy) return;
    setSavingDefaults(true);
    setDefaultsSaved(false);
    try {
      const res = await v1Api.updateIntensitySettings({
        expected_revision: expectedRevision,
        default_model_intensity: draftModel,
        default_task_precision: draftPrecision,
      });
      syncFromSettings(res.settings);
      setCatalog(res.catalog);
      onIntensitySettingsSaved?.(res.settings);
      setDefaultsSaved(true);
      onNotify?.(t("intensity.studio.defaultsSaved"), "success");
    } catch (error) {
      if (isSettingsConflict(error)) setConflict(true);
      else onNotify?.(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setSavingDefaults(false);
    }
  };

  const handleSavePrompt = async (reset = false) => {
    if (!supported || stale || busy) return;
    setSavingPrompt(true);
    setPromptNotice("");
    try {
      const trimmed = promptDraft.trim();
      const isBuiltin = reset || !trimmed || trimmed === activeBuiltinPrompt.trim();
      const key = studioTab === "model" ? "model_prompt_overrides" : "precision_prompt_overrides";
      const nextMap = { ...settings[key] };
      if (isBuiltin) delete nextMap[activeTierId];
      else nextMap[activeTierId] = trimmed;
      const res = await v1Api.updateIntensitySettings({
        expected_revision: expectedRevision,
        [key]: nextMap,
      });
      // Saving a single directive must not reset unsaved slider choices.
      setSettings(res.settings);
      setCatalog(res.catalog);
      setConflict(false);
      updatePrompt();
      onIntensitySettingsSaved?.(res.settings);
      const msg = t(isBuiltin ? "intensity.studio.promptReset" : "intensity.studio.promptSaved");
      setPromptNotice(msg);
      onNotify?.(msg, "success");
    } catch (error) {
      if (isSettingsConflict(error)) setConflict(true);
      else onNotify?.(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setSavingPrompt(false);
    }
  };

  const effectiveModelPrompt = useMemo(() => {
    return (
      settings.model_prompt_overrides?.[draftModel] ||
      builtinPromptMap.modelMap.get(draftModel) ||
      ""
    );
  }, [builtinPromptMap.modelMap, draftModel, settings.model_prompt_overrides]);

  const effectivePrecisionPrompt = useMemo(() => {
    return (
      settings.precision_prompt_overrides?.[draftPrecision] ||
      builtinPromptMap.precisionMap.get(draftPrecision) ||
      ""
    );
  }, [builtinPromptMap.precisionMap, draftPrecision, settings.precision_prompt_overrides]);

  const combinedPreview = useMemo(() => {
    const modelMeta = getModelIntensityMeta(draftModel);
    const precisionMeta = getTaskPrecisionMeta(draftPrecision);
    return `<task_intensity_policy>
  <model_intensity tier="${draftModel}" level="${modelMeta.level}/7">
    ${effectiveModelPrompt || t(modelMeta.descKey)}
  </model_intensity>
  <task_precision tier="${draftPrecision}" level="${precisionMeta.level}/7">
    ${effectivePrecisionPrompt || t(precisionMeta.descKey)}
  </task_precision>
</task_intensity_policy>`;
  }, [draftModel, draftPrecision, effectiveModelPrompt, effectivePrecisionPrompt, t]);

  const sortedModels = useMemo(() => {
    return [...v1Models].sort((a, b) => {
      const pa = combinedModelPrice(a);
      const pb = combinedModelPrice(b);
      if (pa !== null && pb !== null) return pa - pb;
      if (pa !== null) return -1;
      if (pb !== null) return 1;
      return a.spec.name.localeCompare(b.spec.name);
    });
  }, [v1Models]);

  return (
    <>
      <div className="cy-settings-section-head">
        <div>
          <h1 className="cy-settings-section-title">{t("intensity.studio.title")}</h1>
          <p className="cy-settings-section-desc">{t("intensity.studio.subtitle")}</p>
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
          <span>{t("intensity.studio.upgradeBackend")}</span>
        </div>
      )}

      {/* Card 1: Global Default Tiers */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">{t("intensity.studio.defaultsTitle")}</h2>
            <p className="cy-page-card-desc">{t("intensity.studio.defaultsDesc")}</p>
          </div>
        </div>

        {/* Quick Presets */}
        <div className="cy-intensity-presets-row">
          {INTENSITY_PRESETS.map((preset) => {
            const isActive =
              draftModel === preset.modelIntensity && draftPrecision === preset.taskPrecision;
            return (
              <button
                key={preset.id}
                disabled={busy || !supported}
                type="button"
                aria-pressed={isActive}
                aria-label={t(preset.labelKey)}
                aria-describedby={`preset-${preset.id}`}
                className={cn("cy-intensity-preset-card", isActive && "is-active")}
                onClick={() => {
                  setDraftModel(preset.modelIntensity);
                  setDraftPrecision(preset.taskPrecision);
                  setDefaultsSaved(false);
                }}
              >
                <span className="cy-intensity-preset-title">{t(preset.labelKey)}</span>
                <span className="cy-intensity-tip" role="tooltip" id={`preset-${preset.id}`}>{t(preset.descKey)}</span>
              </button>
            );
          })}
        </div>

        {/* Two clean 7-step sliders */}
        <IntensitySliders
          disabled={busy || !supported}
          modelIntensity={draftModel}
          taskPrecision={draftPrecision}
          onChangeModelIntensity={(next) => {
            setDraftModel(next);
            setDefaultsSaved(false);
          }}
          onChangeTaskPrecision={(next) => {
            setDraftPrecision(next);
            setDefaultsSaved(false);
          }}
        />

        <div className="cy-models-card-footer">
          {defaultsSaved && (
            <span className="cy-pill" data-tone="done" role="status">
              <IconCheck size={11} />
              {t("intensity.studio.defaultsSaved")}
            </span>
          )}
          <button
            type="button"
            className="cy-btn cy-btn-primary cy-btn-sm"
            disabled={!supported || stale || busy || !defaultsChanged}
            onClick={() => void handleSaveDefaults()}
          >
            <IconSave size={13} />
            <span>{t("intensity.studio.saveDefaults")}</span>
          </button>
        </div>
      </section>

      {developerMode && <>
      {/* Card 2: Prompt Directives Studio */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">{t("intensity.studio.promptStudioTitle")}</h2>
            <p className="cy-page-card-desc">{t("intensity.studio.promptStudioDesc")}</p>
          </div>
          <div className="cy-intensity-studio-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={studioTab === "model"}
              className={cn("cy-btn cy-btn-sm", studioTab === "model" ? "cy-btn-primary" : "cy-btn-ghost")}
              onClick={() => setStudioTab("model")}
            >
              {t("intensity.studio.tabModel")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={studioTab === "precision"}
              className={cn("cy-btn cy-btn-sm", studioTab === "precision" ? "cy-btn-primary" : "cy-btn-ghost")}
              onClick={() => setStudioTab("precision")}
            >
              {t("intensity.studio.tabPrecision")}
            </button>
          </div>
        </div>

        <div className="cy-intensity-tier-chips">
          {(studioTab === "model" ? MODEL_INTENSITY_LEVELS : TASK_PRECISION_LEVELS).map((lvl) => {
            const isSelected = activeTierId === lvl.value;
            const pending = promptDrafts[studioTab + "/" + lvl.value] != null;
            const overrides =
              studioTab === "model"
                ? settings.model_prompt_overrides
                : settings.precision_prompt_overrides;
            const isCustomized = Boolean(overrides?.[lvl.value]?.trim());
            return (
              <button
                key={lvl.value}
                aria-pressed={isSelected}
                disabled={savingPrompt}
                type="button"
                className={cn("cy-intensity-tier-chip", isSelected && "is-selected")}
                onClick={() => {
                  if (studioTab === "model") {
                    setSelectedModelTier(lvl.value as ModelIntensity);
                  } else {
                    setSelectedPrecisionTier(lvl.value as TaskPrecision);
                  }
                }}
              >
                <span className="cy-tabular">{lvl.level}/7</span>
                <span>{t(lvl.labelKey)}</span>
                {pending ? (
                  <span className="cy-settings-draft-dot" role="img" aria-label={t("settings.unsavedDraft")} />
                ) : isCustomized && (
                  <span className="cy-intensity-custom-dot" title={t("intensity.studio.customizedBadge")} />
                )}
              </button>
            );
          })}
        </div>

        <div className="cy-intensity-editor-wrap">
          <div className="cy-intensity-editor-head">
            <span className="cy-field-label">
              {t("intensity.studio.promptEditorLabel")} ·{" "}
              <code className="cy-mono">{activeTierId}</code>
            </span>
            <div className="cy-intensity-editor-badges">
              <span className="cy-pill" data-tone={activeOverridePrompt ? "active" : "idle"}>
                {activeOverridePrompt
                  ? t("intensity.studio.customizedBadge")
                  : t("intensity.studio.builtinBadge")}
              </span>
              <span className="cy-intensity-char-count cy-tabular">
                {t("intensity.studio.promptCharCount", { count: byteCount })}
              </span>
            </div>
          </div>

          <textarea
            className="cy-intensity-prompt-textarea cy-mono"
            rows={5}
            aria-label={t("intensity.studio.promptEditorLabel")}
            disabled={!supported || busy || !catalog}
            value={promptDraft}
            onChange={(e) => updatePrompt(e.target.value)}
          />

          <div className="cy-models-card-footer">
            {promptDrafts[draftKey] != null && (
              <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={busy}
                onClick={() => updatePrompt()}>
                {t("settings.resetEdits")}
              </button>
            )}
            {promptNotice && (
              <span className="cy-pill" data-tone="done" role="status">
                <IconCheck size={11} />
                {promptNotice}
              </span>
            )}
            {activeOverridePrompt && (
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm"
                disabled={!supported || stale || busy}
                onClick={() => void handleSavePrompt(true)}
              >
                {t("intensity.studio.resetPrompt")}
              </button>
            )}
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              disabled={!supported || stale || busy || !promptDirty}
              onClick={() => void handleSavePrompt()}
            >
              <IconSave size={13} />
              <span>{t("intensity.studio.savePrompt")}</span>
            </button>
          </div>
        </div>
      </section>

      {/* Card 3: Live Combined Policy Preview */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">{t("intensity.studio.previewTitle")}</h2>
            <p className="cy-page-card-desc">{t("intensity.studio.previewDesc")}</p>
          </div>
        </div>
        <pre className="cy-intensity-preview-code cy-mono">{combinedPreview}</pre>
      </section>

      </>}

      {/* Card 4: Model Cost Ladder Reference */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">{t("intensity.studio.catalogTitle")}</h2>
            <p className="cy-page-card-desc">{t("models.referenceHint", { date: PRICE_AS_OF })}</p>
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

        {sortedModels.length === 0 ? (
          <p className="cy-page-card-desc">{t("intensity.studio.catalogEmpty")}</p>
        ) : (
          <div className="cy-intensity-catalog-list">
            {sortedModels.map((model, idx) => {
              const { input_price, output_price, automatic } = effectivePrices(model.spec);
              const { auth } = model.spec;
              const efforts = [...new Set(model.spec.efforts.map(level =>
                level === "ultra" && /(?:^|\/)gpt-/i.test(model.spec.model) ? "max" : level
              ))];
              let priceText: string;
              if (input_price === 0 && output_price === 0) {
                priceText = t("intensity.studio.priceFree");
              } else if (typeof input_price === "number" || typeof output_price === "number") {
                priceText = t("intensity.studio.pricePair", {
                  input: input_price ?? "—",
                  output: output_price ?? "—",
                });
              } else if (auth === "chatgpt") {
                priceText = t("intensity.studio.priceSubscription");
              } else {
                priceText = t("intensity.studio.priceUnlisted");
              }
              return (
                <div key={model.id} className="cy-intensity-catalog-row">
                  <span className="cy-intensity-catalog-rank cy-tabular">#{idx + 1}</span>
                  <div className="cy-intensity-catalog-main">
                    <span className="cy-intensity-catalog-name">{modelLabel(model)}</span>
                    <span className="cy-intensity-catalog-slug cy-mono">{model.spec.model}</span>
                  </div>
                  <div className="cy-intensity-catalog-meta">
                    {automatic && <span className="cy-intensity-price-source">
                      {auth === "chatgpt" ? t("intensity.studio.priceSubscription") + " · " : ""}{t("models.referenceTag")}
                    </span>}
                    <span className="cy-pill cy-tabular">{priceText}</span>
                    {efforts.length > 0 && (
                      <span className="cy-intensity-catalog-efforts cy-mono">
                        {efforts.join(" / ")}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}
