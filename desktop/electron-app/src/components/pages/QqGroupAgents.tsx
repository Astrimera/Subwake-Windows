import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import {
  qqGroupDraft,
  qqGroupMemberList,
  qqGroups,
  type QqGroupAgent,
  type QqGroupDetail,
  type QqGroupDraft,
  type QqGroupEdit,
} from "../../lib/qqBridge";
import { IconUsers, IconPlus } from "../Icons";
import "../../styles/qq-groups.css";

interface Props {
  active: boolean;
  account: string;
  connected: boolean;
  onLogin: () => void;
  onRefresh: () => void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function failureMessage(code: string, zh: boolean) {
  switch (code) {
    case "group_queue_full":
      return zh
        ? "群队列已满，已保留原消息，空闲后将自动重试。"
        : "Group queue full. The message will be retried automatically when space is available.";
    case "timeout":
      return zh ? "本轮处理超时。" : "Turn timed out.";
    case "model_config":
      return zh ? "请检查总控所选的模型和推理强度。" : "Check the coordinator model and reasoning effort.";
    case "model_rate_limited":
      return zh ? "模型服务已限流，请稍后再试。" : "The model is rate limited. Try again later.";
    case "model_unavailable":
      return zh
        ? "暂时无法连接模型服务，请检查总控模型。"
        : "Model service unavailable. Check the coordinator model.";
    case "model_error":
      return zh
        ? "模型未能完成回复，请在模型设置中测试连接。"
        : "The model did not finish. Test its connection in settings.";
    case "conflict":
    case "qq_connection":
      return zh ? "请检查 QQ 小号登录状态和群配置。" : "Check the bot login and group settings.";
    default:
      return (zh ? "处理失败" : "Processing failed") + " (" + code + ")";
  }
}

function History({ id, active, zh }: { id: string; active: boolean; zh: boolean }) {
  const [data, setData] = useState<QqGroupDetail>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const next = await qqGroups.detail(id, controller.signal);
        if (!controller.signal.aborted) {
          setData(next);
          setError("");
        }
      } catch (e) {
        if (!controller.signal.aborted) setError(message(e));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void load(), 2500);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, active]);
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p>{zh ? "正在读取…" : "Loading…"}</p>;
  const states = zh
    ? {
        sent: "已发送",
        running: "思考中",
        queued: "排队中",
        cancelled: "已取消",
        failed: "失败",
        sending: "发送中",
        uncertain: "发送结果未知，未重发",
      }
    : {
        sent: "Sent",
        running: "Thinking",
        queued: "Queued",
        cancelled: "Cancelled",
        failed: "Failed",
        sending: "Sending",
        uncertain: "Delivery uncertain, not retried",
      };
  return (
    <div className="cy-qq-group-history">
      {data.memory && (
        <p>
          <b>{zh ? "群记忆" : "Group memory"}</b> {data.memory}
        </p>
      )}
      {data.plan.length > 0 && (
        <div>
          <b>{zh ? "当前计划" : "Current plan"}</b>
          {data.plan.map((item, i) => (
            <p key={i}>
              {item.status === "completed" ? "✓" : item.status === "in_progress" ? "◉" : "○"} {item.step}
            </p>
          ))}
        </div>
      )}
      <b>{zh ? "最近对话" : "Recent messages"}</b>
      {data.turns.length === 0 && <p>{zh ? "还没有符合触发条件的消息。" : "No matching messages yet."}</p>}
      {[...data.turns].reverse().map((t) => (
        <article key={t.seq}>
          <header>
            <strong>{t.nickname || t.sender}</strong>
            <time>{new Date(t.created_at).toLocaleString(zh ? "zh-CN" : "en-US")}</time>
            <span
              className="cy-tag"
              data-tone={
                t.state === "sent"
                  ? "mint"
                  : t.state === "failed" || t.state === "uncertain"
                    ? "warn"
                    : undefined
              }
            >
              {t.error === "group_queue_full" ? (zh ? "等待重试" : "Retry pending") : states[t.state]}
            </span>
          </header>
          <p>{t.text}</p>
          {t.reply && <p className="cy-qq-group-answer">{t.reply}</p>}
          {t.state === "uncertain" ? (
            <small>
              {zh ? "请先核对群里的实际消息，避免重复发送。" : "Check the group before retrying."}
            </small>
          ) : t.error ? (
            <small>{failureMessage(t.error, zh)}</small>
          ) : null}
        </article>
      ))}
    </div>
  );
}

