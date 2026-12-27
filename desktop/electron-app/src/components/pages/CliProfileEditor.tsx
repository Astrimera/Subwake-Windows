import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { cliProfileText } from "../../i18n/cliProfiles";
import { requiresHttpConsent } from "../../lib/modelCredentialDraft";
import { effortLabel } from "../../lib/modelSelection";
import { wireLabel } from "../../lib/modelWire";
import { workApi } from "../../lib/responsibilities";
import { v1Api } from "../../lib/v1Client";
import type { V1AcpWorker, V1CliProfile, V1CliConfig, V1Model, V1ModelService } from "../../types/protocol";
import { ModelCredentialFields, ServiceHttpConsent } from "../ModelCredentialFields";
import { CustomSelect } from "../CustomSelect";
import {
  IconCheck, IconChevronDown, IconChevronRight, IconCode, IconPlug, IconPlus, IconRefresh, IconTrash,
} from "../Icons";
import "../../styles/cli-profiles.css";

const CLIS = {
  codex: {
    wire: "responses", url: "https://api.openai.com/v1",
    levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"],
  },
  claude: {
    wire: "anthropic", url: "https://api.anthropic.com",
    levels: ["low", "medium", "high", "xhigh", "max"],
  },
  gemini: { wire: "gemini", url: "https://generativelanguage.googleapis.com", levels: [] },
} as const;
type Cli = keyof typeof CLIS;

export function supportsCliConfig(worker: V1AcpWorker): worker is V1AcpWorker & { kind: Cli } {
  return (worker.protocol === "cli" || worker.protocol === "auto") && Object.hasOwn(CLIS, worker.kind);
}

type Props = {
  worker: V1AcpWorker & { kind: Cli };
  active?: V1CliProfile;
  running: boolean;
  onSaved: () => Promise<void>;
};

