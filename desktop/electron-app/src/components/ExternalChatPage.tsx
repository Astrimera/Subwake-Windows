import React, { createContext, useEffect, useRef, useState } from "react";
import type { LocalProject, V1AcpWorker, V1ChatSettings } from "../types/protocol";
import type { StartCliChatOptions } from "./pages/CliWorkersPanel";
import { desktopTextValid, isDesktopWorker, isHarnessApp, supportsWorkerPlan } from "../lib/desktopWorkers";
import { desktopBridge, hasDesktopBridge, makeRequestId } from "../lib/ipc";
import { defaultV1ChatSettings } from "../lib/v1Adapters";
import { activeModal } from "../lib/dialogFocus";
import { useI18n } from "../i18n";
import { CustomSelect } from "./CustomSelect";
import { ExternalModelControls } from "./ExternalModelControls";
import { IconArrowLeft, IconChat, IconEdit, IconSend, IconTerminal } from "./Icons";

export interface ExternalDraft {
  workerId: string;
  workers: V1AcpWorker[];
}
export const ExternalDraftContext = createContext<((draft: ExternalDraft) => void) | null>(null);

export function ExternalChatPage({ draft, projects, onBack, onStart }: {
  draft: ExternalDraft;
  projects: LocalProject[];
  onBack: () => void;
  onStart: (options: StartCliChatOptions) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [workerId, setWorkerId] = useState(draft.workerId);
  const worker = draft.workers.find((w) => w.id === workerId);
  const desktop = isDesktopWorker(worker);
  const fixed = desktop && !isHarnessApp(worker);
  const [prompt, setPrompt] = useState("");
  const [title, setTitle] = useState("");
  const [rename, setRename] = useState(false);
  const [project, setProject] = useState("");
  const [folder, setFolder] = useState<{ path: string; label: string } | null>(null);
  const [plan, setPlan] = useState(false);
  const planAvailable = supportsWorkerPlan(worker);
  const planBlocked = plan && !planAvailable;
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [settings, setSettings] = useState<V1ChatSettings>(() => defaultV1ChatSettings());
  const [menu, setMenu] = useState<"model" | "effort" | null>(null);
  const request = useRef<{ key: string; id: string } | null>(null);
  const busy = useRef(false);
  const invalid = desktop && !desktopTextValid(prompt);
  const locked = creating || picking;
  const editor = useRef<HTMLTextAreaElement>(null);
  const close = useRef(onBack);
  close.current = onBack;
  const hasText = useRef(false);
  hasText.current = Boolean(prompt || title);
  useEffect(() => {
    if (!menu && !rename && !locked) editor.current?.focus({ preventScroll: true });
    const away = (event: PointerEvent) => {
      if (!(event.target as Element)?.closest?.(".cy-popover-anchor")) setMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== "Escape" || locked) return;
      if (activeModal() || document.querySelector('[role="combobox"][aria-expanded="true"]')) return;
      if (menu) setMenu(null);
      else if (rename) setRename(false);
      else if (!hasText.current) close.current();
    };
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", escape);
    };
  }, [menu, rename, locked]);

  const pick = async () => {
    if (locked || !hasDesktopBridge()) return;
    setPicking(true);
    try {
      const result = await desktopBridge.pickFolder();
      if (result.canceled || !result.path) return;
      const path = result.path;
      const match = projects.find((p) => p.cwd.toLowerCase() === path.toLowerCase());
      if (match) setProject(match.id);
      else {
        setFolder({ path, label: result.label || path.split(/[\\/]/).filter(Boolean).pop() || path });
        setProject("__picked__");
      }
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setPicking(false); }
  };

  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    if (locked || busy.current || invalid || !worker || planBlocked) return;
    const chosen = !fixed && project ? projects.find((p) => p.id === project) : undefined;
    const picked = !fixed && project === "__picked__" ? folder : null;
    if (!fixed && project && !chosen && !picked) { setError(t("chat.draftProjectMissing")); return; }
    const options: StartCliChatOptions = {
      workerId, workerName: worker.name, projectId: chosen?.id ?? null,
      projectRoot: picked?.path ?? null, projectLabel: picked?.label ?? chosen?.label ?? null,
      title: title.trim() || undefined, prompt: prompt.trim() || undefined,
      readOnly: plan, model: settings.acp_model, effort: settings.acp_effort,
    };
    const key = JSON.stringify(options);
    if (request.current?.key !== key) request.current = { key, id: makeRequestId() };
    busy.current = true;
    setError("");
    setCreating(true);
    try { await onStart({ ...options, requestId: request.current.id }); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { busy.current = false; setCreating(false); }
  };

  return (
    <section className="cy-external-draft" aria-labelledby="cy-cli-launch-title">
      <header>
        <button type="button" className="cy-icon-btn" disabled={locked} onClick={onBack}
          title={t("cli.dismiss")} aria-label={t("cli.dismiss")}><IconArrowLeft size={17} /></button>
        {rename ? <input className="cy-input" autoFocus aria-label={t("cli.taskTitle")}
          value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("cli.taskTitleHint")}
          onBlur={() => setRename(false)} onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) editor.current?.focus();
          }} /> :
          <button className="cy-draft-name" disabled={locked} title={t("cli.taskTitle")} onClick={() => setRename(true)}>
            <span>{title || t("cli.newChat")}</span><IconEdit size={14} />
          </button>}
      </header>
      <main>
        <div className="cy-draft-core">
          <div className="cy-draft-symbol">{desktop ? <IconChat size={24} /> : <IconTerminal size={24} />}</div>
          <h1 id="cy-cli-launch-title">{t("cli.draftHeading")}</h1>
          <div className="cy-draft-pickers">
            <CustomSelect ariaLabel={t("cli.choose")} value={workerId}
              disabled={locked} options={draft.workers.map((w) => ({
                value: w.id, label: w.name, disabled: plan && !supportsWorkerPlan(w),
                description: plan && !supportsWorkerPlan(w) ? t("cli.planUnsupported") : undefined,
              }))}
              onChange={(id) => {
                if (plan && !supportsWorkerPlan(draft.workers.find(w => w.id === id))) return;
                setWorkerId(id); setMenu(null); setError("");
                setSettings({ ...settings, acp_model: null, acp_effort: null });
              }} />
            {!fixed && <CustomSelect id="cy-cli-launch-project" ariaLabel={t("cli.directory")}
              value={project} disabled={locked} options={[
                { value: "", label: t("cli.draftNoProject") },
                ...projects.map(p => ({ value: p.id, label: p.label, description: p.cwd })),
                ...(folder ? [{ value: "__picked__", label: folder.label, description: folder.path }] : []),
                ...(hasDesktopBridge() ? [{ value: "__browse__", label: t("cli.chooseFolder") }] : []),
              ]} onChange={id => id === "__browse__" ? void pick() : setProject(id)} />}
          </div>
          <form onSubmit={start}>
            <textarea ref={editor} aria-label={t("cli.firstTask")} rows={4} value={prompt}
              readOnly={creating} aria-invalid={invalid} placeholder={t("cli.draftPrompt")}
              onChange={e => setPrompt(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (!e.repeat) e.currentTarget.form?.requestSubmit();
                }
              }} />
            <footer>
              {(!desktop || plan) && <button type="button" disabled={locked || (!plan && !planAvailable)} aria-pressed={plan}
                title={t(!planAvailable ? "cli.planUnsupported" : plan ? "cli.planHelp" : "cli.normalHelp")} className="cy-composer-trigger"
                onClick={() => setPlan(!plan)}>{t(plan ? "cli.plan" : "cli.normal")}</button>}
              {!fixed && <ExternalModelControls key={workerId} worker={worker || null} workerId={workerId}
                settings={settings} disabled={locked} open={menu} onToggle={setMenu}
                onChange={patch => setSettings(prev => ({ ...prev, ...patch }))} />}
              <button type="submit" className="cy-btn cy-btn-primary cy-draft-start" disabled={locked || !worker || invalid || planBlocked}>
                {prompt.trim() ? <IconSend size={15} /> : <IconChat size={15} />}
                {t(creating ? "cli.creating" : prompt.trim() ? "cli.start" : "cli.openChat")}
              </button>
            </footer>
          </form>
          {(planBlocked || invalid || error) ? <p className="cy-work-error" role="alert">{planBlocked ? t("cli.planUnsupported") : invalid ? t("cli.desktopPromptLimit") : error}</p>
            : <p className="cy-draft-note">{t(fixed ? "cli.desktopLimits" : desktop ? "cli.appLaunch" : "cli.draftHelp")}</p>}
        </div>
      </main>
    </section>
  );
}
