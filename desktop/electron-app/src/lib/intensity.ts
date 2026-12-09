import type {
  ModelIntensity,
  TaskIntensity,
  TaskPrecision,
  V1GlobalIntensitySettings,
} from "../types/protocol";

export interface ModelIntensityMeta {
  value: ModelIntensity;
  level: number;
  labelKey: string;
  shortDescKey: string;
  descKey: string;
  costTagKey: string;
}

export interface TaskPrecisionMeta {
  value: TaskPrecision;
  level: number;
  labelKey: string;
  shortDescKey: string;
  descKey: string;
  modeTagKey: string;
}

export interface IntensityPreset {
  id: string;
  labelKey: string;
  descKey: string;
  modelIntensity: ModelIntensity;
  taskPrecision: TaskPrecision;
}

export const MODEL_INTENSITY_LEVELS: readonly ModelIntensityMeta[] = [
  {
    value: "ultra_low",
    level: 1,
    labelKey: "intensity.model.ultra_low",
    shortDescKey: "intensity.model.ultra_lowShort",
    descKey: "intensity.model.ultra_lowDesc",
    costTagKey: "intensity.model.costLowest",
  },
  {
    value: "low",
    level: 2,
    labelKey: "intensity.model.low",
    shortDescKey: "intensity.model.lowShort",
    descKey: "intensity.model.lowDesc",
    costTagKey: "intensity.model.costLow",
  },
  {
    value: "value",
    level: 3,
    labelKey: "intensity.model.value",
    shortDescKey: "intensity.model.valueShort",
    descKey: "intensity.model.valueDesc",
    costTagKey: "intensity.model.costValue",
  },
  {
    value: "balanced",
    level: 4,
    labelKey: "intensity.model.balanced",
    shortDescKey: "intensity.model.balancedShort",
    descKey: "intensity.model.balancedDesc",
    costTagKey: "intensity.model.costBalanced",
  },
  {
    value: "strong",
    level: 5,
    labelKey: "intensity.model.strong",
    shortDescKey: "intensity.model.strongShort",
    descKey: "intensity.model.strongDesc",
    costTagKey: "intensity.model.costStrong",
  },
  {
    value: "flagship",
    level: 6,
    labelKey: "intensity.model.flagship",
    shortDescKey: "intensity.model.flagshipShort",
    descKey: "intensity.model.flagshipDesc",
    costTagKey: "intensity.model.costFlagship",
  },
  {
    value: "max",
    level: 7,
    labelKey: "intensity.model.max",
    shortDescKey: "intensity.model.maxShort",
    descKey: "intensity.model.maxDesc",
    costTagKey: "intensity.model.costPeak",
  },
] as const;

export const TASK_PRECISION_LEVELS: readonly TaskPrecisionMeta[] = [
  {
    value: "rapid",
    level: 1,
    labelKey: "intensity.precision.rapid",
    shortDescKey: "intensity.precision.rapidShort",
    descKey: "intensity.precision.rapidDesc",
    modeTagKey: "intensity.precision.tagRapid",
  },
  {
    value: "quick",
    level: 2,
    labelKey: "intensity.precision.quick",
    shortDescKey: "intensity.precision.quickShort",
    descKey: "intensity.precision.quickDesc",
    modeTagKey: "intensity.precision.tagQuick",
  },
  {
    value: "standard",
    level: 3,
    labelKey: "intensity.precision.standard",
    shortDescKey: "intensity.precision.standardShort",
    descKey: "intensity.precision.standardDesc",
    modeTagKey: "intensity.precision.tagStandard",
  },
  {
    value: "thorough",
    level: 4,
    labelKey: "intensity.precision.thorough",
    shortDescKey: "intensity.precision.thoroughShort",
    descKey: "intensity.precision.thoroughDesc",
    modeTagKey: "intensity.precision.tagThorough",
  },
  {
    value: "meticulous",
    level: 5,
    labelKey: "intensity.precision.meticulous",
    shortDescKey: "intensity.precision.meticulousShort",
    descKey: "intensity.precision.meticulousDesc",
    modeTagKey: "intensity.precision.tagMeticulous",
  },
  {
    value: "proactive",
    level: 6,
    labelKey: "intensity.precision.proactive",
    shortDescKey: "intensity.precision.proactiveShort",
    descKey: "intensity.precision.proactiveDesc",
    modeTagKey: "intensity.precision.tagProactive",
  },
  {
    value: "obsessive",
    level: 7,
    labelKey: "intensity.precision.obsessive",
    shortDescKey: "intensity.precision.obsessiveShort",
    descKey: "intensity.precision.obsessiveDesc",
    modeTagKey: "intensity.precision.tagObsessive",
  },
] as const;