export function CliProfileEditor({ worker, active, running, onSaved }: Props) {
  const { locale } = useI18n();
  const copy = cliProfileText[locale];
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const title = active ? [active.service_name, active.model].filter(Boolean).join(" · ") : copy.inherited;
  useEffect(() => {
    if (open) trigger.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  return (
    <>
      <button ref={trigger} type="button" className="cy-cli-profile-toggle"
        data-cli-config={worker.id} aria-expanded={open} aria-controls={open ? id : undefined}
        title={title} onClick={() => setOpen(!open)}>
        <IconPlug size={15} />
        <span className="cy-cli-profile-name">{copy.title}</span>
        <span className="cy-cli-profile-current" data-active={Boolean(active)}>{title}</span>
        {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
      </button>
      {open && <ProfileFields key={worker.kind} id={id} worker={worker} running={running} onSaved={onSaved} />}
    </>
  );
}

type ServiceDraft = {
  name: string; url: string; allowHttp: boolean; api_key: string; api_key_env: string; clear_secret: boolean;
};
const blankService: ServiceDraft = {
  name: "", url: "", allowHttp: false, api_key: "", api_key_env: "", clear_secret: false,
};

function profileBody({ service_id, model, effort, extras }: V1CliProfile): V1CliProfile {
  return { service_id, model: model.trim(), effort: effort || null, extras: extras ?? {} };
}

function ProfileFields({ worker, running, onSaved, id }: Props & { id: string }) {
  const { locale, t } = useI18n();
  const copy = cliProfileText[locale];
  const cli = CLIS[worker.kind];
  const [config, setConfig] = useState<V1CliConfig>();
  const [services, setServices] = useState<V1ModelService[]>([]);
  const [models, setModels] = useState<V1Model[]>([]);
  const [discovered, setDiscovered] = useState<Record<string, string[]>>({});
  const [draft, setDraft] = useState<V1CliProfile>();
  const [file, setFile] = useState<{ value: string; initial: string }>();
  const [adding, setAdding] = useState(false);
  const [serviceDraft, setServiceDraft] = useState(blankService);
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState("");
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState(0);
  const busy = !!pending;
  const changedFile = file && file.value !== file.initial;
  const selected = services.find(s => s.id === draft?.service_id);
  const saved = config?.profiles.find(p => p.service_id === draft?.service_id);
  const needsConsent = requiresHttpConsent(serviceDraft.url);
  const nameSize = new TextEncoder().encode(serviceDraft.name.trim()).byteLength;
  const profileFor = (service: V1ModelService) => config?.profiles.find(p => p.service_id === service.id);
  const registered = (serviceId: string, list = models) =>
    list.filter(m => m.service_id === serviceId && (m.spec.wire === cli.wire ||
      (cli.wire === "responses" && m.spec.wire === "chat_completions"))).map(m => m.spec.model);
  const choices = selected ? [...new Set([...registered(selected.id), ...(discovered[selected.id] ?? [])])] : [];

  useEffect(() => {
    let cancelled = false;
    setError("");
    Promise.all([workApi.cliConfig(worker.id), v1Api.listModelServices(), v1Api.listModels()])
      .then(([cfg, catalog, registry]) => {
        if (cancelled) return;
        setServices(catalog.services);
        setModels(registry.models);
        setConfig(cfg);
        setDraft(cfg.active ?? cfg.profiles[0]);
        setAdding(!catalog.services.length);
      })
      .catch(e => { if (!cancelled) setError(String(e instanceof Error ? e.message : e)); });
    return () => { cancelled = true; };
  }, [worker.id, retry]);

  function resetStatus() {
    setError("");
    setNotice("");
    setRemove(false);
  }
  function edit(changes: Partial<V1CliProfile>) {
    resetStatus();
    if (draft) setDraft({ ...draft, ...changes });
  }
  function toggleAdd(show: boolean) {
    resetStatus();
    setServiceDraft(blankService);
    setVisible(false);
    setAdding(show);
  }
  function select(service: V1ModelService) {
    if (busy || changedFile) return;
    toggleAdd(false);
    setFile(undefined);
    const linked = registered(service.id);
    setDraft(profileFor(service) ?? { service_id: service.id, model: linked.length === 1 ? linked[0] : "" });
  }
  async function perform(action: string, fn: () => Promise<void>) {
    if (busy) return;
    resetStatus();
    setPending(action);
    try { await fn(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setPending(""); }
  }
  function createService(event: React.FormEvent) {
    event.preventDefault();
    if (!serviceDraft.name.trim() || !serviceDraft.url.trim() || nameSize > 128 || (needsConsent && !serviceDraft.allowHttp)) return;
    void perform("create", async () => {
      const service = await v1Api.createModelService({
        name: serviceDraft.name.trim(), url: serviceDraft.url.trim(),
        api_key: serviceDraft.api_key.trim() || null,
        api_key_env: serviceDraft.api_key_env.trim() || null,
        ...(needsConsent ? { allow_insecure_http: true } : {}),
      });
      setServices(items => [...items, service]);
      select(service);
    });
  }

  if (!config) return (
    <div id={id} className="cy-cli-profile" aria-live="polite">
      {!error ? t("common.loading") : <>
        <span role="alert">{error}</span>
        <button type="button" className="cy-btn cy-btn-sm" onClick={() => setRetry(n => n + 1)}>{t("common.retry")}</button>
      </>}
    </div>
  );

  function run(action: Parameters<typeof workApi.configureCli>[1]["action"]) {
    if (!config) return;
    const send = (body: Omit<Parameters<typeof workApi.configureCli>[1], "expected_updated_at">) =>
      workApi.configureCli(worker.id, { ...body, expected_updated_at: config.updated_at });
    void perform(action, async () => {
      if (action === "restore" || action === "remove") {
        const next = await send(action === "remove" && saved ? { action, profile: profileBody(saved) } : { action });
        setConfig(next);
        setDraft(next.active ?? next.profiles[0]);
        setFile(undefined);
        if (action === "restore") setNotice(copy.restored);
        await onSaved();
        return;
      }
      if (!draft) return;
      let profile = profileBody(draft);
      if (action === "preview") {
        const next = await send({ action, profile });
        setFile({ value: next.content, initial: next.content });
        return;
      }
      if (file && changedFile) {
        const parsed = await send({ action: "parse", profile, content: file.value });
        if (!parsed.draft || parsed.draft.service_id !== draft.service_id) throw Error(t("cli.invalidModel"));
        profile = profileBody(parsed.draft);
        setDraft(profile);
        setFile({ value: parsed.content, initial: parsed.content });
      }
      if (action === "parse") {
        setFile(undefined);
        return;
      }
      const next = await send({ action, profile });
      if (action === "test") {
        if (!next.ok) throw Error(copy.failed);
        setNotice(copy.success + (next.elapsed_ms == null ? "" : " · " + next.elapsed_ms + " ms"));
        return;
      }
      setConfig(next);
      setDraft(next.active ?? profile);
      setFile(undefined);
      setNotice(copy.saved);
      await onSaved();
    });
  }

  const discover = () => selected && perform("discover", async () => {
    const result = await v1Api.discoverServiceModels(selected.id, cli.wire);
    const ids = result.models.map(model => model.id);
    setDiscovered(items => ({ ...items, [selected.id]: ids }));
    if (!ids.length) setNotice(copy.noModels);
    else if (ids.length === 1 && !draft?.model) edit({ model: ids[0] });
  });

  const canSubmit = selected && !!draft?.model.trim();
  const canRemove = saved && saved.service_id !== config.active?.service_id;
  const ordered = [...services].sort((a, b) => {
    const priority = (s: V1ModelService) => s.id === config.active?.service_id ? 0 : profileFor(s) ? 1 : 2;
    return priority(a) - priority(b);
  });

  return (
    <section className="cy-cli-profile" id={id} aria-label={copy.title} aria-busy={busy}>
      <div className="cy-clip-panes">
        <div className="cy-clip-services">
          <div className="cy-clip-label">
            <strong>{copy.provider}</strong>
            <button className="cy-btn cy-btn-sm" type="button" data-action="new-service"
              disabled={busy || !!changedFile || adding} onClick={() => toggleAdd(true)}>
              <IconPlus size={12} />{t("v1.servicesAdd")}
            </button>
          </div>
          <div className="cy-clip-service-list">
            {ordered.map(service => {
              const entry = profileFor(service);
              const active = config.active?.service_id === service.id;
              return (
                <button type="button" key={service.id} className="cy-clip-service" data-service-id={service.id}
                  aria-pressed={!adding && service.id === selected?.id} disabled={busy || !!changedFile}
                  title={service.url} onClick={() => select(service)}>
                  <span><strong>{service.name}</strong>
                    {active ? <small><IconCheck size={12} />{t("models.planActive")}</small>
                      : entry ? <small>{copy.savedProvider}</small> : null}</span>
                  <span>{entry?.model || service.url}</span>
                </button>
              );
            })}
          </div>
          {config.active && (
            <button className="cy-cli-link-btn" type="button" data-action="restore"
              disabled={running || busy || !!changedFile || adding} onClick={() => run("restore")}>{copy.restore}</button>
          )}
        </div>
        <div className="cy-clip-details">
          <div className="cy-clip-label">
            <strong>{adding ? t("v1.servicesAdd") : selected?.name ?? copy.choose}</strong>
            <span className="cy-tag" data-tone="accent">{cli.wire === "responses" ? "OpenAI Responses" : wireLabel(cli.wire)}</span>
          </div>
          {adding ? (
            <form onSubmit={createService} className="cy-clip-create">
              <label className="cy-field">
                <span className="cy-field-label">{t("v1.servicesName")}</span>
                <input type="text" name="cli-service-name" required disabled={busy} maxLength={128}
                  className="cy-input" value={serviceDraft.name}
                  onChange={e => setServiceDraft({ ...serviceDraft, name: e.target.value })} />
                {nameSize > 128 && <small role="alert">{t("v1.servicesNameSize", { n: nameSize })}</small>}
              </label>
              <label className="cy-field">
                <span className="cy-field-label">{t("v1.servicesUrl")}</span>
                <input type="url" name="cli-service-url" required disabled={busy} maxLength={2048}
                  className="cy-input cy-mono" placeholder={cli.url} value={serviceDraft.url}
                  onChange={e => setServiceDraft({ ...serviceDraft, url: e.target.value, allowHttp: false })} />
              </label>
              {needsConsent && <ServiceHttpConsent busy={busy} checked={serviceDraft.allowHttp}
                onChange={allowHttp => setServiceDraft({ ...serviceDraft, allowHttp })} />}
              <ModelCredentialFields value={serviceDraft} busy={busy} stored={false}
                visible={visible} toggleVisible={() => setVisible(!visible)}
                onChange={credentials => setServiceDraft({ ...serviceDraft, ...credentials })} />
              <div className="cy-clip-actions">
                {!!services.length && <button className="cy-btn cy-btn-sm" type="button"
                  disabled={busy} onClick={() => toggleAdd(false)}>{t("common.cancel")}</button>}
                <button type="submit" className="cy-btn cy-btn-mint cy-btn-sm" data-action="create"
                  disabled={busy || nameSize > 128 || (needsConsent && !serviceDraft.allowHttp)}>
                  {busy ? t("common.saving") : t("common.save")}
                </button>
              </div>
            </form>
          ) : selected && draft ? <>
            <div className="cy-clip-url cy-mono">{selected.url}</div>
            {file ? <>
              <label className="cy-field">
                <span className="cy-field-label">{config.file_name}</span>
                <textarea rows={10} name="cli-content" className="cy-textarea cy-mono" autoComplete="off"
                  value={file.value} onChange={e => { resetStatus(); setFile({ ...file, value: e.target.value }); }}
                  disabled={busy} spellCheck={false} />
              </label>
              <small>{copy.safeEdit}</small>
              <div className="cy-clip-actions">
                {changedFile && <button type="button" className="cy-cli-link-btn" disabled={busy}
                  onClick={() => { resetStatus(); setFile(undefined); }}>{copy.discard}</button>}
                <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
                  data-action="parse" onClick={() => run("parse")}>{copy.fields}</button>
              </div>
            </> : <>
              <div className="cy-clip-label">
                <label htmlFor={id + "-model"} className="cy-field-label">{t("v1.modelIdLabel")}</label>
                <button type="button" className="cy-cli-link-btn" data-action="discover" disabled={busy} onClick={discover}>
                  <IconRefresh size={12} className={pending === "discover" ? "cy-spin" : ""} />
                  {t(pending === "discover" ? "v1.servicesDiscovering" : "v1.servicesDiscover")}
                </button>
              </div>
              <ModelEntry id={id + "-model"} value={draft.model} options={choices} disabled={busy}
                onChange={model => edit({ model })} />
              {!!cli.levels.length && <div className="cy-field">
                <span className="cy-field-label">{t("chat.effortLabel")}</span>
                <CustomSelect value={draft.effort || ""} ariaLabel={t("chat.effortLabel")} disabled={busy}
                  options={[{ value: "", label: t("v1.defaultWindow") },
                    ...cli.levels.map(level => ({ value: level, label: effortLabel(t, level) }))]}
                  onChange={level => edit({ effort: level || null })} />
              </div>}
              <AdvancedFields kind={worker.kind} profile={draft} disabled={busy} onChange={edit} />
              <div className="cy-clip-label">
                <button type="button" className="cy-cli-link-btn" data-action="preview" disabled={busy || !canSubmit}
                  title={copy.file} onClick={() => run("preview")}>
                  <IconCode size={14} />{copy.file} · {config.file_name}
                </button>
                {canRemove && !remove && <button type="button" className="cy-cli-link-btn" disabled={busy || running}
                  data-action="remove" onClick={() => setRemove(true)}><IconTrash size={12} />{copy.remove}</button>}
              </div>
              {canRemove && remove && <div className="cy-clip-actions">
                <span>{copy.removeConfirm}</span>
                <button type="button" className="cy-btn cy-btn-sm" onClick={resetStatus}>{t("common.cancel")}</button>
                <button type="button" className="cy-btn cy-btn-sm" data-action="confirm-remove"
                  disabled={running || busy} onClick={() => run("remove")}>{t("common.confirm")}</button>
              </div>}
            </>}
            <div className="cy-clip-actions">
              <button type="button" className="cy-btn cy-btn-sm" data-action="test" title={copy.testHint}
                disabled={busy || !canSubmit} onClick={() => run("test")}>
                {pending === "test" && <IconRefresh size={12} className="cy-spin" />}{copy.test}
              </button>
              <button type="button" className="cy-btn cy-btn-mint cy-btn-sm" data-action="apply"
                disabled={busy || running || !canSubmit} onClick={() => run("apply")}>
                {pending === "apply" ? t("common.saving") : copy.apply}
              </button>
            </div>
          </> : null}
          {running && <small>{t("cli.inUseNow")}</small>}
          {error && <div role="alert">{error}</div>}
          {notice && <div role="status"><IconCheck size={13} /> {notice}</div>}
        </div>
      </div>
      <p className="cy-clip-scope">{copy.scope}</p>
    </section>
  );
}

function AdvancedFields({ kind, profile, disabled, onChange }: {
  kind: Cli;
  profile: V1CliProfile;
  disabled: boolean;
  onChange: (fields: Partial<V1CliProfile>) => void;
}) {
  const { t, locale } = useI18n();
  const copy = cliProfileText[locale];
  const values = profile.extras ?? {};
  function update(field: string, value: string | number) {
    const extras = { ...values };
    if (value === "") delete extras[field];
    else extras[field] = value;
    onChange({ extras });
  }
  const number = kind === "gemini" ? "maxSessionTurns" : "model_context_window";
  return (
    <details className="cy-clip-advanced">
      <summary>{t("intensity.customizePrompts")}</summary>
      {kind === "claude" ? ["Haiku", "Sonnet", "Opus"].map(alias => {
        const key = "ANTHROPIC_DEFAULT_" + alias.toUpperCase() + "_MODEL";
        return (
          <label className="cy-field" key={key} title={key}>
            <span className="cy-field-label">{alias} · {t("v1.modelIdLabel")}</span>
            <input className="cy-input cy-mono" name={key} type="text" autoComplete="off"
              spellCheck={false} disabled={disabled} placeholder={copy.inherited}
              maxLength={179} value={String(values[key] ?? "")} onChange={e => update(key, e.target.value.trim())} />
          </label>
        );
      }) : (
        <label className="cy-field">
          <span className="cy-field-label">{kind === "gemini" ? copy.sessionTurns : t("models.formContextWindow")}</span>
          <input className="cy-input cy-mono" name={number} type="number" autoComplete="off"
            min={kind === "gemini" ? -1 : 1} max={2147483647} disabled={disabled}
            placeholder={copy.inherited} value={String(values[number] ?? "")}
            onChange={e => update(number, e.target.value === "" ? "" : e.target.valueAsNumber)} />
        </label>
      )}
      {kind === "codex" && (
        <div className="cy-field">
          <span className="cy-field-label">{t("chat.serviceTierLabel")}</span>
          <CustomSelect value={String(values.service_tier ?? "")} ariaLabel={t("chat.serviceTierLabel")} disabled={disabled}
            options={[
              { value: "", label: copy.inherited },
              { value: "default", label: t("chat.serviceTierDefault") },
              { value: "fast", label: t("chat.serviceTierFast") },
              { value: "flex", label: t("chat.serviceTierFlex") },
            ]}
            onChange={tier => update("service_tier", tier)} />
        </div>
      )}
    </details>
  );
}

function ModelEntry({ id, value, options, disabled, onChange }: {
  id: string; value: string; options: string[]; disabled: boolean; onChange: (model: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(-1);
  const [showAll, setShowAll] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const query = showAll || options.includes(value) ? "" : value.trim().toLowerCase();
  const matches = useMemo(() => options.filter(name => name.toLowerCase().includes(query)).slice(0, 100), [options, query]);
  const expanded = open && !disabled && matches.length > 0;
  const list = id + "-list";
  const pick = (model: string) => { onChange(model); setOpen(false); setCursor(-1); };
  useEffect(() => {
    if (expanded && cursor >= 0) document.getElementById(list + cursor)?.scrollIntoView({ block: "nearest" });
  }, [list, expanded, cursor]);
  return <div className="cy-clip-model">
    <input ref={input} name="cli-model" id={id} type="text" role="combobox" aria-autocomplete="list"
      aria-expanded={expanded} aria-controls={expanded ? list : undefined}
      aria-activedescendant={expanded && cursor >= 0 ? list + cursor : undefined}
      className="cy-input cy-mono" autoComplete="off" spellCheck={false} placeholder={t("cli.customModel")}
      value={value} disabled={disabled} maxLength={179}
      onFocus={() => setOpen(true)} onBlur={() => { setOpen(false); setCursor(-1); setShowAll(false); }}
      onChange={e => { setOpen(true); setShowAll(false); setCursor(-1); onChange(e.target.value); }}
      onKeyDown={e => {
        if (e.key === "Escape" && expanded) { e.stopPropagation(); setOpen(false); setCursor(-1); }
        if (e.key === "Enter" && expanded && matches[cursor]) { e.preventDefault(); pick(matches[cursor]); }
        if (matches.length && ["ArrowDown", "ArrowUp"].includes(e.key)) {
          e.preventDefault();
          setOpen(true);
          setCursor(e.key === "ArrowDown" ? (cursor + 1) % matches.length : cursor <= 0 ? matches.length - 1 : cursor - 1);
        }
      }} />
    {options.length > 0 && <button type="button" title={t("v1.servicesShowAll")} aria-label={t("v1.servicesShowAll")}
      disabled={disabled} className="cy-clip-caret" onMouseDown={e => e.preventDefault()}
      onClick={() => { input.current?.focus(); setShowAll(true); setCursor(-1); setOpen(!expanded || !!query); }}>
      <IconChevronDown size={14} />
    </button>}
    {expanded && <div role="listbox" id={list} className="cy-clip-matches">
      {matches.map((model, n) => (
        <button key={model} id={list + n} type="button" role="option" tabIndex={-1}
          aria-selected={value === model} data-highlight={n === cursor} onMouseDown={e => e.preventDefault()}
          className="cy-mono" onClick={() => pick(model)}>{model}</button>
      ))}
    </div>}
  </div>;
}
