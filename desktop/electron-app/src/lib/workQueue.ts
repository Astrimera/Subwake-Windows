import type { AutomationItem, V1Project } from "../types/protocol";
import type { ResponsibilityView } from "./responsibilities";
import { workScheduleLabel } from "./workSchedule";

export const workGroups = ["waiting", "active", "planned", "ready", "paused", "delivered"] as const;
export type WorkGroup = typeof workGroups[number];
export type WorkFilter = WorkGroup | "all";

const live = new Set(["queued", "running", "waiting_approval", "waiting_workers", "needs_recovery"]);
const attention = new Set(["waiting_approval", "needs_recovery"]);

// Local follow-up cards bind runs to the current schedule revision. Other
// schedules may still be run manually while their automatic trigger is paused.
export function workNeedsResume(item: Pick<ResponsibilityView, "paused" | "local_delivery">) {
  return item.paused && (item.local_delivery ?? "off") !== "off";
}

export function workRunning(item: ResponsibilityView) {
  return item.runs.some(run => run.run_state && live.has(run.run_state));
}

export function workGroup(item: ResponsibilityView): WorkGroup {
  const latest = item.runs[0];
  if (item.pending_probe_approval || item.runs.some(run => run.run_state && attention.has(run.run_state))) return "waiting";
  if (workRunning(item)) return "active";
  if (item.paused) return "paused";
  if (item.model_unavailable || item.last_error || latest?.error || latest?.run_state === "failed") return "waiting";
  // A successful delivery does not conclude an interval, calendar or event subscription.
  if (item.plan.trigger.kind !== "manual" || item.next_at != null) return "planned";
  return latest?.run_state === "succeeded" ? "delivered" : "ready";
}

export function legacyGroup(item: AutomationItem): WorkGroup {
  if (item.lastStatus === "running") return "active";
  if (!item.enabled) return "paused";
  return item.lastStatus === "failed" || item.lastError ? "waiting" : "planned";
}

function emptyGroups<T>(create: () => T) {
  return Object.fromEntries(workGroups.map(group => [group, create()])) as Record<WorkGroup, T>;
}

export function workQueue(items: ResponsibilityView[], legacy: AutomationItem[], projects: V1Project[],
  query: string, filter: WorkFilter, chinese: boolean) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const projectsById = new Map(projects.map(p => [p.id, p]));
  const grouped = emptyGroups<ResponsibilityView[]>(() => []);
  const counts = { ...emptyGroups(() => 0), all: 0 };
  const matches = (group: WorkGroup, fields: (string | null | undefined)[]) => {
    if (terms.length) {
      const text = fields.filter(Boolean).join(" ").toLowerCase();
      if (!terms.every(term => text.includes(term))) return false;
    }
    counts[group]++;
    counts.all++;
    return filter === "all" || group === filter;
  };
  for (const item of items) {
    const group = workGroup(item);
    const project = item.project_id ? projectsById.get(item.project_id) : undefined;
    const plan = item.plan;
    const trigger = plan.trigger;
    if (matches(group, [plan.title, plan.objective, plan.deliverable, project?.title, project?.root,
      trigger.kind, workScheduleLabel(trigger, chinese), trigger.kind === "github" ? trigger.repo : null])) {
      grouped[group].push(item);
    }
  }
  grouped.planned.sort((a, b) => (a.next_at ?? Infinity) - (b.next_at ?? Infinity) || b.updated_at - a.updated_at);
  const older = legacy.filter(item => matches(legacyGroup(item), [item.name, item.cwd, item.prompt]));
  return { grouped, counts, older, visible: counts[filter] };
}
