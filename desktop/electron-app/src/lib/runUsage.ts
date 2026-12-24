import type { RunTokenCounts, RunUsage, TaskCacheGuard } from "../types/protocol";

export type UsageScope = "total" | "direct" | "workers" | "last";

export function usageScopes(usage: RunUsage): UsageScope[] {
  if (usage.worker_runs > 0) return ["total", "direct", "workers"];
  return usage.direct.requests > 1 ? ["total", "last"] : ["total"];
}

// Keep the selection tied to a run even when another worker overtakes it.
// The provider may omit cache data, so rank by measured input, never cost.
export function workerOptions(usage: RunUsage) {
  return [...(usage.worker_details ?? [])].sort((a, b) =>
    b.counts.input - a.counts.input || a.seq - b.seq);
}

// Missing cache telemetry is neither a hit nor a miss. Compute the weighted
// ratio from observed input, including reported zeros and excluding unknowns.
export function cacheBreakdown(counts: RunTokenCounts) {
  const measured = Math.max(0, Math.min(counts.measured_input, counts.input));
  const cached = Math.max(0, Math.min(counts.cached, measured));
  return {
    cached,
    uncached: measured - cached,
    unknown: counts.input - measured,
    rate: measured ? cached / measured : null,
    partial: counts.partial || counts.missing_input > 0 || counts.missing_output > 0,
  };
}

// A rate just below the threshold must not round up to the threshold on a pause card.
export function guardHitRate(guard: TaskCacheGuard, locale: string) {
  if (!guard.measured_input) return "—";
  const hundredths = Math.floor(guard.cached * 10_000 / guard.measured_input);
  return (hundredths / 10_000).toLocaleString(locale, { style: "percent", maximumFractionDigits: 2 });
}
