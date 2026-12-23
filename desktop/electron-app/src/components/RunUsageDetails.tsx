import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { cacheBreakdown, usageScopes, workerOptions, type UsageScope } from "../lib/runUsage";
import { v1Api } from "../lib/v1Client";
import type { RunUsage } from "../types/protocol";

// Mount only while the context popover is visible. Coalesce delegate events
// and never allow simultaneous reads or a reply from a closed conversation.
function useRunUsage(chatId: string) {
  const [usage, setUsage] = useState<RunUsage | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let loading = false;
    let queued = false;
    const schedule = () => {
      if (signal.aborted || timer !== undefined) return;
      if (loading) {
        queued = true;
        return;
      }
      timer = window.setTimeout(load, 750);
    };
    async function load() {
      timer = undefined;
      loading = true;
      try {
        const { run_usage } = await v1Api.chatRunUsage(chatId, signal);
        if (!signal.aborted) setUsage(run_usage ?? null);
      } catch {
        // A temporary disconnect or an older backend must not hide the meter.
        if (!signal.aborted) setUsage(null);
      } finally {
        loading = false;
        if (queued) {
          queued = false;
          schedule();
        }
      }
    }
    const off = desktopBridge.onV1Event((event) => {
      if (event.chat_id === chatId && event.kind === "input.applied") schedule();
      if ((event.kind === "model.completed" || event.kind === "context.usage")
        && (event.chat_id === chatId || event.task_id)) schedule();
    });
    const status = desktopBridge.onV1StreamStatus((s) => {
      if (s.state === "resync" || s.state === "connected") schedule();
    });
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      off();
      status();
    };
  }, [chatId]);
  return usage;
}

