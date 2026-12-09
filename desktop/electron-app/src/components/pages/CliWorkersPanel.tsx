import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  V1AcpWorker,
  V1CliProbeResult,
  V1DetectedCliAgent,
} from "../../types/protocol";
import { cn } from "../../lib/format";
import { hasDesktopBridge } from "../../lib/ipc";
import { workApi } from "../../lib/responsibilities";
import {
  IconAlert,
  IconCheck,
  IconEdit,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconSave,
  IconTerminal,
  IconTrash,
  IconX,
} from "../Icons";

export interface CliWorkersPanelProps {
  searchQuery: string;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
  refreshNonce?: number;
  onCountChange?: (connectedCount: number, detectedCount: number) => void;
}

interface WorkerFormState {
  id: string | null; // null = create new
  name: string;
  kind: string;
  command: string;
  protocol: "auto" | "cli" | "acp";
  model: string;
  argsText: string;
  envText: string;
  enabled: boolean;
}

const EMPTY_FORM: WorkerFormState = {
  id: null,
  name: "",
  kind: "custom",
  command: "",
  protocol: "auto",
  model: "",
  argsText: "",
  envText: "",
  enabled: true,
};

const ALL_CLI_KINDS: Array<{ value: string; label: string }> = [
  { value: "claude", label: "Claude Code (claude)" },
  { value: "codex", label: "OpenAI Codex CLI (codex)" },
  { value: "gemini", label: "Google Gemini CLI (gemini)" },
  { value: "opencode", label: "OpenCode (opencode)" },
  { value: "kilo", label: "Kilo Code CLI (kilo)" },
  { value: "qwen", label: "Qwen Code (qwen)" },
  { value: "cline", label: "Cline CLI (cline)" },
  { value: "copilot", label: "GitHub Copilot CLI (copilot)" },
  { value: "amp", label: "Sourcegraph Amp (amp)" },
  { value: "auggie", label: "Augment Auggie (auggie)" },
  { value: "droid", label: "Factory Droid (droid)" },
  { value: "pi", label: "Pi Coding Agent (pi)" },
  { value: "iflow", label: "iFlow CLI (iflow)" },
  { value: "crush", label: "Charm Crush (crush)" },
  { value: "aider", label: "Aider (aider)" },
  { value: "vibe", label: "Mistral Vibe (vibe)" },
  { value: "kimi", label: "Kimi Code CLI (kimi)" },
  { value: "goose", label: "Block Goose (goose)" },
  { value: "cursor", label: "Cursor Agent CLI (cursor-agent)" },
  { value: "kiro", label: "Kiro CLI (kiro-cli)" },
  { value: "roocode", label: "Roo Code CLI (roo)" },
  { value: "openhands", label: "OpenHands CLI (openhands)" },
  { value: "custom", label: "Custom CLI / ACP Worker" },
];

function parseArgsLine(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function parseEnvLines(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) env[key] = val;
  }
  return env;
}

function formatEnvLines(envJson?: string): string {
  if (!envJson) return "";
  try {
    const parsed = JSON.parse(envJson) as Record<string, string>;
    return Object.entries(parsed)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
  } catch {
    return "";
  }
}

function formatArgsLine(argsJson?: string): string {
  if (!argsJson) return "";
  try {
    const arr = JSON.parse(argsJson) as string[];
    if (!Array.isArray(arr)) return "";
    return arr
      .map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
      .join(" ");
  } catch {
    return "";
  }
}

function protocolBadgeLabel(protocol?: string, kind?: string): string {
  const p = (protocol || "auto").toLowerCase();
  if (p === "acp") return "ACP JSON-RPC";
  if (p === "cli") return "CLI Stream";
  return kind === "custom" ? "Auto (ACP)" : "Auto (CLI)";
}

