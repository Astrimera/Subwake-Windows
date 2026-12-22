/**
 * The seven reasoning levels exposed by Subwake for imported API models.
 * `none` remains available as an explicit opt-out in the model editor, but it
 * is not part of the default seven-level capability set.
 */
export const DEFAULT_REASONING_EFFORTS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

const EFFORT_ORDER = ["none", ...DEFAULT_REASONING_EFFORTS] as const;

const EFFORT_ALIASES: Record<string, string> = {
  off: "none",
  disabled: "none",
  "no-reasoning": "none",
  no_reasoning: "none",
  very_low: "minimal",
  "very-low": "minimal",
  min: "minimal",
  normal: "medium",
  standard: "medium",
  balanced: "medium",
  very_high: "xhigh",
  "very-high": "xhigh",
  extra_high: "xhigh",
  "extra-high": "xhigh",
  maximum: "max",
  extreme: "ultra",
};

function normalizeEffort(value: unknown): string {
  if (typeof value !== "string") return "";
  const raw = value.trim();
  if (!raw) return "";
  const key = raw.toLowerCase();
  if (EFFORT_ALIASES[key]) return EFFORT_ALIASES[key];
  if (EFFORT_ORDER.includes(key as (typeof EFFORT_ORDER)[number])) return key;
  return raw;
}

/**
 * Normalize advertised effort names while retaining provider-specific names.
 * Unknown or missing metadata falls back to all seven standard levels so an
 * imported model is usable immediately. Callers that edit an existing model
 * should pass the saved array directly when an empty array is intentional.
 */
export function normalizeImportedReasoningEfforts(
  value: readonly unknown[] | null | undefined,
): string[] {
  const normalized = Array.isArray(value)
    ? value.map(normalizeEffort).filter(Boolean)
    : [];
  if (normalized.length === 0) return [...DEFAULT_REASONING_EFFORTS];

  const unique = [...new Set(normalized)];
  const ordered: string[] = [];
  for (const level of EFFORT_ORDER) {
    if (unique.includes(level)) ordered.push(level);
  }
  for (const level of unique) {
    if (!ordered.includes(level)) ordered.push(level);
  }
  return ordered;
}

