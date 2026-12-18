import React, { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { v1Api } from "../../lib/v1Client";
import type { V1ProjectHooks } from "../../types/protocol";

// These importable events are not dispatched by the current runtimes.
function inactiveEvent(event: string) {
  return event === "SessionStart" || event === "UserPromptSubmit";
}

export function ProjectHookPermission({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details className="cy-project-hooks" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t("settings.projectHooks")}</summary>
      {open && <HookDetails key={projectId} projectId={projectId} />}
    </details>
  );
}

function HookDetails({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const [manifest, setManifest] = useState<V1ProjectHooks | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const request = new AbortController();
    void v1Api.projectHooks(projectId, request.signal).then((value) => {
      if (!request.signal.aborted) setManifest(value);
    }).catch((reason) => {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => request.abort();
  }, [projectId, refresh]);

  function reload() {
    setManifest(null);
    setRefresh((value) => value + 1);
  }

  async function changePermission(revision?: string) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      if (revision) await v1Api.approveProjectHooks(projectId, revision);
      else await v1Api.revokeProjectHooks(projectId);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
      reload();
    }
  }

  return (
    <div className="cy-project-hook-details">
      {error && <p className="cy-settings-validation" role="alert">
        {error.includes("project hook revision changed") ? t("settings.projectHooksStale") : error}
      </p>}
      {!manifest && !error && <p role="status">{t("settings.projectHooksLoading")}</p>}
      {manifest?.has_grant && !manifest.approved && <p>{t("settings.projectHooksChanged")}</p>}
      {manifest && (manifest.rules.length === 0 ? <p>{t("settings.projectHooksEmpty")}</p> : <>
        <p role="status">{t(manifest.approved ? "settings.projectHooksAllowed" : "settings.projectHooksReview")}</p>
        <ul>
          {manifest.rules.map((rule, index) => (
            <li key={index}>
              <span>{[rule.event, rule.matcher, `${rule.timeout_seconds} s`, !rule.enabled && t("settings.projectHooksDisabled")].filter(Boolean).join(" · ")}</span>
              {inactiveEvent(rule.event) && <span className="cy-project-hook-inactive">
                {t("settings.projectHooksInactive")}
              </span>}
              <code>{rule.command}</code>
            </li>
          ))}
          {Object.entries(manifest.files).map(([name, hash]) => (
            <li key={name}><span>{name}</span><code>SHA-256 {hash}</code></li>
          ))}
        </ul>
      </>)}
      <div className="cy-project-hook-actions">
        {manifest && !manifest.approved && manifest.rules.some((rule) => rule.enabled && !inactiveEvent(rule.event)) && (
          <button type="button" className="cy-btn cy-btn-sm" disabled={saving} onClick={() => void changePermission(manifest.revision)}>
            {t("settings.projectHooksAllow")}
          </button>
        )}
        {(manifest?.has_grant || (!manifest && error)) && (
          <button type="button" className="cy-btn cy-btn-sm" disabled={saving} onClick={() => void changePermission()}>
            {t("settings.projectHooksRevoke")}
          </button>
        )}
        <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={saving}
          onClick={() => { setError(""); reload(); }}>{t("settings.projectHooksRefresh")}</button>
      </div>
    </div>
  );
}
