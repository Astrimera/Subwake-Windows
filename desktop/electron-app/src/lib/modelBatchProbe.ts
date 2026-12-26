import type { V1Model } from "../types/protocol";

type ProbeRow = Pick<V1Model, "id" | "last_probe">;
export interface ModelProbeIssue {
  message: string;
  receivedAt: number;
}

// Both editors probe the same local backend. A subsequent check in the other
// editor supersedes our transient error, even if that check also failed.
export function isSupersededProbe(err: unknown): boolean {
  // This is the store's exact "lost ticket" conflict. IPC keeps the message,
  // but drops the HTTP status. Never suppress other conflicts or provider errors.
  return formatBatchProbeError(err) === "a newer model connection test was started";
}

export function currentProbeError(row: ProbeRow, issue?: ModelProbeIssue) {
  if (!issue || (row.last_probe && row.last_probe.checked_at > issue.receivedAt)) {
    return undefined;
  }
  return issue.message;
}

export function batchApplies(progress: BatchModelProbeProgress, rows: readonly ProbeRow[]) {
  if (progress.superseded) return false;
  const finished = progress.finished;
  if (!finished) return true;
  return rows.length === finished.size && rows.every((row) => {
    const receivedAt = finished.get(row.id);
    return receivedAt !== undefined && (!row.last_probe || row.last_probe.checked_at <= receivedAt);
  });
}

export interface BatchModelProbeOutcome {
  modelId: string;
  ok: boolean;
  error?: string;
  durationMs: number;
}

export interface BatchModelProbeProgress {
  total: number;
  completed: number;
  passed: number;
  failed: number;
  activeIds: string[];
  cancelled: boolean;
  finished?: ReadonlyMap<string, number>;
  superseded?: boolean;
}

export interface BatchModelProbeResult extends BatchModelProbeProgress {
  outcomes: BatchModelProbeOutcome[];
}

export interface RunBatchModelProbeOptions {
  modelIds: readonly string[];
  probe: (modelId: string) => Promise<unknown>;
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (
    progress: BatchModelProbeProgress,
    latest?: BatchModelProbeOutcome
  ) => void;
}

export function formatBatchProbeError(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object" && "message" in err) {
    const msg = String((err as { message?: unknown }).message ?? "").trim();
    if (msg) return msg;
  }
  return "Connection test failed";
}

/**
 * Probes multiple registered models with bounded concurrency so large catalogs
 * finish quickly without overwhelming upstream provider rate limits.
 * Emits incremental progress as each model starts and settles, and stops
 * dispatching queued models cleanly when `signal` is aborted.
 */
export async function runBatchModelProbe(
  options: RunBatchModelProbeOptions
): Promise<BatchModelProbeResult> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of options.modelIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }

  const total = uniqueIds.length;
  const finished = new Map(uniqueIds.map((id) => [id, Date.now()] as const));
  const active = new Set<string>();
  const outcomes: BatchModelProbeOutcome[] = [];
  let completed = 0;
  let passed = 0;
  let failed = 0;
  let superseded = false;

  const snapshot = (): BatchModelProbeProgress => ({
    total,
    completed,
    passed,
    failed,
    activeIds: Array.from(active),
    cancelled: Boolean(options.signal?.aborted),
    ...(superseded ? { superseded: true } : {}),
  });

  if (total === 0) {
    return { ...snapshot(), outcomes, finished };
  }

  const concurrency = Math.max(
    1,
    Math.min(6, Math.floor(options.concurrency ?? 3), total)
  );

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      if (options.signal?.aborted) return;
      const idx = cursor++;
      if (idx >= total) return;
      const modelId = uniqueIds[idx];
      active.add(modelId);
      options.onProgress?.(snapshot());

      const startedAt = Date.now();
      let outcome: BatchModelProbeOutcome | undefined;
      try {
        await options.probe(modelId);
        outcome = {
          modelId,
          ok: true,
          durationMs: Math.max(0, Date.now() - startedAt),
        };
        passed += 1;
      } catch (err) {
        if (isSupersededProbe(err)) {
          // Keep processing unrelated models, but this batch can no longer
          // describe the entire catalog. Don't count an obsolete check as failed.
          superseded = true;
        } else {
          outcome = {
            modelId,
            ok: false,
            error: formatBatchProbeError(err),
            durationMs: Math.max(0, Date.now() - startedAt),
          };
          failed += 1;
        }
      } finally {
        active.delete(modelId);
      }
      if (!outcome) {
        options.onProgress?.(snapshot());
        continue;
      }

      completed += 1;
      finished.set(modelId, Date.now());
      outcomes.push(outcome);
      options.onProgress?.(snapshot(), outcome);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return { ...snapshot(), outcomes, finished };
}
