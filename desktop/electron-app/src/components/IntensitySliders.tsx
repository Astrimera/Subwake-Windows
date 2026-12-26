import React, { useId } from "react";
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

  const tipId = useId();

  function slider(
    kind: "model" | "precision", title: string,
    active: typeof activeModel | typeof activePrecision, count: number,
    select: (index: number) => void,
  ) {
    const label = t(active.labelKey);
    const id = tipId + kind;
    const pct = (active.level - 1) / (count - 1);
    return (
      <div className={cn("cy-intensity-slider-card", "is-" + kind)}>
        <div className="cy-intensity-slider-head">
          <div className="cy-intensity-slider-label-group">
            <span className={cn("cy-intensity-slider-icon", "is-" + kind)} aria-hidden="true">
              {kind === "model" ? <IconCpu size={13} /> : <IconGauge size={13} />}
            </span>
            <span className="cy-intensity-slider-title">{title}</span>
          </div>
          <span className="cy-intensity-level-num cy-tabular" aria-hidden="true">{active.level}/{count}</span>
        </div>
        <div className="cy-intensity-range-wrap" style={{ "--slider-pct": (pct * 100) + "%" } as React.CSSProperties}>
          <div className="cy-intensity-current" aria-hidden="true">
            <span className={cn("cy-intensity-level-pill", "is-" + kind)}
              style={{ transform: "translateX(-" + (pct * 100) + "%)" }}>{label}</span>
          </div>
          <input type="range" min={1} max={count} step={1} disabled={disabled}
            value={active.level} className={cn("cy-intensity-range", "is-" + kind)}
            aria-label={title} aria-describedby={id} aria-valuetext={active.level + "/" + count + " " + label}
            onChange={(event) => select(Math.max(0, Math.min(count - 1, event.currentTarget.valueAsNumber - 1)))}
          />
        </div>
        <span className="cy-intensity-tip" id={id} role="tooltip">
          {t(active.shortDescKey)} · {t(active.descKey)}
        </span>
      </div>
    );
  }

  return (
    <div className={cn("cy-intensity-sliders", compact && "is-compact")}>
      {slider("model", t("intensity.modelSection"), activeModel, MODEL_INTENSITY_LEVELS.length,
        (index) => onChangeModelIntensity(MODEL_INTENSITY_LEVELS[index].value))}
      {slider("precision", t("intensity.precisionSection"), activePrecision, TASK_PRECISION_LEVELS.length,
        (index) => onChangeTaskPrecision(TASK_PRECISION_LEVELS[index].value))}
    </div>
  );
}
