import type { V1Task } from "../types/protocol";

export type TaskPage = { tasks: V1Task[]; next_cursor: string | null };
export type TaskHistory = TaskPage & { expanded: boolean };

export function refreshTaskHistory(current: TaskHistory, head: TaskPage): TaskHistory {
  if (!current.expanded || !head.next_cursor) return { ...head, expanded: false };

  // Updated tasks move to the front. Keep the older pages and their cursor,
  // unless the new head no longer overlaps them (e.g. after a long disconnect).
  const headIds = new Set(head.tasks.map(row => row.id));
  if (!current.tasks.some(task => headIds.has(task.id))) return { ...head, expanded: false };
  return {
    ...current,
    tasks: [...head.tasks, ...current.tasks.filter(task => !headIds.has(task.id))],
  };
}

export function appendTaskHistory(current: TaskHistory, cursor: string, page: TaskPage): TaskHistory {
  if (current.next_cursor !== cursor) return current;
  // A pinned active task can occur again at its original place in history.
  const seen = new Set(current.tasks.map(task => task.id));
  const tasks = current.tasks.slice();
  for (const row of page.tasks) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    tasks.push(row);
  }
  return { tasks, next_cursor: page.next_cursor === cursor ? null : page.next_cursor, expanded: true };
}
