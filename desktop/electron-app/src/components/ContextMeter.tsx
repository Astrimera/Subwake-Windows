import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import { activityForChat, contextPercent, observeContext } from "../lib/contextActivity";
import { IconRefresh } from "./Icons";
import { RunUsageDetails } from "./RunUsageDetails";
import type { ContextUsage, V1Event } from "../types/protocol";

function contextEvent(event: V1Event, previous: ContextUsage | null): ContextUsage | null {
  const d = event.data;
  if (event.kind === "chat.rewound") return d?.mode === "files" ? previous : null;
  if (!d || d.silent || typeof d.model_id !== "string") return previous;
  const usage = d.usage as Record<string, number> | undefined;
  const input = usage?.input_tokens ?? usage?.prompt_tokens;
  const used = event.kind === "model.completed"
    ? usage?.total_tokens ?? (input != null ? input + (usage?.output_tokens ?? usage?.completion_tokens ?? 0) : null)
    : event.kind === "context.compacted" ? d.tokens_after : d.used;
  if ((typeof used !== "number" || used < 0 || !Number.isFinite(used))
    && !(event.kind === "model.completed" && used == null)) return previous;
  const last = (previous?.window_model_id ?? previous?.model_id) === d.model_id ? previous : null;
  return {
    model_id: d.model_id, used: typeof used === "number" ? used : null, estimated: event.kind !== "model.completed",
    trigger: typeof d.trigger === "number" ? d.trigger : last?.trigger,
    trigger_ceiling: event.kind === "context.estimated" ? undefined : last?.trigger_ceiling,
    window: event.kind === "context.estimated" && typeof d.window === "number" ? d.window : last?.window,
  };
}

