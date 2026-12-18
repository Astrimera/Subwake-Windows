import { useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { workApi } from "../../lib/responsibilities";
import type { V1ImChannelSummary } from "../../types/protocol";
import { CustomSelect } from "../CustomSelect";
import type { WorkCopy } from "./WorkPanel";
import type { WorkDecision } from "./WorkActionDialog";

function channelDraft(channel?: V1ImChannelSummary) {
  return {
    original: channel,
    name: channel?.name ?? "",
    kind: channel?.kind ?? "feishu",
    endpoint: "",
    secret: "",
    clear: false,
    kinds: channel?.notify_kinds ?? ["ask", "notice"],
  };
}

export function NotificationChannels({ channels, busy, copy, failed, refresh, perform, decide }: {
  channels: V1ImChannelSummary[];
  busy: boolean;
  copy: WorkCopy;
  failed: boolean;
  refresh: () => Promise<void>;
  perform: (action: () => Promise<void>, message?: string) => Promise<void>;
  decide: (decision: WorkDecision) => void;
}) {
  const { locale, t } = useI18n();
  const label = (cn: string, en: string) => locale === "zh-CN" ? cn : en;
  const [draft, setDraft] = useState(() => channelDraft());
  const nameInput = useRef<HTMLInputElement>(null);
  const original = draft.original;
  const stale = original && !channels.some(ch => ch.id === original.id && ch.updated_at === original.updated_at);
  const changing = original && (draft.kind !== original.kind || !!draft.endpoint.trim());
  const bytes = new TextEncoder().encode(draft.name.trim()).length;
  const kinds = [
    ["ask", label("待决定", "Questions")],
    ["notice", label("重要通知", "Notices")],
    ["fyi", label("进度更新", "Progress")],
  ];
  const valid = !busy && !failed && !stale && !!bytes && bytes <= 120 && draft.kinds.length > 0 &&
    (original || draft.endpoint.trim());
  const dirty = Boolean(original || draft.name || draft.endpoint || draft.secret);
  function save() {
    if (!valid) return;
    void perform(async () => {
      const body = {
        kind: draft.kind, name: draft.name.trim(), notify_kinds: draft.kinds,
        endpoint_url: draft.endpoint.trim() || undefined, secret: draft.secret.trim() || undefined,
        clear_secret: draft.clear, enabled: original?.enabled ?? true,
      };
      if (original) {
        await workApi.updateImChannel(original.id, { ...body, expected_updated_at: original.updated_at });
      } else {
        await workApi.createImChannel(body);
      }
      setDraft(channelDraft());
    }, copy.saved);
  }
  return <section className="cy-work-im-section" aria-label={copy.imChannelsTitle}>
    {failed && <div role="alert" className="cy-work-actions">
      <span>{label("未能读取通知渠道。", "Could not load notification channels.")}</span>
      <button type="button" className="cy-btn cy-btn-sm" onClick={() => void refresh()}>{t("app.retry")}</button>
    </div>}
    <div className="cy-work-im-list">
      {!failed && !channels.length && <p className="cy-work-muted">{copy.imEmpty}</p>}
      {channels.map(ch => <div key={ch.id} className="cy-work-im-row">
        <div>
          <strong>{ch.name}</strong>{" "}
          <span className="cy-work-mini-badge">{ch.kind}</span>
          {ch.has_secret && <span className="cy-work-mini-badge is-mint">{label("已配置密钥", "Has secret")}</span>}
          {!ch.enabled && <span className="cy-work-mini-badge">{label("已停用", "Disabled")}</span>}
          <p className="cy-work-muted cy-mono">{ch.endpoint_url}</p>
          <p className="cy-work-muted">{kinds.filter(([key]) => ch.notify_kinds.includes(key)).map(([, title]) => title).join(" · ")}</p>
        </div>
        <div className="cy-work-actions">
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy || failed || !ch.enabled}
            onClick={() => void perform(async () => { await workApi.testImChannel(ch); },
              label("测试消息已发送", "Test card sent"))}>{copy.imTest}</button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy || failed || original?.id === ch.id}
            onClick={() => void perform(async () => {
              await workApi.updateImChannel(ch.id, {
                kind: ch.kind, name: ch.name, notify_kinds: ch.notify_kinds,
                enabled: !ch.enabled, expected_updated_at: ch.updated_at,
              });
            }, copy.saved)}>{ch.enabled ? label("停用", "Disable") : label("启用", "Enable")}</button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy || failed || dirty}
            title={dirty ? label("请先保存或取消当前编辑", "Save or cancel the current edits first") : copy.edit}
            onClick={() => {
              setDraft(channelDraft(ch));
              nameInput.current?.focus();
            }}>{copy.edit}</button>
          <button type="button" className="cy-btn cy-btn-sm cy-work-btn-danger" disabled={busy || failed || original?.id === ch.id}
            onClick={() => decide({
              title: ch.name, label: copy.imDelete,
              detail: label("删除后此渠道将不再接收通知。可以选择停用以保留配置。",
                "This channel will stop receiving notifications. Disable it to keep its configuration."),
              action: () => void perform(async () => { await workApi.deleteImChannel(ch); }, copy.deletedWork),
            })}>{copy.imDelete}</button>
        </div>
      </div>)}
    </div>
    <form className="cy-work-im-form" onSubmit={event => { event.preventDefault(); save(); }}>
      <label className="cy-work-field"><span>{copy.imKind}</span>
        <CustomSelect value={draft.kind} ariaLabel={copy.imKind} disabled={busy}
          options={[
            { value: "feishu", label: label("飞书", "Feishu / Lark") },
            { value: "dingtalk", label: label("钉钉", "DingTalk") },
            { value: "wecom", label: label("企业微信", "WeCom") },
            { value: "slack", label: "Slack" },
            { value: "discord", label: "Discord" },
            { value: "webhook", label: label("通用 Webhook", "Generic Webhook") },
          ]}
          onChange={kind => setDraft({ ...draft, kind })} />
      </label>
      <label className="cy-work-field"><span>{copy.imName}</span>
        <input ref={nameInput} required maxLength={120} disabled={busy} value={draft.name} aria-invalid={bytes > 120}
          onChange={e => setDraft({ ...draft, name: e.target.value })}/>
      </label>
      <label className="cy-work-field is-wide"><span>{copy.imEndpoint}</span>
        <input type="url" required={!original} autoComplete="off" disabled={busy} spellCheck={false}
          placeholder={original ? label("留空保留现有地址", "Leave blank to keep ") + " · " + original.endpoint_url : "https://..."}
          value={draft.endpoint} onChange={e => setDraft({ ...draft, endpoint: e.target.value })}/>
      </label>
      <label className="cy-work-field is-wide"><span>{copy.imSecret}</span>
        <input type="password" autoComplete="new-password" value={draft.secret} disabled={busy || draft.clear}
          placeholder={original?.has_secret && !changing && !draft.clear ? label("留空保留现有密钥", "Leave blank to keep the current secret") : ""}
          onChange={e => setDraft({ ...draft, secret: e.target.value })}/>
      </label>
      {original?.has_secret && <>
        {changing && !draft.secret.trim() && <p className="cy-work-muted is-wide" role="status">
          {label("更换平台或地址后，旧密钥不会随之转移。如需签名，请填写新密钥。",
            "Changing the destination or platform clears the old secret. Enter a new one to sign requests.")}
        </p>}
        <label className="cy-work-clear-secret is-wide">
          <input type="checkbox" checked={draft.clear} disabled={busy}
            onChange={e => setDraft({ ...draft, clear: e.target.checked, secret: "" })}/>
          {label("移除原密钥", "Remove existing secret")}
        </label>
      </>}
      <fieldset className="cy-work-days is-wide" disabled={busy}>
        <legend>{label("接收内容", "Notify me about")}</legend>
        {kinds.map(([key, title]) => <label key={key}>
          <input type="checkbox" checked={draft.kinds.includes(key)} onChange={e => setDraft({
            ...draft, kinds: e.target.checked ? [...draft.kinds, key] : draft.kinds.filter(k => k !== key),
          })}/>{title}
        </label>)}
      </fieldset>
      {bytes > 120 && <span className="cy-work-error is-wide" role="alert">{copy.imName} · {bytes} / 120 {label("字节", "bytes")}</span>}
      {!draft.kinds.length && <p className="cy-work-muted is-wide">{label("请至少选择一种通知。", "Select a notification type.")}</p>}
      {stale && <p className="cy-work-error is-wide" role="alert">
        {label("渠道已修改或删除。请取消当前编辑并核对最新配置。", "This channel changed. Cancel and review its current settings.")}
      </p>}
      <div className="cy-work-actions is-wide">
        <button type="submit" className="cy-btn cy-btn-primary cy-btn-sm" disabled={!valid}>{original ? copy.save : copy.imAdd}</button>
        {dirty && <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
          onClick={() => setDraft(channelDraft())}>{copy.cancel}</button>}
      </div>
    </form>
  </section>;
}