export function RunUsageDetails({ chatId }: { chatId: string }) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const usage = useRunUsage(chatId);
  const [scope, setScope] = useState<UsageScope>("total");
  const [workerSeq, setWorkerSeq] = useState<number | null>(null);
  if (!usage) return null;
  const options = usageScopes(usage);
  const active = options.includes(scope) ? scope : "total";
  const workers = active === "workers" ? workerOptions(usage) : [];
  const selected = workers.find((w) => w.seq === workerSeq);
  const counts = selected?.counts ?? usage[active];
  const trace = counts.transport;
  const budget = active === "total" ? usage.task_budget : undefined;
  const prefixLabels: Record<string, [string, string]> = {
    first: ["首次观察", "First observation"], append: ["历史末尾追加", "History appended"],
    same: ["历史未变", "Unchanged history"], edited: ["历史已编辑或撤回", "History revised"],
    compacted: ["上下文已压缩", "Context compacted"], model: ["模型或连接变更", "Model or connection changed"],
    instructions: ["系统指令变更", "Instructions changed"], tools: ["工具列表变更", "Tools changed"],
    settings: ["请求设置变更", "Settings changed"], shorter: ["历史缩短", "Shorter history"],
    history: ["历史中段变更", "History changed"],
  };
  const wireLabels: Record<string, [string, string]> = {
    ws_delta: ["WebSocket 增量", "WebSocket delta"], ws_full: ["WebSocket 全量", "WebSocket full"],
    ws_reconnect: ["WebSocket 重连后全量", "WebSocket reconnect · full"],
    http: ["HTTP 全量", "HTTP full"], http_fallback: ["回退到 HTTP", "HTTP fallback"],
  };
  const { cached, uncached, unknown, rate, partial } = cacheBreakdown(counts);
  const format = (n: number) => n.toLocaleString(locale);
  const labels = zh
    ? { total: "全部", direct: "当前会话", workers: "子代理", last: "上次请求" }
    : { total: "All", direct: "This chat", workers: "Workers", last: "Last request" };
  const percentage = rate === null ? null : rate.toLocaleString(locale, {
    style: "percent", maximumFractionDigits: 1,
  });
  const title = usage.previous
    ? (zh ? "上轮模型用量" : "Previous run usage")
    : (zh ? "本轮模型用量" : "Run usage");
  const workerName = (w: typeof workers[number]) =>
    w.title?.trim() || (zh ? "子代理" : "Worker") + " #" + w.seq;
  return (
    <section className="cy-run-usage" aria-label={title}>
      <div className="cy-usage-line">
        <strong>{title}</strong>
        <span>{format(counts.requests)} {zh ? "次请求" : counts.requests === 1 ? "request" : "requests"}</span>
      </div>
      {options.length > 1 && (
        <div className="cy-usage-switch" role="group" aria-label={zh ? "用量范围" : "Usage scope"}>
          {options.map((key) => (
            <button type="button" aria-pressed={key === active} key={key}
              onClick={() => setScope(key)}>{labels[key]}</button>
          ))}
        </div>
      )}
      {workers.length === 1 && (
        <div className="cy-usage-task" title={workerName(workers[0])}>{workerName(workers[0])}</div>
      )}
      {workers.length > 1 && (
        <select className="cy-usage-worker" aria-label={zh ? "按输入量查看子代理" : "Worker by input volume"}
          value={selected?.seq ?? ""} onChange={(e) => setWorkerSeq(e.target.value ? Number(e.target.value) : null)}>
          <option value="">{zh ? `全部子代理 · ${workers.length} 轮` : `All workers · ${workers.length} runs`}</option>
          {workers.map((w) => (
            <option key={w.seq} value={w.seq}>
              {workerName(w)} · {zh ? "输入" : "Input"} {w.counts.missing_input === w.counts.requests ? "—" : format(w.counts.input)}
            </option>
          ))}
        </select>
      )}
      <dl className="cy-usage-counts">
        <div><dt>{zh ? "输入" : "Input"}</dt><dd>{counts.missing_input === counts.requests ? "—" : format(counts.input)}</dd></div>
        <div><dt>{zh ? "输出" : "Output"}</dt><dd>{counts.missing_output === counts.requests ? "—" : format(counts.output)}</dd></div>
      </dl>
      {!!counts.context_requests && (
        <div className="cy-usage-line">
          <span>{zh
            ? `其中上下文整理 ${format(counts.context_requests)} 次`
            : `Includes ${format(counts.context_requests)} context ${counts.context_requests === 1 ? "request" : "requests"}`}</span>
          <span>{counts.context_tokens ? format(counts.context_tokens) + " tokens" : "—"}</span>
        </div>
      )}
      {rate !== null && (
        <>
          <div className="cy-usage-line">
            <span>{zh ? "输入缓存命中率" : "Input cache hit rate"}</span>
            <strong>{percentage}</strong>
          </div>
          <div className="cy-usage-bar" aria-hidden="true">
            <span style={{ width: `${rate * 100}%` }} />
          </div>
          <div className="cy-usage-line">
            <span>{zh ? "命中" : "Cached"} {format(cached)}</span>
            <span>{zh ? "未命中" : "Uncached"} {format(uncached)}</span>
          </div>
        </>
      )}
      {rate === null && counts.input > 0 && <p>{zh ? "服务未返回缓存统计。" : "Cache data unavailable."}</p>}
      {trace && (
        <details className="cy-usage-diagnostics">
          <summary>{zh ? "最近请求" : "Latest request"} · {prefixLabels[trace.prefix]?.[zh ? 0 : 1] ?? "—"}</summary>
          <div className="cy-usage-line">
            <span>{wireLabels[trace.transport]?.[zh ? 0 : 1] ?? "—"}</span>
            <span>{format(Math.ceil(trace.bytes / 1024))} KiB</span>
          </div>
          <div className="cy-usage-line">
            <span>{zh ? "增量请求" : "Deltas"} {format(counts.delta_requests ?? 0)}</span>
            <span>{zh ? "重连或回退" : "Reconnects / fallbacks"} {format(counts.reconnects ?? 0)}</span>
          </div>
          {!!trace.retries && <p>{zh ? "最近请求重试" : "Last request retries"} · {format(trace.retries)}</p>}
          <p>{zh ? "以上为客户端观察。缓存命中只按服务端回执统计。" : "Client observations. Cache hits use provider data only."}</p>
        </details>
      )}
      {budget && (
        <details className="cy-usage-diagnostics">
          <summary>{zh ? "任务用量保护" : "Task usage guard"} · {format(budget.fresh)} / {format(budget.fresh_limit)}</summary>
          <p>{zh ? `本段包含 ${budget.members} 个运行。未缓存输入与输出合计，未知缓存按未命中计入。`
            : `${budget.members} runs in this segment. Uncached input and output include unknown cache usage.`}</p>
          <div className="cy-usage-line"><span>{zh ? "含缓存总量" : "Including cached"}</span><span>{format(budget.total)} / {format(budget.total_limit)}</span></div>
          <div className="cy-usage-line"><span>{zh ? "用量缺失" : "Missing usage"}</span><span>{format(budget.missing)} / {format(budget.missing_limit)}</span></div>
        </details>
      )}
      {rate !== null && <p>{zh
        ? `缓存统计覆盖 ${format(counts.input - unknown)} / ${format(counts.input)} 个输入 token。`
        : `Cache data covers ${format(counts.input - unknown)} of ${format(counts.input)} input tokens.`}</p>}
      {partial && <p>{zh ? "部分记录或计数缺失，实际用量可能更高。" : "Some records or counts are missing. Actual usage may be higher."}</p>}
      <p>{zh ? "仅计已完成请求的 token，订阅额度以服务方为准。"
        : "Completed requests only. See your provider for plan limits."}</p>
    </section>
  );
}