export const INTENSITY_PRESETS: readonly IntensityPreset[] = [
  {
    id: "speed_budget",
    labelKey: "intensity.presets.speedBudget",
    descKey: "intensity.presets.speedBudgetDesc",
    modelIntensity: "ultra_low",
    taskPrecision: "rapid",
  },
  {
    id: "daily_balanced",
    labelKey: "intensity.presets.dailyBalanced",
    descKey: "intensity.presets.dailyBalancedDesc",
    modelIntensity: "balanced",
    taskPrecision: "standard",
  },
  {
    id: "rigorous_craft",
    labelKey: "intensity.presets.rigorousCraft",
    descKey: "intensity.presets.rigorousCraftDesc",
    modelIntensity: "strong",
    taskPrecision: "meticulous",
  },
  {
    id: "ultimate_iteration",
    labelKey: "intensity.presets.ultimateIteration",
    descKey: "intensity.presets.ultimateIterationDesc",
    modelIntensity: "max",
    taskPrecision: "obsessive",
  },
] as const;

export const DEFAULT_MODEL_INTENSITY: ModelIntensity = "balanced";
export const DEFAULT_TASK_PRECISION: TaskPrecision = "standard";

const VALID_MODEL_INTENSITIES = new Set<ModelIntensity>(
  MODEL_INTENSITY_LEVELS.map((entry) => entry.value)
);
const VALID_TASK_PRECISIONS = new Set<TaskPrecision>(
  TASK_PRECISION_LEVELS.map((entry) => entry.value)
);

export function normalizeModelIntensity(
  raw?: string | null,
  fallback: ModelIntensity = DEFAULT_MODEL_INTENSITY
): ModelIntensity {
  if (raw) {
    const norm = raw.trim().toLowerCase() as ModelIntensity;
    if (VALID_MODEL_INTENSITIES.has(norm)) return norm;
  }
  return fallback;
}

export function normalizeTaskPrecision(
  raw?: string | null,
  fallback: TaskPrecision = DEFAULT_TASK_PRECISION
): TaskPrecision {
  if (raw) {
    const norm = raw.trim().toLowerCase() as TaskPrecision;
    if (VALID_TASK_PRECISIONS.has(norm)) return norm;
  }
  return fallback;
}

export function legacyIntensityToPair(
  raw?: TaskIntensity | string | null
): { modelIntensity: ModelIntensity; taskPrecision: TaskPrecision } | null {
  switch (raw?.trim().toLowerCase()) {
    case "light":
      return { modelIntensity: "low", taskPrecision: "rapid" };
    case "basic":
      return { modelIntensity: "value", taskPrecision: "quick" };
    case "standard":
      return { modelIntensity: "balanced", taskPrecision: "standard" };
    case "deep":
      return { modelIntensity: "strong", taskPrecision: "thorough" };
    case "very_high":
      return { modelIntensity: "flagship", taskPrecision: "proactive" };
    case "extreme":
      return { modelIntensity: "max", taskPrecision: "obsessive" };
    default:
      return null;
  }
}

export function pairToLegacyIntensity(
  modelIntensity: ModelIntensity,
  taskPrecision: TaskPrecision
): TaskIntensity {
  const m = getModelIntensityMeta(modelIntensity).level;
  const p = getTaskPrecisionMeta(taskPrecision).level;
  const avg = (m + p) / 2;
  if (avg <= 1.5) return "light";
  if (avg <= 2.5) return "basic";
  if (avg <= 3.75) return "standard";
  if (avg <= 4.75) return "deep";
  if (avg <= 5.75) return "very_high";
  return "extreme";
}

export function resolveChatIntensityPair(
  settings?: {
    model_intensity?: ModelIntensity | string | null;
    task_precision?: TaskPrecision | string | null;
    task_intensity?: TaskIntensity | string | null;
  } | null,
  globalDefaults?: V1GlobalIntensitySettings | null
): { modelIntensity: ModelIntensity; taskPrecision: TaskPrecision } {
  const defaultModel = normalizeModelIntensity(globalDefaults?.default_model_intensity);
  const defaultPrecision = normalizeTaskPrecision(globalDefaults?.default_task_precision);
  const legacy = legacyIntensityToPair(settings?.task_intensity);

  const explicitModel =
    settings?.model_intensity &&
    VALID_MODEL_INTENSITIES.has(settings.model_intensity.trim().toLowerCase() as ModelIntensity)
      ? (settings.model_intensity.trim().toLowerCase() as ModelIntensity)
      : null;
  const explicitPrecision =
    settings?.task_precision &&
    VALID_TASK_PRECISIONS.has(settings.task_precision.trim().toLowerCase() as TaskPrecision)
      ? (settings.task_precision.trim().toLowerCase() as TaskPrecision)
      : null;

  return {
    modelIntensity: explicitModel ?? legacy?.modelIntensity ?? defaultModel,
    taskPrecision: explicitPrecision ?? legacy?.taskPrecision ?? defaultPrecision,
  };
}

export function getModelIntensityMeta(value?: ModelIntensity | string | null): ModelIntensityMeta {
  const norm = normalizeModelIntensity(value);
  return MODEL_INTENSITY_LEVELS.find((entry) => entry.value === norm) || MODEL_INTENSITY_LEVELS[3];
}

export function getTaskPrecisionMeta(value?: TaskPrecision | string | null): TaskPrecisionMeta {
  const norm = normalizeTaskPrecision(value);
  return TASK_PRECISION_LEVELS.find((entry) => entry.value === norm) || TASK_PRECISION_LEVELS[2];
}
