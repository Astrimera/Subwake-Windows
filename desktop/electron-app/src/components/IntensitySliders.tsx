import React from "react";
import type { ModelIntensity, TaskPrecision } from "../types/protocol";
import { useI18n } from "../i18n";
import {
  MODEL_INTENSITY_LEVELS,
  TASK_PRECISION_LEVELS,
  getModelIntensityMeta,
  getTaskPrecisionMeta,
} from "../lib/intensity";
import { cn } from "../lib/format";
import { IconCpu, IconGauge } from "./Icons";

export interface IntensitySlidersProps {
  modelIntensity: ModelIntensity;
  taskPrecision: TaskPrecision;
  onChangeModelIntensity: (next: ModelIntensity) => void;
  onChangeTaskPrecision: (next: TaskPrecision) => void;
  disabled?: boolean;
  compact?: boolean;
}

export function IntensitySliders({
  modelIntensity,
  taskPrecision,
  onChangeModelIntensity,
  onChangeTaskPrecision,
  disabled = false,
  compact = false,
}: IntensitySlidersProps) {
  const { t } = useI18n();
  const activeModel = getModelIntensityMeta(modelIntensity);
  const activePrecision = getTaskPrecisionMeta(taskPrecision);

  const modelPct = ((activeModel.level - 1) / (MODEL_INTENSITY_LEVELS.length - 1)) * 100;
  const precisionPct =
    ((activePrecision.level - 1) / (TASK_PRECISION_LEVELS.length - 1)) * 100;

  return (
    <div className={cn("cy-intensity-sliders", compact && "is-compact")}>
      {/* Slider 1: Model Intensity */}
      <div className="cy-intensity-slider-card is-model">
        <div className="cy-intensity-slider-head">
          <div className="cy-intensity-slider-label-group">
            <span className="cy-intensity-slider-icon is-model" aria-hidden="true">
              <IconCpu size={13} />
            </span>
            <span className="cy-intensity-slider-title">{t("intensity.modelSection")}</span>
          </div>
          <span className="cy-intensity-level-pill is-model">
            <span className="cy-intensity-level-num cy-tabular">
              {activeModel.level}/{MODEL_INTENSITY_LEVELS.length}
            </span>
            <span className="cy-intensity-level-name">{t(activeModel.labelKey)}</span>
          </span>
        </div>

        <p className="cy-intensity-slider-desc">
          <span className="cy-intensity-slider-short">{t(activeModel.shortDescKey)}</span>
          <span className="cy-intensity-slider-sep" aria-hidden="true">
            ·
          </span>
          <span>{t(activeModel.descKey)}</span>
        </p>

        <div className="cy-intensity-range-wrap">
          <input
            type="range"
            min={1}
            max={MODEL_INTENSITY_LEVELS.length}
            step={1}
            disabled={disabled}
            value={activeModel.level}
            className="cy-intensity-range is-model"
            style={{ "--slider-pct": `${modelPct}%` } as React.CSSProperties}
            aria-label={t("intensity.modelSection")}
            aria-valuetext={`${activeModel.level}/${MODEL_INTENSITY_LEVELS.length} ${t(activeModel.labelKey)}`}
            onChange={(e) => {
              const idx = Math.max(
                0,
                Math.min(MODEL_INTENSITY_LEVELS.length - 1, Number(e.target.value) - 1)
              );
              onChangeModelIntensity(MODEL_INTENSITY_LEVELS[idx].value);
            }}
          />
          <div className="cy-intensity-ticks" role="group" aria-label={t("intensity.modelSection")}>
            {MODEL_INTENSITY_LEVELS.map((lvl) => {
              const isSelected = lvl.value === activeModel.value;
              const isPassed = lvl.level <= activeModel.level;
              return (
                <button
                  key={lvl.value}
                  type="button"
                  disabled={disabled}
                  className={cn(
                    "cy-intensity-tick is-model",
                    isPassed && "is-passed",
                    isSelected && "is-selected"
                  )}
                  title={`${lvl.level}/7 ${t(lvl.labelKey)} — ${t(lvl.shortDescKey)}`}
                  onClick={() => onChangeModelIntensity(lvl.value)}
                >
                  <span className="cy-intensity-tick-dot" aria-hidden="true" />
                  <span className="cy-intensity-tick-label">{t(lvl.labelKey)}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Slider 2: Task Precision */}
      <div className="cy-intensity-slider-card is-precision">
        <div className="cy-intensity-slider-head">
          <div className="cy-intensity-slider-label-group">
            <span className="cy-intensity-slider-icon is-precision" aria-hidden="true">
              <IconGauge size={13} />
            </span>
            <span className="cy-intensity-slider-title">{t("intensity.precisionSection")}</span>
          </div>
          <span className="cy-intensity-level-pill is-precision">
            <span className="cy-intensity-level-num cy-tabular">
              {activePrecision.level}/{TASK_PRECISION_LEVELS.length}
            </span>
            <span className="cy-intensity-level-name">{t(activePrecision.labelKey)}</span>
          </span>
        </div>

        <p className="cy-intensity-slider-desc">
          <span className="cy-intensity-slider-short">{t(activePrecision.shortDescKey)}</span>
          <span className="cy-intensity-slider-sep" aria-hidden="true">
            ·
          </span>
          <span>{t(activePrecision.descKey)}</span>
        </p>

        <div className="cy-intensity-range-wrap">
          <input
            type="range"
            min={1}
            max={TASK_PRECISION_LEVELS.length}
            step={1}
            disabled={disabled}
            value={activePrecision.level}
            className="cy-intensity-range is-precision"
            style={{ "--slider-pct": `${precisionPct}%` } as React.CSSProperties}
            aria-label={t("intensity.precisionSection")}
            aria-valuetext={`${activePrecision.level}/${TASK_PRECISION_LEVELS.length} ${t(activePrecision.labelKey)}`}
            onChange={(e) => {
              const idx = Math.max(
                0,
                Math.min(TASK_PRECISION_LEVELS.length - 1, Number(e.target.value) - 1)
              );
              onChangeTaskPrecision(TASK_PRECISION_LEVELS[idx].value);
            }}
          />
          <div
            className="cy-intensity-ticks"
            role="group"
            aria-label={t("intensity.precisionSection")}
          >
            {TASK_PRECISION_LEVELS.map((lvl) => {
              const isSelected = lvl.value === activePrecision.value;
              const isPassed = lvl.level <= activePrecision.level;
              return (
                <button
                  key={lvl.value}
                  type="button"
                  disabled={disabled}
                  className={cn(
                    "cy-intensity-tick is-precision",
                    isPassed && "is-passed",
                    isSelected && "is-selected"
                  )}
                  title={`${lvl.level}/7 ${t(lvl.labelKey)} — ${t(lvl.shortDescKey)}`}
                  onClick={() => onChangeTaskPrecision(lvl.value)}
                >
                  <span className="cy-intensity-tick-dot" aria-hidden="true" />
                  <span className="cy-intensity-tick-label">{t(lvl.labelKey)}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
