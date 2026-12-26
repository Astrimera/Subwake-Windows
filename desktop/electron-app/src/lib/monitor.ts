import type { V1Run } from "../types/protocol";
import { isV1RunActive } from "./v1Adapters";

/** New snapshots may reuse the same run count or only change the previous run's state. */
export function wakeupRevision(runs: readonly V1Run[]) {
  return runs.map(run => [run.id, run.state, run.steps, run.updated_at].join(":")).join("|");
}

export const monitorScopes = ["all", "active", "attention", "failed", "done", "cancelled"] as const;
export type MonitorScope = typeof monitorScopes[number];

/** A finished child run can still leave its parent task awaiting acceptance. */
export function matchesMonitorScope(scope: MonitorScope, state: string, runState?: string | null): boolean {
  switch (scope) {
    case "all": return true;
    case "active": return state === "open" || state === "review" || isV1RunActive(state);
    case "attention":
      return state === "review" || state === "waiting_approval" || state === "needs_recovery"
        || (state === "open" && (runState === "waiting_approval" || runState === "needs_recovery"));
    case "failed": return state === "failed";
    case "done": return state === "completed" || state === "succeeded";
    case "cancelled": return state === "cancelled";
  }
}
