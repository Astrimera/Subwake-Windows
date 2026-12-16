import type { LocalProject } from "../types/protocol";
import { normalizePath } from "./format";
import { desktopBridge } from "./ipc";

let lastUpdate = Promise.resolve();

function updateProjects(update: (projects: LocalProject[]) => LocalProject[]) {
  const pending = lastUpdate.then(async () => {
    const projects = await desktopBridge.listProjects();
    const next = update(projects);
    return next === projects ? projects : desktopBridge.saveProjects(next);
  });
  lastUpdate = pending.then(() => {}, () => {});
  return pending;
}

export function addLocalProject(project: LocalProject) {
  const key = normalizePath(project.cwd);
  return updateProjects((projects) =>
    projects.some((entry) => normalizePath(entry.cwd) === key) ? projects : [...projects, project]
  );
}

export function removeLocalProject(cwd: string) {
  const key = normalizePath(cwd);
  return updateProjects((projects) => {
    const remaining = projects.filter((project) => normalizePath(project.cwd) !== key);
    return remaining.length === projects.length ? projects : remaining;
  });
}
