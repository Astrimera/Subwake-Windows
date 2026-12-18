import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { desktopBridge } from "../../lib/ipc";
import {
  describeRuleError, fetchRules, hookEvents, ruleMatches, ruleText, saveRules,
  type CommandRule, type Rule, type RulePage, type RuleRevision, type RuleSettings,
} from "../../lib/globalRules";
import { CustomSelect } from "../CustomSelect";
import { IconPlus, IconRefresh, IconTrash } from "../Icons";

export function GlobalRules({ active }: { active: boolean }) {
  return <div className="cy-page-body cy-rule-page" style={active ? undefined : { display: "none" }}>
    <RuleList page="execpolicy" active={active} />
    <RuleList page="hooks" active={active}/>
  </div>;
}

function RuleList({ page, active }: { page: RulePage; active: boolean }) {
  const { locale, t } = useI18n();
  const zh = locale === "zh-CN";
  const label = (cn: string, en: string) => zh ? cn : en;
  const command = page === "execpolicy";
  const [saved, setSaved] = useState<RuleRevision>();
  const [draft, setDraft] = useState<RuleSettings>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [done, setDone] = useState(false);
  const [index, setIndex] = useState(-1);
  const latest = useRef(0);
  const heading = useRef<HTMLElement>(null);
  const dirty = Boolean(draft && saved && JSON.stringify(draft) !== JSON.stringify(saved.settings));
  const reload = useCallback(async (discard = false, signal?: AbortSignal) => {
    const seq = ++latest.current;
    try {
      const current = await fetchRules(page, signal);
      if (seq !== latest.current || signal?.aborted) return;
      if (!current.revision || !current.settings) throw Error(t("app.retry"));
      if (!discard && dirty) {
        setConflict(current.revision !== saved?.revision);
        return;
      }
      setSaved(current);
      setDraft(current.settings);
      setConflict(false);
      setError("");
      if (discard) { setIndex(-1); setDone(false); }
    } catch (reason) {
      if (seq === latest.current && !signal?.aborted) setError(String(reason));
    }
  }, [page, saved?.revision, dirty, t]);

  useEffect(() => {
    if (!active || busy) return;
    const controller = new AbortController();
    void reload(false, controller.signal);
    const off = desktopBridge.onV1Event(event => {
      if (event.kind === page + ".changed") void reload(false, controller.signal);
    });
    return () => { controller.abort(); off(); };
  }, [active, busy, page, reload]);

  const invalid = draft?.rules.map(rule => describeRuleError(rule, zh)) ?? [];
  const invalidIndex = invalid.findIndex(Boolean);
  const change = (next: RuleSettings) => {
    setError("");
    setDone(false);
    setDraft(next);
  };
  const submit = async () => {
    if (!saved || !draft || invalidIndex >= 0 || busy || conflict || !dirty) return;
    setBusy(true);
    setError("");
    latest.current++;
    try {
      const stored = await saveRules(page, saved, draft);
      setSaved(stored);
      setDraft(stored.settings);
      setDone(true);
      setIndex(-1);
    } catch (reason) {
      if (String(reason).includes("changed, reload before saving")) setConflict(true);
      else setError(String(reason));
    } finally { setBusy(false); }
  };
  const decisions = {
    ask: label("询问", "Ask"), deny: label("拒绝", "Deny"), allow: label("允许", "Allow"),
  };
  const options = Object.entries(decisions).map(([value, name]) => ({ value, label: name }));
  const max = command ? 256 : 64;
  const rules = draft?.rules ?? [];
  const matches = rules.map((rule, i) => ({ rule, i })).filter(({ rule, i }) => !query || index === i ||
    ruleMatches(rule, query) || ("prefix" in rule && decisions[rule.decision].includes(query.trim())));
  const update = (i: number, rule: Rule) => {
    if (draft) change({ ...draft, rules: rules.map((current, j) => i === j ? rule : current) });
  };
  const add = () => {
    if (!draft || busy || rules.length >= max) return;
    const rule: Rule = command ? { prefix: [""], decision: "ask" }
      : { event: "PreToolUse", command: "", enabled: false, timeout_seconds: 15 };
    change({ ...draft, rules: [rule, ...rules] });
    setQuery("");
    setIndex(0);
    requestAnimationFrame(() => heading.current?.querySelector<HTMLElement>(".cy-rule-editor input, .cy-rule-editor textarea")?.focus());
  };
  return <section ref={heading} className="cy-page-card cy-rule-section" data-policy={page} aria-busy={busy}>
    <div className="cy-rule-heading">
      <h2 className="cy-page-card-title">{command ? label("全局命令规则", "Global command rules") : label("全局钩子", "Global hooks")}
        <span className="cy-page-tab-count">{rules.length}</span>
      </h2>
      <div className="cy-work-actions">
        {done && <span role="status">{label("已保存", "Saved")}</span>}
        {dirty && !conflict && <button className="cy-btn cy-btn-sm" type="button" disabled={busy}
          onClick={() => { if (saved) { change(saved.settings); setIndex(-1); } }}>
          {label("撤销更改", "Discard edits")}
        </button>}
        <button type="button" className="cy-btn cy-btn-sm" disabled={busy || !draft || rules.length >= max} onClick={add}>
          <IconPlus size={12}/>{command ? label("添加命令规则", "Add rule") : label("添加钩子", "Add hook")}
        </button>
        <button className="cy-btn cy-btn-primary cy-btn-sm" disabled={busy || !dirty || invalidIndex >= 0 || conflict}
          type="button" onClick={() => void submit()}>{t("app.save")}</button>
      </div>
    </div>
    <p className="cy-rule-copy">{command
      ? label("管理聊天中记住的命令前缀。每个参数单独匹配，最终执行还受当前权限模式和沙箱约束。", "Review remembered command prefixes. Each argument is matched separately. Permissions and sandbox restrictions still apply.")
      : label("这些命令可能在所有项目中运行。仅启用你检查过的命令。项目自己的钩子在项目设置中单独授权。", "These commands may run across all projects. Enable only commands you have reviewed. Project hooks have separate approvals.")}
    </p>
    {error && <div className="cy-work-actions" role="alert">
      <span className="cy-work-error">{error}</span><button type="button" className="cy-btn cy-btn-sm" onClick={() => void reload()}>{t("app.retry")}</button>
    </div>}
    {conflict && <div role="alert" className="cy-work-actions">
      <span>{label("其他窗口或聊天修改了规则，当前草稿已保留。", "Rules changed elsewhere. Your edits are still here.")}</span>
      <button className="cy-btn cy-btn-sm" type="button" onClick={() => void reload(true)}>
        <IconRefresh size={12}/>{label("放弃草稿并载入最新规则", "Discard and reload")}
      </button>
    </div>}
    {draft && <fieldset className="cy-rule-body" disabled={busy}>
      {command && <label className="cy-rule-check">
        <input type="checkbox" checked={!!draft.auto_allow_readonly}
          onChange={event => change({ ...draft, auto_allow_readonly: event.target.checked })}/>
        {label("自动允许内置规则识别的只读命令", "Automatically allow recognized read-only commands")}
      </label>}
      {(rules.length > 4 || query) && <input className="cy-input" type="search" value={query}
        onChange={event => { setIndex(-1); setQuery(event.target.value); }}
        placeholder={label("筛选规则或命令", "Filter rules or commands")}/>}
      {invalidIndex >= 0 && invalidIndex !== index &&
        <button className="cy-work-inline-btn" type="button" onClick={() => { setIndex(invalidIndex); setQuery(""); }}>
          {label("检查第 ", "Check rule ")}{invalidIndex + 1} · {invalid[invalidIndex]}
        </button>}
      {!matches.length && <span className="cy-rule-copy">{query ? label("没有匹配项", "No matches")
        : command ? label("暂无命令前缀规则。", "No saved command prefixes.") : label("暂无全局钩子。", "No global hooks.")}</span>}
      {matches.map(({ rule, i }) => {
        const supported = "prefix" in rule || hookEvents.includes(rule.event);
        return <div className="cy-rule" key={i}>
          <div className="cy-rule-heading">
            <button type="button" className="cy-rule-open" aria-expanded={i === index}
              onClick={() => setIndex(index === i ? -1 : i)}>
              <code>{ruleText(rule) || label("新规则", "New rule")}</code>
              {"prefix" in rule ? rule.note && <span>{rule.note === "Remembered from approval"
                ? label("聊天中记住的授权", "Remembered from approval") : rule.note}</span> : <span>{rule.command}</span>}
            </button>
            {"prefix" in rule ? <CustomSelect ariaLabel={label("处理方式", "Decision")} disabled={busy} value={rule.decision}
              options={options} onChange={value => update(i, { ...rule, decision: value as CommandRule["decision"] })}/>
              : <label className="cy-rule-check">
                <input type="checkbox" checked={rule.enabled} disabled={!supported && !rule.enabled}
                  onChange={e => update(i, { ...rule, enabled: e.target.checked })}/>
                {supported ? label("启用", "Enabled") : label("当前版本未触发", "Not dispatched")}
              </label>}
            <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" onClick={() => setIndex(index === i ? -1 : i)}>
              {i === index ? label("收起", "Collapse") : label("编辑", "Edit")}
            </button>
            <button type="button" className="cy-icon-btn" title={t("app.delete")} aria-label={t("app.delete") + " " + (i + 1)}
              onClick={() => { change({ ...draft, rules: rules.filter((_, n) => n !== i) }); setIndex(-1); }}>
              <IconTrash size={14}/>
            </button>
          </div>
          {i === index && <div className="cy-rule-editor">
            {"prefix" in rule ? <>
              <div className="cy-rule-prefix">
                {rule.prefix.map((token, part) => <label key={part}>
                  <span>{part === 0 ? label("程序名", "Program") : label("参数 ", "Argument ") + part}</span>
                  <span className="cy-rule-token">
                    <input className="cy-input cy-mono" autoComplete="off" spellCheck={false} value={token}
                      placeholder={part === 0 ? "git" : part === 1 ? "status" : ""}
                      onChange={e => update(i, { ...rule, prefix: rule.prefix.map((v, n) => n === part ? e.target.value : v) })}/>
                    {part > 0 && <button type="button" className="cy-icon-btn" aria-label={label("移除参数 ", "Remove argument ") + part}
                      onClick={() => update(i, { ...rule, prefix: rule.prefix.filter((_, n) => n !== part) })}><IconTrash size={12}/></button>}
                  </span>
                </label>)}
                {rule.prefix.length < 8 && <button type="button" className="cy-btn cy-btn-sm" onClick={() => update(i, { ...rule, prefix: [...rule.prefix, ""] })}>
                  <IconPlus size={12}/>{label("增加参数", "Add argument")}
                </button>}
              </div>
              <label>{label("备注", "Note")}
                <input className="cy-input" value={rule.note ?? ""} onChange={e => update(i, { ...rule, note: e.target.value || undefined })}/>
              </label>
            </> : <>
              <div className="cy-rule-prefix">
                <label>{label("触发事件", "Event")}
                  <CustomSelect value={rule.event} disabled={busy} ariaLabel={label("触发事件", "Event")}
                    options={(supported ? hookEvents : [rule.event, ...hookEvents]).map(value => ({ value, label: value }))}
                    onChange={event => update(i, { ...rule, event, matcher: event.endsWith("ToolUse") ? rule.matcher : undefined })}/>
                </label>
                {rule.event.endsWith("ToolUse") && <label>{label("匹配工具", "Tool matcher")}
                  <input className="cy-input cy-mono" placeholder="read_file|list_files" value={rule.matcher ?? ""}
                    onChange={e => update(i, { ...rule, matcher: e.target.value || undefined })}/>
                </label>}
                <label>{label("超时（秒）", "Timeout (s)")}
                  <input className="cy-input" type="number" min={1} max={60} value={rule.timeout_seconds || ""}
                    onChange={e => update(i, { ...rule, timeout_seconds: Number(e.target.value) })}/>
                </label>
              </div>
              <label>{label("执行命令", "Command")}
                <textarea className="cy-input cy-mono" value={rule.command} rows={3} spellCheck={false}
                  onChange={e => update(i, { ...rule, command: e.target.value })}/>
              </label>
            </>}
            {invalid[i] && <span className="cy-work-error" role="status">{invalid[i]}</span>}
          </div>}
        </div>;
      })}
    </fieldset>}
  </section>;
}