export function CliWorkersPanel({
  searchQuery,
  onNotify,
  refreshNonce,
  onCountChange,
}: CliWorkersPanelProps) {
  const [workers, setWorkers] = useState<V1AcpWorker[]>([]);
  const [detected, setDetected] = useState<V1DetectedCliAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [connectingKind, setConnectingKind] = useState<string | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, V1CliProbeResult>>({});
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [form, setForm] = useState<WorkerFormState | null>(null);

  const loadAll = useCallback(async () => {
    if (!hasDesktopBridge()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await workApi.acpWorkers();
      const nextWorkers = Array.isArray(res?.items) ? res.items : [];
      const nextDetected = Array.isArray(res?.detected) ? res.detected : [];
      setWorkers(nextWorkers);
      setDetected(nextDetected);
      onCountChange?.(
        nextWorkers.filter((w) => w.enabled).length,
        nextDetected.filter((d) => d.available).length
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onCountChange]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshNonce]);

  const q = searchQuery.trim().toLowerCase();

  const filteredWorkers = useMemo(() => {
    if (!q) return workers;
    return workers.filter((w) =>
      [w.name, w.kind, w.command, w.protocol, w.model || ""].join(" ").toLowerCase().includes(q)
    );
  }, [workers, q]);

  const filteredDetected = useMemo(() => {
    const list = q
      ? detected.filter((d) =>
          [d.name, d.kind, d.vendor || "", d.description || "", d.command]
            .join(" ")
            .toLowerCase()
            .includes(q)
        )
      : detected;
    return [...list].sort((a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name));
  }, [detected, q]);

  const connectedKinds = useMemo(() => new Set(workers.map((w) => w.kind)), [workers]);
  const availableNotConnectedCount = useMemo(
    () => detected.filter((d) => d.available && !connectedKinds.has(d.kind)).length,
    [detected, connectedKinds]
  );

  const handleSyncDetected = useCallback(async () => {
    if (syncingAll) return;
    setSyncingAll(true);
    try {
      const res = await workApi.syncDetectedAcpWorkers();
      setWorkers(res.items || []);
      setDetected(res.detected || []);
      onCountChange?.(
        (res.items || []).filter((w) => w.enabled).length,
        (res.detected || []).filter((d) => d.available).length
      );
      onNotify?.(
        res.added_count > 0
          ? `已自动接入 ${res.added_count} 个本地 CLI 代理`
          : "所有已检测到的本地 CLI 均已接入",
        "success"
      );
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSyncingAll(false);
    }
  }, [onCountChange, onNotify, syncingAll]);

  const handleConnectDetected = useCallback(
    async (item: V1DetectedCliAgent) => {
      if (connectingKind) return;
      setConnectingKind(item.kind);
      try {
        await workApi.createAcpWorker({
          name: item.name,
          kind: item.kind,
          command: item.command,
          args: [],
          protocol: item.default_protocol || "auto",
          enabled: true,
        });
        onNotify?.(`已接入 ${item.name}（派发时可指定 cli="${item.kind}"）`, "success");
        await loadAll();
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setConnectingKind(null);
      }
    },
    [connectingKind, loadAll, onNotify]
  );

  const handleToggleEnabled = useCallback(
    async (w: V1AcpWorker) => {
      try {
        const updated = await workApi.updateAcpWorker(w.id, { enabled: !w.enabled });
        setWorkers((prev) => prev.map((item) => (item.id === w.id ? updated : item)));
        onNotify?.(`${w.name} 已${updated.enabled ? "启用" : "停用"}`, "info");
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [onNotify]
  );

  const handleProbe = useCallback(
    async (w: V1AcpWorker) => {
      if (probingId) return;
      setProbingId(w.id);
      try {
        const res = await workApi.probeAcpWorker(w.id);
        setProbeResults((prev) => ({ ...prev, [w.id]: res.probe }));
        if (res.probe.ok) {
          onNotify?.(
            `${w.name} 可用${res.probe.version ? `：${res.probe.version}` : ""}`,
            "success"
          );
        } else {
          onNotify?.(`${w.name} 探测失败：${res.probe.error || "未知错误"}`, "error");
        }
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setProbingId(null);
      }
    },
    [onNotify, probingId]
  );

  const handleDelete = useCallback(
    async (w: V1AcpWorker) => {
      if (deletingId) return;
      setDeletingId(w.id);
      try {
        await workApi.deleteAcpWorker(w.id);
        setWorkers((prev) => prev.filter((item) => item.id !== w.id));
        onNotify?.(`已移除 ${w.name}`, "info");
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setDeletingId(null);
      }
    },
    [deletingId, onNotify]
  );

  const openEditForm = useCallback((w: V1AcpWorker) => {
    setForm({
      id: w.id,
      name: w.name,
      kind: w.kind,
      command: w.command,
      protocol:
        w.protocol === "acp" || w.protocol === "cli" || w.protocol === "auto"
          ? w.protocol
          : "auto",
      model: w.model || "",
      argsText: formatArgsLine(w.args_json),
      envText: formatEnvLines(w.env_json),
      enabled: w.enabled,
    });
  }, []);

  const handleSaveForm = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!form || savingForm) return;
      if (!form.name.trim()) {
        onNotify?.("请填写 CLI 显示名称", "error");
        return;
      }
      setSavingForm(true);
      try {
        const payload = {
          name: form.name.trim(),
          kind: form.kind,
          command: form.command.trim() || undefined,
          protocol: form.protocol,
          model: form.model.trim(),
          args: parseArgsLine(form.argsText),
          env: parseEnvLines(form.envText),
          enabled: form.enabled,
        };
        if (form.id) {
          await workApi.updateAcpWorker(form.id, payload);
          onNotify?.(`已更新 ${payload.name}`, "success");
        } else {
          await workApi.createAcpWorker(payload);
          onNotify?.(`已新增 ${payload.name}`, "success");
        }
        setForm(null);
        await loadAll();
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setSavingForm(false);
      }
    },
    [form, loadAll, onNotify, savingForm]
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, paddingBottom: 24 }}>
      {/* Top Action Banner */}
      <section className="cy-card" style={{ padding: "14px 16px" }}>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <div style={{ minWidth: 240, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
              <IconTerminal size={15} />
              <strong style={{ fontSize: 14 }}>全市场外部编码 CLI 接入中心</strong>
              <span className="cy-tag" data-tone="mint">
                已接入 {workers.filter((w) => w.enabled).length} / 本地检测到{" "}
                {detected.filter((d) => d.available).length}
              </span>
            </div>
            <p className="cy-card-subtitle" style={{ margin: 0, fontSize: 12.5 }}>
              支持原生流式 JSON 与 ACP JSON-RPC 双协议，自动扫描{" "}
              <code className="cy-mono">F:\ai-clis\bin</code> 与系统 PATH。派发代理时可直接指定{" "}
              <code className="cy-mono">cli=&quot;claude&quot;</code> /{" "}
              <code className="cy-mono">&quot;codex&quot;</code> /{" "}
              <code className="cy-mono">&quot;gemini&quot;</code> /{" "}
              <code className="cy-mono">&quot;opencode&quot;</code> 等，或在聊天框运行时菜单直接切换。
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="cy-btn cy-btn-mint cy-btn-sm"
              disabled={syncingAll || loading}
              onClick={() => void handleSyncDetected()}
            >
              {syncingAll ? <IconRefresh size={13} className="cy-spin" /> : <IconPlug size={13} />}
              <span>
                {availableNotConnectedCount > 0
                  ? `一键接入全部已安装 (${availableNotConnectedCount})`
                  : "同步本地已安装 CLI"}
              </span>
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => setForm({ ...EMPTY_FORM })}
            >
              <IconPlus size={13} />
              <span>新增自定义 CLI</span>
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-icon"
              disabled={loading}
              title="重新扫描 CLI"
              onClick={() => void loadAll()}
            >
              <IconRefresh size={13} className={cn(loading && "cy-spin")} />
            </button>
          </div>
        </div>
      </section>

      {error ? (
        <div className="cy-alert cy-alert-error" role="alert">
          <IconAlert size={14} />
          <span>{error}</span>
        </div>
      ) : null}

      {/* Create / Edit Modal Drawer */}
      {form ? (
        <section className="cy-card" style={{ padding: 16 }}>
          <form onSubmit={(e) => void handleSaveForm(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <strong style={{ fontSize: 13.5 }}>
                {form.id ? `编辑 CLI 代理：${form.name}` : "新增外部 CLI / ACP 代理"}
              </strong>
              <button
                type="button"
                className="cy-btn cy-btn-icon"
                onClick={() => setForm(null)}
                aria-label="关闭"
              >
                <IconX size={13} />
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
              <label className="cy-field">
                <span className="cy-field-label">显示名称</span>
                <input
                  className="cy-input"
                  value={form.name}
                  placeholder="例如 Claude Code / Gemini CLI"
                  onChange={(e) => setForm((f) => (f ? { ...f, name: e.target.value } : f))}
                />
              </label>

              <label className="cy-field">
                <span className="cy-field-label">CLI 类型 (Kind)</span>
                <select
                  className="cy-input"
                  value={form.kind}
                  onChange={(e) => {
                    const nextKind = e.target.value;
                    const found = detected.find((d) => d.kind === nextKind);
                    setForm((f) =>
                      f
                        ? {
                            ...f,
                            kind: nextKind,
                            name: f.name || found?.name || nextKind,
                            command: f.command || found?.command || "",
                          }
                        : f
                    );
                  }}
                >
                  {ALL_CLI_KINDS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="cy-field">
                <span className="cy-field-label">通信协议</span>
                <select
                  className="cy-input"
                  value={form.protocol}
                  onChange={(e) =>
                    setForm((f) =>
                      f ? { ...f, protocol: e.target.value as "auto" | "cli" | "acp" } : f
                    )
                  }
                >
                  <option value="auto">Auto（推荐：自动匹配原生流式或 ACP）</option>
                  <option value="cli">CLI 原生流式 JSON / 无头模式</option>
                  <option value="acp">ACP JSON-RPC 2.0 Stdio</option>
                </select>
              </label>

              <label className="cy-field">
                <span className="cy-field-label">默认模型覆盖（可选）</span>
                <input
                  className="cy-input cy-mono"
                  value={form.model}
                  placeholder="留空则使用该 CLI 自身默认模型"
                  onChange={(e) => setForm((f) => (f ? { ...f, model: e.target.value } : f))}
                />
              </label>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 10 }}>
              <label className="cy-field">
                <span className="cy-field-label">可执行文件路径 / 命令（留空自动查找）</span>
                <input
                  className="cy-input cy-mono"
                  value={form.command}
                  placeholder="例如 F:\ai-clis\bin\claude.cmd"
                  onChange={(e) => setForm((f) => (f ? { ...f, command: e.target.value } : f))}
                />
              </label>

              <label className="cy-field">
                <span className="cy-field-label">附加启动参数（空格分隔，可选）</span>
                <input
                  className="cy-input cy-mono"
                  value={form.argsText}
                  placeholder="例如 --max-turns 20"
                  onChange={(e) => setForm((f) => (f ? { ...f, argsText: e.target.value } : f))}
                />
              </label>
            </div>

            <label className="cy-field">
              <span className="cy-field-label">自定义环境变量（每行 KEY=VALUE，可选，如代理/BaseURL/API Key）</span>
              <textarea
                className="cy-input cy-mono"
                rows={3}
                value={form.envText}
                placeholder={"OPENAI_BASE_URL=https://...\nHTTP_PROXY=http://127.0.0.1:17809"}
                onChange={(e) => setForm((f) => (f ? { ...f, envText: e.target.value } : f))}
              />
            </label>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={form.enabled}
                  onChange={(e) => setForm((f) => (f ? { ...f, enabled: e.target.checked } : f))}
                />
                <span>启用该 CLI 代理</span>
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="cy-btn cy-btn-sm" onClick={() => setForm(null)}>
                  取消
                </button>
                <button
                  type="submit"
                  className="cy-btn cy-btn-mint cy-btn-sm"
                  disabled={savingForm}
                >
                  <IconSave size={13} />
                  <span>{savingForm ? "保存中..." : "保存配置"}</span>
                </button>
              </div>
            </div>
          </form>
        </section>
      ) : null}

      {/* Registered CLI Workers */}
      <section className="cy-card" style={{ padding: 16 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
          <strong style={{ fontSize: 13.5 }}>已接入的 CLI 代理 ({filteredWorkers.length})</strong>
        </div>
        {filteredWorkers.length === 0 ? (
          <div style={{ fontSize: 12.5, opacity: 0.72, padding: "12px 4px" }}>
            尚未接入任何外部 CLI。点击上方「一键接入全部已安装」即可立刻接入 F 盘已安装的 18 款 CLI。
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(310px, 1fr))", gap: 10 }}>
            {filteredWorkers.map((w) => {
              const probe = probeResults[w.id];
              return (
                <div
                  key={w.id}
                  style={{
                    border: "1px solid var(--border-subtle)",
                    borderRadius: 12,
                    padding: "11px 12px",
                    background: "var(--surface-raised)",
                    opacity: w.enabled ? 1 : 0.62,
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <IconTerminal size={14} />
                      <strong
                        style={{
                          fontSize: 13,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {w.name}
                      </strong>
                      <span className="cy-tag cy-mono" data-tone="accent">
                        {w.kind}
                      </span>
                    </div>
                    <span className="cy-tag" data-tone={w.enabled ? "done" : "warn"}>
                      {w.enabled ? "已启用" : "已停用"}
                    </span>
                  </div>

                  <div
                    className="cy-mono"
                    style={{
                      fontSize: 11,
                      opacity: 0.75,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                    title={w.command}
                  >
                    {w.command}
                  </div>

                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    <span className="cy-tag">{protocolBadgeLabel(w.protocol, w.kind)}</span>
                    {w.model ? <span className="cy-tag cy-mono">model: {w.model}</span> : null}
                    {w.read_only_supported ? <span className="cy-tag">支持只读模式</span> : null}
                  </div>

                  {probe ? (
                    <div
                      style={{
                        fontSize: 11.5,
                        padding: "5px 8px",
                        borderRadius: 8,
                        background: probe.ok
                          ? "rgba(16, 185, 129, 0.12)"
                          : "rgba(239, 68, 68, 0.12)",
                      }}
                    >
                      {probe.ok
                        ? `✓ ${probe.version || "已就绪"} (${probe.effective_protocol})`
                        : `✕ ${probe.error || "不可用"}`}
                    </div>
                  ) : null}

                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: "auto", paddingTop: 4 }}>
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      disabled={probingId === w.id}
                      onClick={() => void handleProbe(w)}
                    >
                      {probingId === w.id ? (
                        <IconRefresh size={11} className="cy-spin" />
                      ) : (
                        <IconCheck size={11} />
                      )}
                      <span>探测</span>
                    </button>
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      onClick={() => openEditForm(w)}
                    >
                      <IconEdit size={11} />
                      <span>配置</span>
                    </button>
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      onClick={() => void handleToggleEnabled(w)}
                    >
                      <span>{w.enabled ? "停用" : "启用"}</span>
                    </button>
                    <button
                      type="button"
                      className="cy-btn cy-btn-icon"
                      style={{ marginLeft: "auto" }}
                      disabled={deletingId === w.id}
                      title="删除"
                      onClick={() => void handleDelete(w)}
                    >
                      <IconTrash size={12} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Market Directory (Detected Local & Supported CLIs) */}
      <section className="cy-card" style={{ padding: 16 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
          <strong style={{ fontSize: 13.5 }}>
            主流编码 CLI 市场目录 ({filteredDetected.length})
          </strong>
          <span style={{ fontSize: 12, opacity: 0.7 }}>
            本地已安装 {filteredDetected.filter((d) => d.available).length} 款
          </span>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: 10 }}>
          {filteredDetected.map((item) => {
            const isConnected = connectedKinds.has(item.kind);
            return (
              <div
                key={item.kind}
                style={{
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 12,
                  padding: "11px 12px",
                  background: "var(--surface-raised)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <strong style={{ fontSize: 13 }}>{item.name}</strong>
                    {item.vendor ? (
                      <span style={{ fontSize: 11, opacity: 0.65 }}>{item.vendor}</span>
                    ) : null}
                  </div>
                  <span className="cy-tag" data-tone={item.available ? "done" : "warn"}>
                    {item.available ? "已安装" : "未安装"}
                  </span>
                </div>

                {item.description ? (
                  <p style={{ margin: 0, fontSize: 11.5, opacity: 0.78, lineHeight: 1.45 }}>
                    {item.description}
                  </p>
                ) : null}

                <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                  <span className="cy-tag cy-mono">cli=&quot;{item.kind}&quot;</span>
                  {item.supports_stream_json ? <span className="cy-tag">Stream-JSON</span> : null}
                  {item.supports_acp ? <span className="cy-tag">ACP</span> : null}
                  {item.supports_resume ? <span className="cy-tag">续传</span> : null}
                  {item.supports_read_only ? <span className="cy-tag">只读</span> : null}
                </div>

                <div
                  className="cy-mono"
                  style={{
                    fontSize: 10.5,
                    opacity: 0.68,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                  title={item.available ? item.command : item.install_hint}
                >
                  {item.available ? item.command : item.install_hint}
                </div>

                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "auto", paddingTop: 4 }}>
                  {isConnected ? (
                    <span className="cy-tag" data-tone="mint">
                      <IconCheck size={10} />
                      <span>已接入</span>
                    </span>
                  ) : item.available ? (
                    <button
                      type="button"
                      className="cy-btn cy-btn-mint cy-btn-sm"
                      disabled={connectingKind === item.kind}
                      onClick={() => void handleConnectDetected(item)}
                    >
                      {connectingKind === item.kind ? (
                        <IconRefresh size={11} className="cy-spin" />
                      ) : (
                        <IconPlug size={11} />
                      )}
                      <span>立即接入</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      onClick={() =>
                        setForm({
                          ...EMPTY_FORM,
                          name: item.name,
                          kind: item.kind,
                          command: item.command,
                          protocol: (item.default_protocol as "auto" | "cli" | "acp") || "auto",
                        })
                      }
                    >
                      <IconPlus size={11} />
                      <span>手动指定路径</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