export function QqGroupAgents({ active, account, connected, onLogin, onRefresh }: Props) {
  const zh = useI18n().locale === "zh-CN";
  const [list, setList] = useState<QqGroupAgent[]>([]);
  const [model, setModel] = useState("");
  const editor = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<QqGroupDraft | null>(null);
  const [expanded, setExpanded] = useState("");
  const [removing, setRemoving] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!active || busy) return;
    const ctrl = new AbortController();
    qqGroups
      .list(ctrl.signal)
      .then(({ groups, coordinator }) => {
        if (!ctrl.signal.aborted) {
          setList(groups);
          setModel([coordinator?.model, coordinator?.effort].filter(Boolean).join(" · "));
          setLoaded(true);
        }
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(message(e));
      });
    return () => ctrl.abort();
  }, [active, busy, reload]);
  const edit = (agent?: QqGroupAgent) => {
    setError("");
    setRemoving("");
    setDraft(qqGroupDraft(account, agent));
    requestAnimationFrame(() => editor.current?.scrollIntoView({ block: "nearest" }));
  };
  async function change(input: QqGroupEdit | string) {
    setBusy(true);
    setError("");
    try {
      const { groups } = await (typeof input === "string" ? qqGroups.remove(input) : qqGroups.save(input));
      setList(groups);
      setDraft(null);
      setRemoving("");
      onRefresh();
      if (typeof input === "string" && input === expanded) setExpanded("");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const form = draft ?? (loaded && account && list.length === 0 ? qqGroupDraft(account) : null);
  const number = /^[1-9]\d{4,15}$/;
  const allowed = form && qqGroupMemberList(form);
  const valid = !!form && form.account === account && number.test(form.group_id) && allowed !== null;
  const clearsList = form?.members.all && list.some((a) => a.id === form.id && a.members.length > 0);
  const allMembersLabel = zh ? "允许所有群成员对话" : "Allow all group members to chat";
  const label = zh ? "群聊分身" : "Group agents";
  return (
    <section className="cy-cu-subcard cy-qq-groups" role="tabpanel" aria-label={label}>
      <div className="cy-cu-subcard-head">
        <div className="cy-cu-subcard-title">
          <IconUsers size={14} />
          {label}
        </div>
        {account && (
          <span className="cy-tag">
            {zh ? "小号" : "Bot"} {account}
          </span>
        )}
      </div>
      <p className="cy-cu-scope-hint">
        {zh
          ? "各群独立保存对话、计划和记忆。分身沿用总控的名字和模型，不能访问私聊、项目或电脑。"
          : "Each group keeps its own chat, plan and notes. It shares the coordinator's name and model, with no access to private chats, projects or the computer."}
      </p>
      {loaded && (
        <div className="cy-qq-group-line">
          <span>{zh ? "总控模型" : "Coordinator model"}</span>
          <strong>{model || (zh ? "请先为总控选择模型" : "Select a coordinator model first")}</strong>
        </div>
      )}
      {!account ? (
        <div className="cy-qq-group-line">
          <span>
            {zh ? "请先登录已加入该群的 QQ 小号。" : "Sign in with a QQ account that has joined the group."}
          </span>
          <button type="button" className="cy-btn cy-btn-sm" onClick={onLogin}>
            {zh ? "去登录" : "Sign in"}
          </button>
        </div>
      ) : null}
      {account && !connected && (
        <p className="cy-cu-scope-hint">
          {zh
            ? "保存后请在上方开启连接，并确保小号已加入目标群。"
            : "After saving, connect above and make sure the bot is a group member."}
        </p>
      )}
      {list.map((agent) => {
        const current = account === agent.account;
        const online = current && agent.enabled && connected;
        return (
          <div className="cy-qq-binding-row" key={agent.id}>
            <div className="cy-qq-group-line">
              <div className="cy-qq-binding-who">
                <strong>{agent.label || agent.group_id}</strong>
                {agent.label && <span className="cy-mono">{agent.group_id}</span>}
                <span className="cy-tag" data-tone={online ? "mint" : undefined}>
                  {!current
                    ? (zh ? "其他小号 " : "Other bot ") + agent.account
                    : !agent.enabled
                      ? zh
                        ? "已暂停"
                        : "Paused"
                      : online
                        ? zh
                          ? "监听中"
                          : "Listening"
                        : zh
                          ? "待连接"
                          : "Offline"}
                </span>
              </div>
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                aria-expanded={expanded === agent.id}
                onClick={() => setExpanded(expanded === agent.id ? "" : agent.id)}
              >
                {expanded === agent.id ? (zh ? "收起" : "Hide") : zh ? "查看对话" : "View chat"}
              </button>
            </div>
            <div className="cy-qq-group-line">
              <span>
                {agent.trigger_mode === "all"
                  ? zh
                    ? "每条文字消息"
                    : "All text"
                  : zh
                    ? "参考前文，仅 @ 时回复"
                    : "Read context, reply to mentions"}{" "}
                ·{" "}
                {agent.members.length
                  ? zh
                    ? "仅指定的 " + agent.members.length + " 名成员"
                    : agent.members.length + (agent.members.length === 1 ? " member" : " members")
                  : zh
                    ? "全群可对话"
                    : "All members"}
              </span>
              <div className="cy-qq-binding-actions">
                {current && (
                  <>
                    <button
                      className="cy-btn cy-btn-sm"
                      type="button"
                      disabled={busy || !!draft}
                      onClick={() => void change({ ...agent, enabled: !agent.enabled })}
                    >
                      {agent.enabled ? (zh ? "暂停" : "Pause") : zh ? "恢复" : "Resume"}
                    </button>
                    <button
                      className="cy-btn cy-btn-sm"
                      type="button"
                      disabled={busy || !!draft}
                      onClick={() => edit(agent)}
                    >
                      {zh ? "编辑" : "Edit"}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="cy-btn cy-btn-sm cy-btn-warn-soft"
                  disabled={busy || !!draft}
                  onClick={() => setRemoving(agent.id)}
                >
                  {zh ? "移除" : "Remove"}
                </button>
              </div>
            </div>
            {removing === agent.id && (
              <div className="cy-qq-group-line" role="alert">
                <span>
                  {zh
                    ? "移除将清空本地群对话、计划和记忆。"
                    : "Remove the agent and its local messages, plan and memory?"}
                </span>
                <button
                  className="cy-btn cy-btn-sm"
                  type="button"
                  disabled={busy}
                  onClick={() => setRemoving("")}
                >
                  {zh ? "取消" : "Cancel"}
                </button>
                <button
                  className="cy-btn cy-btn-sm cy-btn-warn-soft"
                  type="button"
                  disabled={busy}
                  onClick={() => void change(agent.id)}
                >
                  {zh ? "确认移除" : "Confirm removal"}
                </button>
              </div>
            )}
            {expanded === agent.id && <History active={active} id={agent.id} zh={zh} />}
          </div>
        );
      })}
      {form ? (
        <form
          ref={editor}
          className="cy-qq-form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && valid) void change({ ...form, label: form.label.trim(), members: allowed });
          }}
        >
          <label className="cy-qq-field">
            <span>{zh ? "群号" : "Group number"}</span>
            <input
              className="cy-input"
              disabled={busy || !!form.id}
              value={form.group_id}
              inputMode="numeric"
              maxLength={16}
              placeholder={zh ? "输入 QQ 群号" : "QQ group number"}
              onChange={(e) => setDraft({ ...form, group_id: e.target.value.trim() })}
            />
          </label>
          <label className="cy-qq-field">
            <span>{zh ? "群备注" : "Name"}</span>
            <input
              className="cy-input"
              disabled={busy}
              maxLength={60}
              value={form.label}
              placeholder={zh ? "选填" : "Optional"}
              onChange={(e) => setDraft({ ...form, label: e.target.value })}
            />
          </label>
          <label className="cy-qq-group-line cy-qq-field-full cy-qq-group-access">
            <strong>{allMembersLabel}</strong>
            <button
              type="button"
              role="switch"
              className="cy-switch cy-switch-sm"
              aria-label={allMembersLabel}
              aria-checked={form.members.all}
              disabled={busy}
              onClick={() => setDraft({ ...form, members: { ...form.members, all: !form.members.all } })}
            >
              <span className="cy-switch-thumb" />
            </button>
          </label>
          {clearsList && (
            <p className="cy-cu-scope-hint cy-qq-field-full" role="status">
              {zh
                ? "保存后将清空本群的指定成员名单，不影响私聊白名单。"
                : "Saving clears this group's member list. Private chat permissions stay unchanged."}
            </p>
          )}
          {!form.members.all && (
            <label className="cy-qq-field cy-qq-field-full">
              <span>{zh ? "指定成员 QQ 号（1–100 人）" : "Member QQ numbers (1–100 people)"}</span>
              <input
                className="cy-input"
                required
                value={form.members.text}
                disabled={busy}
                aria-invalid={allowed === null && !!form.members.text}
                placeholder={
                  zh ? "至少填写一个 QQ 号，多个用逗号分隔" : "Enter one or more numbers, separated by commas"
                }
                onChange={(e) => setDraft({ ...form, members: { all: false, text: e.target.value } })}
              />
            </label>
          )}
          <label className="cy-qq-field cy-qq-field-full">
            <span>{zh ? "触发方式" : "Respond to"}</span>
            <select
              className="cy-input"
              disabled={busy}
              value={form.trigger_mode}
              onChange={(e) =>
                setDraft({ ...form, trigger_mode: e.target.value === "all" ? "all" : "mention" })
              }
            >
              <option value="mention">
                {zh ? "参考群聊前文，仅在 @ 小号时回复" : "Read recent chat, reply only when mentioned"}
              </option>
              <option value="all">
                {zh ? "无需 @，回复每条文字消息" : "Every text message, no mention needed"}
              </option>
            </select>
          </label>
          <label className="cy-qq-field cy-qq-field-full">
            <span>{zh ? "分身职责（选填）" : "Responsibilities (optional)"}</span>
            <textarea
              className="cy-input"
              rows={2}
              maxLength={1000}
              disabled={busy}
              value={form.instructions ?? ""}
              onChange={(e) => setDraft({ ...form, instructions: e.target.value })}
              placeholder={
                zh
                  ? "例如，整理讨论结论，跟踪待办。请勿填写隐私信息。"
                  : "Summarize decisions and track open tasks. Avoid private information."
              }
            />
          </label>
          <p className="cy-cu-scope-hint cy-qq-field-full">
            {form.trigger_mode === "all"
              ? zh
                ? "每条符合条件的文字消息都会调用模型并在群里公开回复，可能产生较多费用。"
                : "Each matching text message calls the model and posts a public reply. This can increase costs."
              : zh
                ? "普通文字仅在本地缓存。有人 @ 小号提问时，才会把允许对话的成员在最近 24 小时内发的最多 32 条前文一并发给模型。回复对全群可见。"
                : "Ordinary text stays local until a mention. The model then receives up to 32 recent messages from allowed members in the last 24 hours. Replies are visible to the group."}
          </p>
          {form.id && (
            <p className="cy-cu-scope-hint cy-qq-field-full">
              {zh
                ? "保存修改将清空本群的普通消息缓存，并取消尚未发送的回复。"
                : "Saving clears this group's cached background messages and cancels pending replies."}
            </p>
          )}
          {form.group_id && !number.test(form.group_id) && (
            <span className="cy-qq-field-full" role="alert">
              {zh ? "请填写 5–16 位有效群号。" : "Enter a valid 5–16 digit group number."}
            </span>
          )}
          {allowed === null && form.members.text && (
            <span className="cy-qq-field-full" role="alert">
              {zh
                ? "请填写 1–100 个有效的成员 QQ 号（5–16 位），不要包含小号自己。"
                : "Enter 1–100 valid 5–16 digit QQ numbers, excluding the bot."}
            </span>
          )}
          <div className="cy-qq-field-full cy-qq-binding-actions">
            {list.length > 0 && (
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={busy}
                onClick={() => {
                  setDraft(null);
                  setError("");
                }}
              >
                {zh ? "取消" : "Cancel"}
              </button>
            )}
            <button type="submit" className="cy-btn cy-btn-sm cy-btn-primary" disabled={busy || !valid}>
              {form.id ? (zh ? "保存修改" : "Save") : zh ? "接入群聊" : "Add group"}
            </button>
          </div>
        </form>
      ) : account && loaded ? (
        <div>
          <button
            className="cy-btn cy-btn-sm cy-btn-primary"
            disabled={busy}
            type="button"
            onClick={() => edit()}
          >
            <IconPlus size={12} />
            {zh ? "接入群聊" : "Add group"}
          </button>
        </div>
      ) : null}
      {error && (
        <div role="alert" className="cy-qq-group-line">
          <span>{error}</span>
          <button
            className="cy-btn cy-btn-sm"
            type="button"
            onClick={() => {
              setDraft(null);
              setError("");
              setReload((n) => n + 1);
            }}
          >
            {zh ? "重新加载" : "Reload"}
          </button>
        </div>
      )}
    </section>
  );
}
