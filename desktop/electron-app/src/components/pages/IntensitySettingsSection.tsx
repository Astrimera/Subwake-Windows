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
import {
  IconCheck,
  IconCpu,
  IconGauge,
  IconRefresh,
  IconSave,
  IconSliders,
  IconSparkles,
} from "../Icons";

export interface IntensitySettingsSectionProps {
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
  const { input_price, output_price } = model.spec;
  if (typeof input_price === "number" && typeof output_price === "number") {
    return input_price + output_price;
  }
  if (typeof input_price === "number") return input_price;
  if (typeof output_price === "number") return output_price;
  return null;
}

export function IntensitySettingsSection({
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
  const [promptDraft, setPromptDraft] = useState<string>("");
  const [savingPrompt, setSavingPrompt] = useState<boolean>(false);
  const [promptNotice, setPromptNotice] = useState<string>("");

  const syncFromSettings = useCallback((next: V1GlobalIntensitySettings) => {
    setSettings(next);
    setDraftModel(next.default_model_intensity);
    setDraftPrecision(next.default_task_precision);
  }, []);

  useEffect(() => {
    if (intensitySettings && intensitySettings.revision >= settings.revision) {
      syncFromSettings(intensitySettings);
    }
  }, [intensitySettings, settings.revision, syncFromSettings]);

  const loadSettings = useCallback(async () => {
    if (!supported) return;
    setLoading(true);
    try {
      const res = await v1Api.getIntensitySettings();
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

  useEffect(() => {
    setPromptDraft(activeOverridePrompt || activeBuiltinPrompt);
    setPromptNotice("");
  }, [activeBuiltinPrompt, activeOverridePrompt]);

  const defaultsChanged =
    draftModel !== settings.default_model_intensity ||
    draftPrecision !== settings.default_task_precision;

  const handleSaveDefaults = async () => {
    if (!supported) return;
    setSavingDefaults(true);
    setDefaultsSaved(false);
    try {
      const res = await v1Api.updateIntensitySettings({
        default_model_intensity: draftModel,
        default_task_precision: draftPrecision,
      });
      syncFromSettings(res.settings);
      setCatalog(res.catalog);
      onIntensitySettingsSaved?.(res.settings);
      setDefaultsSaved(true);
      onNotify?.(t("intensity.studio.defaultsSaved"), "success");
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setSavingDefaults(false);
    }
  };

  const handleSavePrompt = async () => {
    if (!supported) return;
    setSavingPrompt(true);
    setPromptNotice("");
    try {
      const trimmed = promptDraft.trim();
      const isBuiltin = !trimmed || trimmed === activeBuiltinPrompt.trim();
      if (studioTab === "model") {
        const nextMap = { ...(settings.model_prompt_overrides || {}) };
        if (isBuiltin) {
          delete nextMap[activeTierId];
        } else {
          nextMap[activeTierId] = trimmed;
        }
        const res = await v1Api.updateIntensitySettings({
          model_prompt_overrides: nextMap,
        });
        syncFromSettings(res.settings);
        setCatalog(res.catalog);
        onIntensitySettingsSaved?.(res.settings);
      } else {
        const nextMap = { ...(settings.precision_prompt_overrides || {}) };
        if (isBuiltin) {
          delete nextMap[activeTierId];
        } else {
          nextMap[activeTierId] = trimmed;
        }
        const res = await v1Api.updateIntensitySettings({
          precision_prompt_overrides: nextMap,
        });
        syncFromSettings(res.settings);
        setCatalog(res.catalog);
        onIntensitySettingsSaved?.(res.settings);
      }
      const msg = isBuiltin
        ? t("intensity.studio.promptReset")
        : t("intensity.studio.promptSaved");
      setPromptNotice(msg);
      onNotify?.(msg, "success");
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setSavingPrompt(false);
    }
  };

  const handleResetPrompt = async () => {
    if (!supported) return;
    setSavingPrompt(true);
    setPromptNotice("");
    try {
      if (studioTab === "model") {
        const nextMap = { ...(settings.model_prompt_overrides || {}) };
        delete nextMap[activeTierId];
        const res = await v1Api.updateIntensitySettings({
          model_prompt_overrides: nextMap,
        });
        syncFromSettings(res.settings);
        setCatalog(res.catalog);
        onIntensitySettingsSaved?.(res.settings);
      } else {
        const nextMap = { ...(settings.precision_prompt_overrides || {}) };
        delete nextMap[activeTierId];
        const res = await v1Api.updateIntensitySettings({
          precision_prompt_overrides: nextMap,
        });
        syncFromSettings(res.settings);
        setCatalog(res.catalog);
        onIntensitySettingsSaved?.(res.settings);
      }
      setPromptDraft(activeBuiltinPrompt);
      setPromptNotice(t("intensity.studio.promptReset"));
      onNotify?.(t("intensity.studio.promptReset"), "success");
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : String(error), "error");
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

  const promptDirty = promptDraft.trim() !== (activeOverridePrompt || activeBuiltinPrompt).trim();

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
            disabled={loading}
            onClick={() => void loadSettings()}
          >
            <IconRefresh size={13} className={cn(loading && "cy-spin")} />
            <span>{t("common.refresh")}</span>
          </button>
        )}
      </div>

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
          <span className="cy-pill" data-tone="active">
            <IconSparkles size={11} />
            {t("intensity.promptDrivenBadge")}
          </span>
        </div>

        {/* Quick Presets */}
        <div className="cy-intensity-presets-row">
          {INTENSITY_PRESETS.map((preset) => {
            const isActive =
              draftModel === preset.modelIntensity && draftPrecision === preset.taskPrecision;
            return (
              <button
                key={preset.id}
                type="button"
                className={cn("cy-intensity-preset-card", isActive && "is-active")}
                onClick={() => {
                  setDraftModel(preset.modelIntensity);
                  setDraftPrecision(preset.taskPrecision);
                  setDefaultsSaved(false);
                }}
              >
                <span className="cy-intensity-preset-title">{t(preset.labelKey)}</span>
                <span className="cy-intensity-preset-desc">{t(preset.descKey)}</span>
              </button>
            );
          })}
        </div>

        {/* Two independent 7-tier ladders */}
        <div className="cy-intensity-studio-ladders">
          <div className="cy-intensity-ladder">
            <div className="cy-intensity-ladder-head">
              <span className="cy-intensity-ladder-title">
                <IconCpu size={14} />
                {t("intensity.modelSection")}
              </span>
              <span className="cy-intensity-ladder-hint">{t("intensity.modelScaleHint")}</span>
            </div>
            <div className="cy-intensity-ladder-list" role="radiogroup" aria-label={t("intensity.modelSection")}>
              {MODEL_INTENSITY_LEVELS.map((lvl) => {
                const selected = draftModel === lvl.value;
                return (
                  <button
                    key={lvl.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={cn("cy-intensity-ladder-item", selected && "is-selected")}
                    onClick={() => {
                      setDraftModel(lvl.value);
                      setDefaultsSaved(false);
                    }}
                  >
                    <div className="cy-intensity-ladder-item-top">
                      <span className="cy-intensity-ladder-name">
                        <span className="cy-intensity-tier-num cy-tabular">{lvl.level}</span>
                        {t(lvl.labelKey)}
                      </span>
                      <span className="cy-intensity-bars cy-intensity-bars-7 is-model" aria-hidden="true">
                        {Array.from({ length: 7 }, (_, i) => (
                          <span
                            key={i}
                            className={cn("cy-intensity-bar", i < lvl.level && "is-filled")}
                          />
                        ))}
                      </span>
                    </div>
                    <span className="cy-intensity-ladder-desc">{t(lvl.descKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="cy-intensity-ladder">
            <div className="cy-intensity-ladder-head">
              <span className="cy-intensity-ladder-title">
                <IconGauge size={14} />
                {t("intensity.precisionSection")}
              </span>
              <span className="cy-intensity-ladder-hint">{t("intensity.precisionScaleHint")}</span>
            </div>
            <div className="cy-intensity-ladder-list" role="radiogroup" aria-label={t("intensity.precisionSection")}>
              {TASK_PRECISION_LEVELS.map((lvl) => {
                const selected = draftPrecision === lvl.value;
                return (
                  <button
                    key={lvl.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={cn("cy-intensity-ladder-item", selected && "is-selected")}
                    onClick={() => {
                      setDraftPrecision(lvl.value);
                      setDefaultsSaved(false);
                    }}
                  >
                    <div className="cy-intensity-ladder-item-top">
                      <span className="cy-intensity-ladder-name">
                        <span className="cy-intensity-tier-num cy-tabular">{lvl.level}</span>
                        {t(lvl.labelKey)}
                      </span>
                      <span className="cy-intensity-bars cy-intensity-bars-7 is-precision" aria-hidden="true">
                        {Array.from({ length: 7 }, (_, i) => (
                          <span
                            key={i}
                            className={cn("cy-intensity-bar", i < lvl.level && "is-filled")}
                          />
                        ))}
                      </span>
                    </div>
                    <span className="cy-intensity-ladder-desc">{t(lvl.descKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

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
            disabled={!supported || savingDefaults || !defaultsChanged}
            onClick={() => void handleSaveDefaults()}
          >
            <IconSave size={13} />
            <span>{t("intensity.studio.saveDefaults")}</span>
          </button>
        </div>
      </section>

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
            const overrides =
              studioTab === "model"
                ? settings.model_prompt_overrides
                : settings.precision_prompt_overrides;
            const isCustomized = Boolean(overrides?.[lvl.value]?.trim());
            return (
              <button
                key={lvl.value}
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
                {isCustomized && (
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
                {t("intensity.studio.promptCharCount", { count: promptDraft.length })}
              </span>
            </div>
          </div>

          <textarea
            className="cy-intensity-prompt-textarea cy-mono"
            rows={5}
            maxLength={4000}
            disabled={!supported || savingPrompt}
            value={promptDraft}
            onChange={(e) => {
              setPromptDraft(e.target.value);
              setPromptNotice("");
            }}
          />

          <div className="cy-models-card-footer">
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
                disabled={!supported || savingPrompt}
                onClick={() => void handleResetPrompt()}
              >
                {t("intensity.studio.resetPrompt")}
              </button>
            )}
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              disabled={!supported || savingPrompt || !promptDirty}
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

      {/* Card 4: Model Cost Ladder Reference */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">{t("intensity.studio.catalogTitle")}</h2>
            <p className="cy-page-card-desc">{t("intensity.studio.catalogDesc")}</p>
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
              const { input_price, output_price, auth, efforts } = model.spec;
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
                    <span className="cy-intensity-catalog-name">{model.spec.name}</span>
                    <span className="cy-intensity-catalog-slug cy-mono">{model.spec.model}</span>
                  </div>
                  <div className="cy-intensity-catalog-meta">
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
