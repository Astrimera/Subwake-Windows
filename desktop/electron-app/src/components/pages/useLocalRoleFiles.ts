import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { useDeleteConfirmation } from "./useDeleteConfirmation";
import { useI18n } from "../../i18n";
import { basename, normalizePath } from "../../lib/format";
import { v1Api } from "../../lib/v1Client";
import { desktopBridge, hasDesktopBridge } from "../../lib/ipc";
import type { SubwakeAgentRoleEntry as Role } from "../../types/protocol";

type Draft = { original: Role; root: string | null; content: string };
type Page = { root: string | null; files: Role[] };
type Notify = (message: string, tone?: "info" | "success" | "error") => void;

export function useLocalRoleFiles(active: boolean, root: string | null, onNotify?: Notify) {
  const { t } = useI18n();
  const [page, setPage] = useState<Page>();
  const [localError, setLocalError] = useState("");
  const [localLoading, setLocalLoading] = useState(false);
  const [savingLocal, setSavingLocal] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [selection, select] = useState("");
  const { pending: confirmDeleteLocalPath, confirm, clear } = useDeleteConfirmation();
  const request = useRef(0);

  const loadLocalRoles = useCallback(async (prefer?: string) => {
    if (!hasDesktopBridge()) return;
    const token = ++request.current;
    clear();
    setLocalLoading(true);
    setLocalError("");
    try {
      const files = await desktopBridge.listAgentRoles(root);
      if (token !== request.current) return;
      setPage({ root, files });
      if (prefer) select(prefer);
    } catch (error) {
      if (token === request.current) setLocalError(String(error));
    } finally {
      if (token === request.current) setLocalLoading(false);
    }
  }, [root, clear]);

  useEffect(() => {
    if (active) void loadLocalRoles();
    return () => { request.current++; };
  }, [active, loadLocalRoles]);

  // A refresh must not erase a local edit, including when another editor
  // deleted or renamed its source. Only show drafts for this workspace.
  const localRoles = useMemo(() => {
    if (page?.root !== root) return [];
    const files = page.files.slice();
    const seen = new Set(files.map(item => normalizePath(item.path)));
    for (const [key, draft] of Object.entries(drafts)) {
      if ((draft.root === null || draft.root === root) && !seen.has(key)) files.push(draft.original);
    }
    return files;
  }, [page, root, drafts]);
  const selectedLocalRole = localRoles.find(item => normalizePath(item.path) === selection) ?? localRoles[0];
  const key = normalizePath(selectedLocalRole?.path);
  const draft = drafts[key];
  const disk = page?.files.find(file => normalizePath(file.path) === key);
  const conflict = !!draft && draft.original.revision !== disk?.revision;

  function setSelectedLocalKey(next: string) {
    clear();
    setLocalError("");
    select(normalizePath(next));
  }

  function discardLocalEdit() {
    setDrafts(prev => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setLocalError("");
  }

  function setDraftContent(content: string) {
    if (!selectedLocalRole || selectedLocalRole.readOnly || savingLocal) return;
    clear();
    if (disk && content === disk.content) return discardLocalEdit();
    setDrafts(prev => ({ ...prev, [key]: {
      original: prev[key]?.original ?? selectedLocalRole,
      root: selectedLocalRole.scope === "project" ? root : null,
      content,
    } }));
  }

  async function mutate(action: () => Promise<Role | null>, removeDraft = false) {
    if (savingLocal || localLoading) return false;
    const token = request.current;
    setSavingLocal(true);
    clear();
    setLocalError("");
    try {
      const saved = await action();
      if (removeDraft) discardLocalEdit();
      if (token === request.current) {
        await loadLocalRoles(saved ? normalizePath(saved.path) : "");
      }
      onNotify?.(t(saved ? "agentsPage.savedRole" : "agentsPage.fileDeleted"), "success");
      return true;
    } catch (error) {
      if (token === request.current) {
        const message = error instanceof Error ? error.message : String(error);
        const changed = message.includes("ROLE_FILE_CHANGED");
        if (changed) await loadLocalRoles();
        setLocalError(changed ? t("agentsPage.fileChanged") : message.includes("ROLE_FILE_EXISTS")
          ? t("agentsPage.fileExists") : message);
      }
      return false;
    } finally {
      setSavingLocal(false);
    }
  }

  function saveLocalRole(input: Parameters<typeof desktopBridge.saveAgentRole>[0], removeDraft = false) {
    return mutate(async () => {
      if (new TextEncoder().encode(input.content).length > 256 * 1024) {
        throw new Error(t("agentsPage.roleFileTooBig"));
      }
      const check = await v1Api.validateRole(input.content);
      if (!check.ok) {
        if (check.issue === "syntax") {
          throw new Error(t("agentsPage.invalidTomlLine", { line: check.line ?? 1 }));
        }
        throw new Error(t(check.issue === "size" ? "agentsPage.roleFileTooBig" : "agentsPage.invalidRoleFields"));
      }
      // The desktop writer still checks the original file revision after validation.
      return desktopBridge.saveAgentRole(input);
    }, removeDraft);
  }

  async function handleSaveLocalRole() {
    if (!draft || conflict || !disk || disk.readOnly) return;
    await saveLocalRole({
      scope: disk.scope === "project" ? "project" : "user",
      fileName: basename(disk.path), content: draft.content,
      projectCwd: disk.scope === "project" ? root : null,
      expectedRevision: draft.original.revision,
    }, true);
  }

  async function handleDeleteLocalRole(event: MouseEvent<HTMLButtonElement>) {
    if (!disk || disk.readOnly || draft || disk.scope === "builtin") return;
    if (!confirm(event, disk.path)) return;
    await mutate(async () => {
      await desktopBridge.deleteAgentRole(disk.path, disk.revision);
      return null;
    });
  }

  return {
    localLoading, localError, localRoles, loadLocalRoles, savingLocal, setSelectedLocalKey,
    selectedLocalRole, confirmDeleteLocalPath, handleDeleteLocalRole, handleSaveLocalRole,
    draftContent: draft?.content ?? selectedLocalRole?.content ?? "", setDraftContent,
    localIsDirty: !!draft, drafts, conflict, discardLocalEdit, saveLocalRole, diskContent: disk?.content,
  };
}
