import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import type { ContextUsage, V1Event } from "../types/protocol";

function contextEvent(event: V1Event, previous: ContextUsage | null): ContextUsage | null {
  const d = event.data;
  if (event.kind === "chat.rewound") return null;
  if (!d || d.silent || typeof d.model_id !== "string") return previous;
  const usage = d.usage as Record<string, number> | undefined;
  const used = event.kind === "model.completed"
    ? usage?.total_tokens ?? (usage?.input_tokens != null ? usage.input_tokens + (usage.output_tokens ?? 0) : null)
    : event.kind === "context.compacted" ? d.tokens_after : d.used;
  if (typeof used !== "number" || used < 0 || !Number.isFinite(used)) return previous;
  const last = previous?.model_id === d.model_id ? previous : null;
  return {
    model_id: d.model_id, used, estimated: event.kind !== "model.completed",
    trigger: typeof d.trigger === "number" ? d.trigger : last?.trigger,
    window: event.kind === "context.estimated" && typeof d.window === "number" ? d.window : last?.window,
  };
}

export function ContextMeter({ chatId, modelId, windowTokens }: {
  chatId: string; modelId: string; windowTokens: number;
}) {
  const zh = useI18n().locale === "zh-CN";
  const [usage, setUsage] = useState<ContextUsage | null>(null);
  const [position, setPosition] = useState<{ left: number; bottom: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let revision = 0;
    let active = true;
    const load = () => {
      const current = ++revision;
      void v1Api.chatContext(chatId).then(({ context_usage }) => {
        if (active && current === revision) setUsage(context_usage ?? null);
      }).catch(() => {});
    };
    const off = desktopBridge.onV1Event((event) => {
      if (event.chat_id !== chatId || !["context.estimated", "context.compacted", "model.completed", "chat.rewound"].includes(event.kind)) return;
      revision++;
      setUsage((previous) => contextEvent(event, previous));
    });
    const status = desktopBridge.onV1StreamStatus((s) => {
      if (s.state === "resync" || s.state === "connected") load();
    });
    load();
    return () => { active = false; off(); status(); };
  }, [chatId]);
  useEffect(() => { setPosition(null); }, [modelId]);
  useEffect(() => {
    if (!position) return;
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
  if (!usage || usage.model_id !== modelId || windowTokens <= 0) return null;
  const pct = Math.round(100 * usage.used / windowTokens);
  const label = zh ? "上下文占用" : "Context used";
  const used = (usage.estimated ? "≈ " : "") + usage.used.toLocaleString();
  const total = windowTokens.toLocaleString();
  const remaining = Math.max(0, windowTokens - usage.used).toLocaleString();
  const title = label + " " + pct + "% · " + used + " / " + total + " tokens";
  return (
    <>
      <button type="button" ref={button} className="cy-context-meter"
        aria-label={title} aria-expanded={!!position} title={title}
        data-warning={pct >= 85}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setPosition(position ? null : {
            left: Math.max(8, Math.min(rect.right - 220, window.innerWidth - 260)),
            bottom: Math.max(8, window.innerHeight - rect.top + 10),
          });
        }}>
        <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" opacity=".22" strokeWidth="2.4" />
          <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2.4"
            pathLength="100" strokeDasharray={Math.min(100, pct) + " 100"} transform="rotate(-90 10 10)" />
        </svg>
        <span>{pct}%</span>
      </button>
      {position && createPortal(
        <div ref={panel} role="status" className="cy-context-details" style={position}>
          <div><strong>{label}</strong><strong>{pct}%</strong></div>
          <div>{usage.estimated ? (zh ? "本次估算" : "Estimated") : (zh ? "上次请求" : "Last request")}<span>{used} / {total}</span></div>
          <div>{zh ? "剩余" : "Remaining"}<span>{remaining} tokens</span></div>
          {usage.trigger && usage.window === windowTokens ?
            <div>{zh ? "自动压缩阈值" : "Auto-compact at"}<span>{usage.trigger.toLocaleString()}</span></div> : null}
        </div>, document.body)}
    </>
  );
}
