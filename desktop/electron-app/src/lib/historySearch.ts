import type { V1ChatListRow, V1Project } from "../types/protocol";

type Project = Pick<V1Project, "id" | "root" | "title">;

function pathKey(value: string) {
  // Fold case for drive and UNC paths. Unix paths remain case-sensitive.
  const path = value.replace(/\\/g, "/").replace(/([^/])\/+$/, "$1");
  return /^(?:[a-z]:(?:\/|$)|\/\/)/i.test(path) ? path.toLowerCase() : path;
}

export function historyProjectFilter(input: string, projects: readonly Project[]): {
  param?: string;
  choices?: Project[];
} {
  const value = input.trim();
  if (!value) return {};
  const exact = projects.find((p) => p.id === value || p.root === value);
  if (exact) return { param: exact.id };
  const path = pathKey(value);
  const byPath = projects.find((p) => pathKey(p.root) === path);
  if (byPath) return { param: byPath.id };

  const name = value.toLowerCase();
  const titles = projects.filter((p) => p.title.toLowerCase() === name);
  if (titles.length === 1) return { param: titles[0].id };
  // listChats matches the exact title across roots. Keep a shared title intact.
  if (titles.length > 1) return { param: titles[0].title };
  const partial = projects.filter((p) =>
    p.title.toLowerCase().includes(name) || pathKey(p.root).toLowerCase().includes(path.toLowerCase())
  );
  if (partial.length > 1) return { choices: partial };
  return { param: partial[0]?.id ?? value };
}

export function appendHistoryPage(existing: V1ChatListRow[], incoming: V1ChatListRow[]) {
  // The backend cursor includes manager and pin priority, then timestamp and ID.
  // Map updates duplicate rows without moving them or reshuffling the first page.
  const rows = new Map(existing.map((row) => [row.id, row]));
  for (const row of incoming) rows.set(row.id, row);
  return [...rows.values()];
}