export function ContextMeter({ chatId, modelId, windowTokens }: {
  chatId: string; modelId: string; windowTokens: number;
}) {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const [measurement, setUsage] = useState<ContextUsage | null>(null);
  const usage = (measurement?.window_model_id ?? measurement?.model_id) === modelId ? measurement : null;
  const activity = useSyncExternalStore(observeContext, () => activityForChat(chatId));
  const { pending, saved, restored } = activity ?? {};
  const [now, setNow] = useState(Date.now);
  const [position, setPosition] = useState<{ left: number; bottom: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const openedFromKeyboard = useRef(false);
  useEffect(() => {
    if (!pending || !position) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pending, position]);
  useEffect(() => {
    setUsage(null);
    let revision = 0;
    let active = true;
    let knownWindow = false;
    const load = () => {
      const current = ++revision;
      void v1Api.chatContext(chatId, modelId).then(({ context_usage }) => {
        if (active && current === revision) {
          knownWindow = context_usage?.window === windowTokens;
          setUsage(context_usage ?? null);
        }
      }).catch(() => {});
    };
    const off = desktopBridge.onV1Event((event) => {
      if (event.chat_id === chatId && (event.kind === "chat.messages_deleted" || event.kind === "chat.messages_restored")) {
        setUsage(null);
        load();
        return;
      }
      if (event.kind === "agent_architecture.changed" || (event.kind === "chat.updated" && event.chat_id === chatId)) {
        load();
        return;
      }
      if (event.chat_id !== chatId || !["context.estimated", "context.compacted", "model.completed", "chat.rewound"].includes(event.kind)) return;
      revision++;
      if (event.data?.model_id && event.data.model_id !== modelId) {
        if (event.kind === "model.completed") load();
        return;
      }
      setUsage((previous) => contextEvent(event, previous));
      if (event.kind === "context.estimated") knownWindow = true;
      if (!knownWindow && event.kind === "model.completed") load();
    });
    const status = desktopBridge.onV1StreamStatus((s) => {
      if (s.state === "resync" || s.state === "connected") load();
    });
    load();
    return () => { active = false; off(); status(); };
  }, [chatId, modelId, windowTokens]);
  useEffect(() => { setPosition(null); }, [chatId, modelId]);
  useEffect(() => {
    if (!position) return;
    if (openedFromKeyboard.current) panel.current?.focus({ preventScroll: true });
    const close = () => setPosition(null);
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!button.current?.contains(target) && !panel.current?.contains(target)) close();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") { close(); button.current?.focus(); }
    };
    window.addEventListener("resize", close);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("resize", close);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [position]);
  if ((!usage && !pending) || windowTokens <= 0) return null;
  const priorModel = usage && usage.model_id !== modelId;
  const pct = usage?.used != null ? 100 * usage.used / windowTokens : 0;
  const pctLabel = usage?.used != null ? contextPercent(usage.used, windowTokens) : "—";
  const label = usage?.history_only ? t("historyRange.historyTokens") : priorModel ? (zh ? "按上次用量估算" : "Based on previous usage") : zh ? "上下文占用" : "Context used";
  const used = usage?.used != null ? (usage.estimated || priorModel ? "≈ " : "") + usage.used.toLocaleString() : "—";
  const total = windowTokens.toLocaleString();
  const remaining = Math.max(0, windowTokens - (usage?.used ?? 0)).toLocaleString();
  const trigger = usage?.window === windowTokens ? usage.trigger : undefined;
  const difference = usage?.used != null && trigger && !priorModel && !usage.history_only ? trigger - usage.used : null;
  const title = pending ? t("activity.compacting", { count: pending.attempt })
    : usage?.used == null ? (zh ? "上次请求未返回上下文占用，查看本轮用量" : "Context size unavailable. View run usage")
    : label + " " + pctLabel + " · " + used + " / " + total + " tokens";
  const source = restored && {
    exact: zh ? "原始检查点" : "Original checkpoint",
    portable: zh ? "可迁移摘要" : "Portable summary",
    recovery: zh ? "本地恢复记录" : "Local recovery",
    history: zh ? "分段历史" : "Archived history",
  }[restored.source];
  const savedKind = saved && {
    codex_remote_v2: zh ? "服务端压缩" : "Provider compaction",
    codex_local: zh ? "模型摘要" : "Model summary",
    codex_recovery: zh ? "本地恢复" : "Local recovery",
    codex_history: zh ? "分段历史" : "Archived history",
  }[saved.mode];
  const time = (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  return (
    <>
      <button type="button" ref={button} className="cy-context-meter"
        aria-label={title} aria-expanded={!!position} title={title}
        aria-controls={position ? panelId : undefined} aria-haspopup="dialog"
        data-warning={pct >= 85 || (difference !== null && difference <= 0)}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          openedFromKeyboard.current = event.detail === 0;
          setPosition(position ? null : {
            left: Math.max(8, Math.min(rect.right - 302, window.innerWidth - 352)),
            bottom: Math.max(8, window.innerHeight - rect.top + 10),
          });
        }}>
        {pending ? <IconRefresh size={14} className="cy-spin" /> : <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" opacity=".22" strokeWidth="2.4" />
          <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2.4"
            pathLength="100" strokeDasharray={Math.min(100, pct) + " 100"} transform="rotate(-90 10 10)" />
        </svg>}
        <span>{pending ? (zh ? "压缩中" : "Compacting") : pctLabel}</span>
      </button>
      {position && createPortal(
        <div ref={panel} id={panelId} role="dialog" tabIndex={-1}
          aria-label={zh ? "上下文与用量" : "Context and usage"} className="cy-context-details" style={{
          ...position, maxHeight: `calc(100vh - ${position.bottom + 8}px)`
        }}>
          {pending && <div>
            <strong>{title}</strong>
            <span aria-live="off">{Math.max(0, Math.floor((now - pending.since) / 1000))} s</span>
          </div>}
          {usage && <>
            <div><strong>{label}</strong><strong>{pctLabel}</strong></div>
            <div>{priorModel ? (zh ? "上个模型" : "Previous model") : usage.estimated ? (zh ? "本次估算" : "Estimated") : (zh ? "上次请求" : "Last request")}<span>{used} / {total}</span></div>
            {usage.used == null
              ? <p className="cy-range-estimate">{zh ? "上次请求未返回上下文占用。" : "Context size was unavailable for the last request."}</p>
              : usage.history_only
              ? <p className="cy-range-estimate">{t("historyRange.estimate")}</p>
              : <div>{zh ? "窗口剩余" : "Remaining"}<span>{remaining} tokens</span></div>}
            {usage.trigger_ceiling && usage.window === windowTokens ?
              <div>{zh ? "压缩设置上限" : "Compaction limit"}<span>{usage.trigger_ceiling.toLocaleString()}</span></div> : null}
            {!!trigger && <div>{zh ? "自动压缩阈值" : "Auto-compact at"}<span>{trigger.toLocaleString()}</span></div>}
            {difference !== null && <div>
              {zh ? "距自动压缩" : "Until auto-compaction"}
              <span>{difference > 0 ? "≈ " + difference.toLocaleString() + " tokens" : (zh ? "已达阈值" : "Threshold reached")}</span>
            </div>}
          </>}
          {!usage?.history_only && <RunUsageDetails key={chatId} chatId={chatId} />}
          {restored && <div className="cy-context-checkpoint">
            {zh ? "最近恢复" : "Last restore"}<span>{source} · {time(restored.at)}</span>
          </div>}
          {saved && <>
            <div className={restored ? "" : "cy-context-checkpoint"}>
              {saved.model === modelId
                ? (zh ? "上次压缩" : "Last compaction")
                : (zh ? "上次压缩（其他模型）" : "Last compaction (other model)")}
              <span>{savedKind} · {time(saved.at)}</span>
            </div>
            <div>{zh ? "用量估算" : "Est. tokens"}<span>{saved.before.toLocaleString()} → {saved.after.toLocaleString()}</span></div>
            {saved.elapsed != null && <div>{zh ? "压缩耗时" : "Elapsed"}<span>{saved.elapsed < 100 ? "<0.1" : (saved.elapsed / 1000).toFixed(1)} s</span></div>}
            {saved.mode === "codex_recovery" && <p className="cy-range-estimate">{t("v1.localContextRecovery")}</p>}
          </>}
        </div>, document.body)}
    </>
  );
}
