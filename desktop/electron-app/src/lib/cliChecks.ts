import type { V1AcpWorker, V1CachedCliProbe, V1CliProbeResult } from "../types/protocol";

/** A successful test belongs to a particular executable and configuration. */
export function currentCliChecks(workers: V1AcpWorker[], results: Record<string, V1CachedCliProbe>) {
  const valid: Record<string, V1CliProbeResult> = {};
  for (const worker of workers) {
    const probe = results[worker.id];
    if (probe && (probe.worker_updated_at == null || probe.worker_updated_at === worker.updated_at)) {
      valid[worker.id] = probe;
    }
  }
  return valid;
}

/** Limit version checks to the explicit selection, never a global discovery scan. */
export async function checkSelectedWorkers(workers: V1AcpWorker[],
  check: (worker: V1AcpWorker) => Promise<boolean>, cancelled: () => boolean) {
  const pending = new Map(workers.filter(w => w.enabled).map(w => [w.id, w]));
  const queue = pending.values();
  let passed = 0;
  let completed = 0;
  await Promise.all(Array.from({ length: Math.min(4, pending.size) }, async () => {
    while (!cancelled()) {
      const next = queue.next();
      if (next.done) return;
      if (await check(next.value)) passed++;
      completed++;
    }
  }));
  return { passed, completed, failed: completed - passed };
}
