import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  LocalProject,
  V1AcpWorker,
  V1CachedCliProbe,
  V1CliActiveTurn,
  V1CliProbeResult,
  V1CliSessionOverview,
  V1CliStatusSnapshot,
  V1DetectedCliAgent,
} from "../../types/protocol";
import { cn } from "../../lib/format";
import { desktopBridge, hasDesktopBridge } from "../../lib/ipc";
import { workApi } from "../../lib/responsibilities";
import { CustomSelect } from "../CustomSelect";
import {
  IconActivity,
  IconAlert,
  IconChat,
  IconCheck,
  IconClock,
  IconCopy,
  IconEdit,
  IconExternalLink,
  IconFolder,
  IconFolderOpen,
  IconPlay,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconSave,
  IconSearch,
  IconStop,
  IconTerminal,
  IconTrash,
  IconX,
} from "../Icons";

export interface StartCliChatOptions {
  workerId: string;
  workerName?: string;
  projectId?: string | null;
  projectRoot?: string | null;
  projectLabel?: string | null;
  title?: string;
  prompt?: string;
  readOnly?: boolean;
}

export interface CliWorkersPanelProps {
  searchQuery?: string;
  showSearch?: boolean;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
  refreshNonce?: number;
  onCountChange?: (connectedCount: number, detectedCount: number) => void;
  projects?: LocalProject[];
  liveCliTurns?: Record<string, V1CliStatusSnapshot>;
  onStartCliChat?: (opts: StartCliChatOptions) => Promise<void> | void;
  onOpenChat?: (chatId: string) => void;
  onCancelRun?: (runId: string) => Promise<void> | void;
}

interface WorkerFormState {
  id: string | null; // null = create new
  mode: "create" | "edit" | "manual-path";
  name: string;
  kind: string;
  command: string;
  protocol: "auto" | "cli" | "acp";
  model: string;
  argsText: string;
  envText: string;
  enabled: boolean;
  installHint?: string;
}

interface LaunchFormState {
  workerId: string;
  projectMode: "none" | "project" | "custom";
  projectId: string;
  customRoot: string;
  customLabel: string;
  title: string;
  prompt: string;
  readOnly: boolean;
}

const EMPTY_FORM: WorkerFormState = {
  id: null,
  mode: "create",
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
  { value: "antigravity", label: "Google Antigravity CLI (agy)" },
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

function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}分${rem.toString().padStart(2, "0")}秒`;
  const h = Math.floor(m / 60);
  return `${h}小时${m % 60}分`;
}

function formatTimeAgo(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 45) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function describeSessionState(session: V1CliSessionOverview): {
  label: string;
  tone: "mint" | "done" | "warn" | "error" | "accent";
} {
  if (session.active || session.run_state === "running") {
    return { label: "运行中", tone: "mint" };
  }
  if (session.run_state === "queued") {
    return { label: "排队中", tone: "accent" };
  }
  if (session.run_state === "cancelled") {
    return { label: "已中止", tone: "warn" };
  }
  if (session.run_state === "failed" || Boolean(session.run_error)) {
    const isTimeout = Boolean(
      session.run_error &&
        (session.run_error.includes("timed out") ||
          session.run_error.includes("超时"))
    );
    return { label: isTimeout ? "已超时" : "执行失败", tone: "error" };
  }
  if (session.interrupted) {
    return { label: "上次中断", tone: "warn" };
  }
  if (session.run_state === "succeeded") {
    return { label: "已完成", tone: "done" };
  }
  return { label: session.session_verified ? "已就绪" : "待开始", tone: "accent" };
}

export function CliWorkersPanel({
  searchQuery = "",
  showSearch = false,
  onNotify,
  refreshNonce,
  onCountChange,
  projects = [],
  liveCliTurns,
  onStartCliChat,
  onOpenChat,
  onCancelRun,
}: CliWorkersPanelProps) {
  const [workers, setWorkers] = useState<V1AcpWorker[]>([]);
  const [detected, setDetected] = useState<V1DetectedCliAgent[]>([]);
  const [serverActiveTurns, setServerActiveTurns] = useState<V1CliActiveTurn[]>([]);
  const [recentSessions, setRecentSessions] = useState<V1CliSessionOverview[]>([]);
  const [localSearch, setLocalSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [probingAll, setProbingAll] = useState(false);
  const [connectingKind, setConnectingKind] = useState<string | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, V1CliProbeResult>>({});
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [resettingSessionId, setResettingSessionId] = useState<string | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [pickingFile, setPickingFile] = useState(false);
  const [copiedHint, setCopiedHint] = useState(false);
  const [form, setForm] = useState<WorkerFormState | null>(null);
  const [formOpenNonce, setFormOpenNonce] = useState(0);
  const [launchForm, setLaunchForm] = useState<LaunchFormState | null>(null);
  const [launching, setLaunching] = useState(false);
  const [pickingLaunchDir, setPickingLaunchDir] = useState(false);
  const [showAllSessions, setShowAllSessions] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const commandInputRef = useRef<HTMLInputElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const launchPromptRef = useRef<HTMLTextAreaElement | null>(null);
  const autoProbedRef = useRef(false);

  const applyProbeMap = useCallback((probes?: Record<string, V1CachedCliProbe>) => {
    if (!probes) return;
    setProbeResults((prev) => {
      const next = { ...prev };
      for (const [wid, entry] of Object.entries(probes)) {
        next[wid] = entry;
      }
      return next;
    });
  }, []);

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
      const nextActive = Array.isArray(res?.active_turns) ? res.active_turns : [];
      const nextRecent = Array.isArray(res?.recent_sessions) ? res.recent_sessions : [];
      setWorkers(nextWorkers);
      setDetected(nextDetected);
      setServerActiveTurns(nextActive);
      setRecentSessions(nextRecent);
      applyProbeMap(res?.probes);
      onCountChange?.(
        nextWorkers.filter((w) => w.enabled).length,
        nextDetected.filter((d) => d.available).length
      );

      // Automatically probe enabled workers once if backend doesn't have cached probe status yet
      if (!autoProbedRef.current) {
        const cached = res?.probes || {};
        const missingEnabled = nextWorkers.some((w) => w.enabled && !cached[w.id]);
        if (missingEnabled) {
          autoProbedRef.current = true;
          setProbingAll(true);
          void workApi
            .probeAllAcpWorkers()
            .then((probeRes) => {
              applyProbeMap(probeRes?.probes);
            })
            .catch(() => {})
            .finally(() => {
              setProbingAll(false);
            });
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyProbeMap, onCountChange]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshNonce]);

  // Merge server snapshot with real-time SSE `cli.status` updates
  const activeTurns = useMemo<V1CliActiveTurn[]>(() => {
    const map = new Map<string, V1CliActiveTurn>();
    for (const t of serverActiveTurns) {
      map.set(t.task_id, t);
    }
    if (liveCliTurns) {
      for (const snap of Object.values(liveCliTurns)) {
        if (snap.state === "running") {
          map.set(snap.task_id, snap);
        } else {
          map.delete(snap.task_id);
        }
      }
    }
    return [...map.values()].sort((a, b) => b.started_at - a.started_at);
  }, [liveCliTurns, serverActiveTurns]);

  // Refresh recent sessions whenever a live turn transitions into a terminal state
  const liveTerminalSig = useMemo(() => {
    if (!liveCliTurns) return "";
    return Object.values(liveCliTurns)
      .filter((t) => t.state !== "running")
      .map((t) => `${t.task_id}:${t.state}:${t.last_activity_at}`)
      .sort()
      .join("|");
  }, [liveCliTurns]);

  useEffect(() => {
    if (!liveTerminalSig) return;
    const timer = window.setTimeout(() => {
      void loadAll();
    }, 350);
    return () => window.clearTimeout(timer);
  }, [liveTerminalSig, loadAll]);

  // Live 1s clock tick while any CLI turn is running
  useEffect(() => {
    if (activeTurns.length === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeTurns.length]);

  const activeTurnsByWorker = useMemo(() => {
    const map = new Map<string, V1CliActiveTurn[]>();
    for (const turn of activeTurns) {
      const list = map.get(turn.worker_id) || [];
      list.push(turn);
      map.set(turn.worker_id, list);
    }
    return map;
  }, [activeTurns]);

  const latestSessionByWorker = useMemo(() => {
    const map = new Map<string, V1CliSessionOverview>();
    for (const s of recentSessions) {
      if (!map.has(s.worker_id)) {
        map.set(s.worker_id, s);
      }
    }
    return map;
  }, [recentSessions]);

  const q = (showSearch ? localSearch : searchQuery).trim().toLowerCase();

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

  const enabledWorkers = useMemo(() => workers.filter((w) => w.enabled), [workers]);
  const readyCount = useMemo(
    () => enabledWorkers.filter((w) => probeResults[w.id]?.ok === true).length,
    [enabledWorkers, probeResults]
  );

  const connectedKinds = useMemo(() => new Set(workers.map((w) => w.kind)), [workers]);
  const availableNotConnectedCount = useMemo(
    () => detected.filter((d) => d.available && !connectedKinds.has(d.kind)).length,
    [detected, connectedKinds]
  );

  const handleProbeAll = useCallback(async () => {
    if (probingAll || enabledWorkers.length === 0) return;
    setProbingAll(true);
    try {
      const res = await workApi.probeAllAcpWorkers();
      const map = res?.probes || {};
      applyProbeMap(map);
      const entries = Object.values(map);
      const okCount = entries.filter((p) => p.ok).length;
      const failCount = entries.length - okCount;
      onNotify?.(
        failCount === 0
          ? `探测完成：${okCount}/${entries.length} 个 CLI 均可用`
          : `探测完成：${okCount} 个可用，${failCount} 个异常`,
        failCount === 0 ? "success" : "error"
      );
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setProbingAll(false);
    }
  }, [applyProbeMap, enabledWorkers.length, onNotify, probingAll]);

  const handleSyncDetected = useCallback(async () => {
    if (syncingAll) return;
    setSyncingAll(true);
    try {
      const res = await workApi.syncDetectedAcpWorkers();
      setWorkers(res.items || []);
      setDetected(res.detected || []);
      if (Array.isArray(res.active_turns)) setServerActiveTurns(res.active_turns);
      if (Array.isArray(res.recent_sessions)) setRecentSessions(res.recent_sessions);
      applyProbeMap(res.probes);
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
      if (res.added_count > 0) {
        void workApi
          .probeAllAcpWorkers()
          .then((p) => applyProbeMap(p?.probes))
          .catch(() => {});
      }
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSyncingAll(false);
    }
  }, [applyProbeMap, onCountChange, onNotify, syncingAll]);

  const handleConnectDetected = useCallback(
    async (item: V1DetectedCliAgent) => {
      if (connectingKind) return;
      setConnectingKind(item.kind);
      try {
        const created = await workApi.createAcpWorker({
          name: item.name,
          kind: item.kind,
          command: item.command,
          args: [],
          protocol: item.default_protocol || "auto",
          enabled: true,
        });
        onNotify?.(`已接入 ${item.name}，可直接发起 CLI 对话或任务`, "success");
        await loadAll();
        if (created?.id) {
          void workApi
            .probeAcpWorker(created.id)
            .then((r) =>
              setProbeResults((prev) => ({ ...prev, [created.id]: r.probe }))
            )
            .catch(() => {});
        }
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

  const handleResetSession = useCallback(
    async (session: V1CliSessionOverview) => {
      if (resettingSessionId) return;
      setResettingSessionId(session.task_id);
      try {
        await workApi.resetAcpSession(session.task_id);
        setRecentSessions((prev) => prev.filter((s) => s.task_id !== session.task_id));
        onNotify?.("已重置该 CLI 外部会话绑定，下次对话将重新建立干净会话", "success");
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setResettingSessionId(null);
      }
    },
    [onNotify, resettingSessionId]
  );

  const handleCancelActiveTurn = useCallback(
    async (runId: string) => {
      if (!onCancelRun || cancellingRunId) return;
      setCancellingRunId(runId);
      try {
        await onCancelRun(runId);
        onNotify?.("已发送中止指令，正在清理 CLI 进程", "info");
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setCancellingRunId(null);
      }
    },
    [cancellingRunId, onCancelRun, onNotify]
  );

  const handleQuickChat = useCallback(
    async (worker: V1AcpWorker) => {
      if (!onStartCliChat || launching) return;
      setLaunching(true);
      try {
        await onStartCliChat({
          workerId: worker.id,
          workerName: worker.name,
          projectId: projects[0]?.id ?? null,
          projectRoot: projects[0]?.cwd ?? null,
          projectLabel: projects[0]?.label ?? null,
        });
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setLaunching(false);
      }
    },
    [launching, onNotify, onStartCliChat, projects]
  );

  const openLaunchModal = useCallback(
    (worker?: V1AcpWorker) => {
      const defaultWorker = worker || enabledWorkers[0];
      if (!defaultWorker) {
        onNotify?.("请先接入并启用至少一个外部 CLI", "error");
        return;
      }
      const firstProj = projects[0];
      setLaunchForm({
        workerId: defaultWorker.id,
        projectMode: firstProj ? "project" : "none",
        projectId: firstProj?.id || "",
        customRoot: "",
        customLabel: "",
        title: "",
        prompt: "",
        readOnly: false,
      });
      window.setTimeout(() => {
        launchPromptRef.current?.focus({ preventScroll: true });
      }, 20);
    },
    [enabledWorkers, onNotify, projects]
  );

  const closeLaunchModal = useCallback(() => {
    if (launching || pickingLaunchDir) return;
    setLaunchForm(null);
  }, [launching, pickingLaunchDir]);

  const handlePickLaunchFolder = useCallback(async () => {
    if (pickingLaunchDir || !hasDesktopBridge()) return;
    setPickingLaunchDir(true);
    try {
      const picked = await desktopBridge.pickFolder();
      if (!picked.canceled && picked.path) {
        const matched = projects.find(
          (p) => p.cwd.toLowerCase() === picked.path!.toLowerCase()
        );
        if (matched) {
          setLaunchForm((prev) =>
            prev
              ? {
                  ...prev,
                  projectMode: "project",
                  projectId: matched.id,
                  customRoot: "",
                  customLabel: "",
                }
              : prev
          );
        } else {
          setLaunchForm((prev) =>
            prev
              ? {
                  ...prev,
                  projectMode: "custom",
                  customRoot: picked.path!,
                  customLabel: picked.label || picked.path!.split(/[\\/]/).filter(Boolean).pop() || "",
                }
              : prev
          );
        }
      }
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setPickingLaunchDir(false);
    }
  }, [onNotify, pickingLaunchDir, projects]);

  const handleSubmitLaunch = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!launchForm || !onStartCliChat || launching) return;
      const worker = workers.find((w) => w.id === launchForm.workerId);
      if (!worker) {
        onNotify?.("请选择有效的外部 CLI", "error");
        return;
      }
      setLaunching(true);
      try {
        const chosenProj =
          launchForm.projectMode === "project"
            ? projects.find((p) => p.id === launchForm.projectId)
            : null;
        await onStartCliChat({
          workerId: worker.id,
          workerName: worker.name,
          projectId: chosenProj?.id ?? null,
          projectRoot:
            launchForm.projectMode === "custom"
              ? launchForm.customRoot.trim() || null
              : chosenProj?.cwd ?? null,
          projectLabel:
            launchForm.projectMode === "custom"
              ? launchForm.customLabel.trim() || null
              : chosenProj?.label ?? null,
          title: launchForm.title.trim() || undefined,
          prompt: launchForm.prompt.trim() || undefined,
          readOnly: launchForm.readOnly,
        });
        setLaunchForm(null);
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setLaunching(false);
      }
    },
    [launchForm, launching, onNotify, onStartCliChat, projects, workers]
  );

  const openCreateForm = useCallback(() => {
    setCopiedHint(false);
    setForm({ ...EMPTY_FORM, mode: "create" });
    setFormOpenNonce((n) => n + 1);
  }, []);

  const openEditForm = useCallback((w: V1AcpWorker) => {
    setCopiedHint(false);
    setForm({
      id: w.id,
      mode: "edit",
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
    setFormOpenNonce((n) => n + 1);
  }, []);

  const openManualPathForm = useCallback((item: V1DetectedCliAgent) => {
    setCopiedHint(false);
    setForm({
      ...EMPTY_FORM,
      mode: "manual-path",
      name: item.name,
      kind: item.kind,
      command: item.command,
      protocol: (item.default_protocol as "auto" | "cli" | "acp") || "auto",
      installHint: item.install_hint || undefined,
    });
    setFormOpenNonce((n) => n + 1);
  }, []);

  const closeForm = useCallback(() => {
    if (savingForm || pickingFile) return;
    setForm(null);
  }, [pickingFile, savingForm]);

  const isFormOpen = form !== null;
  const formMode = form?.mode;

  useEffect(() => {
    if (!isFormOpen) return;
    const timer = window.setTimeout(() => {
      if (formMode === "manual-path") {
        commandInputRef.current?.focus({ preventScroll: true });
        commandInputRef.current?.select();
      } else {
        nameInputRef.current?.focus({ preventScroll: true });
      }
    }, 0);
    return () => {
      window.clearTimeout(timer);
    };
  }, [formMode, formOpenNonce, isFormOpen]);

  useEffect(() => {
    if (!isFormOpen && !launchForm) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (launchForm) closeLaunchModal();
        else closeForm();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [closeForm, closeLaunchModal, isFormOpen, launchForm]);

  const handleBrowseExecutable = useCallback(async () => {
    if (pickingFile) return;
    if (!hasDesktopBridge()) {
      onNotify?.("当前环境不支持系统文件选择器，请直接粘贴可执行文件路径", "info");
      return;
    }
    setPickingFile(true);
    try {
      const picked = await desktopBridge.pickSingleFile({
        title: "选择外部 CLI 可执行文件",
        filters: [
          { name: "可执行文件", extensions: ["exe", "cmd", "bat", "ps1", "sh"] },
          { name: "所有文件", extensions: ["*"] },
        ],
      });
      if (!picked.canceled && picked.path) {
        const chosenPath = picked.path;
        const fallbackName = picked.name
          ? picked.name.replace(/\.(exe|cmd|bat|ps1|sh)$/i, "")
          : "";
        setForm((prev) =>
          prev
            ? {
                ...prev,
                command: chosenPath,
                name: prev.name.trim() ? prev.name : fallbackName,
              }
            : prev
        );
        window.requestAnimationFrame(() => {
          commandInputRef.current?.focus();
        });
      }
    } catch (err) {
      onNotify?.(
        `打开文件选择器失败：${err instanceof Error ? err.message : String(err)}`,
        "error"
      );
    } finally {
      setPickingFile(false);
    }
  }, [onNotify, pickingFile]);

  const handleCopyInstallHint = useCallback(
    async (hint: string) => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(hint);
          setCopiedHint(true);
          window.setTimeout(() => setCopiedHint(false), 1800);
          onNotify?.("已复制安装命令", "success");
        }
      } catch {
        onNotify?.("复制失败，请手动选中命令复制", "error");
      }
    },
    [onNotify]
  );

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
        let savedId = form.id;
        if (form.id) {
          await workApi.updateAcpWorker(form.id, payload);
          onNotify?.(`已更新 ${payload.name}`, "success");
        } else {
          const created = await workApi.createAcpWorker(payload);
          savedId = created?.id ?? null;
          onNotify?.(`已新增 ${payload.name}`, "success");
        }
        setForm(null);
        await loadAll();
        if (savedId && payload.enabled) {
          void workApi
            .probeAcpWorker(savedId)
            .then((r) => setProbeResults((prev) => ({ ...prev, [savedId!]: r.probe })))
            .catch(() => {});
        }
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setSavingForm(false);
      }
    },
    [form, loadAll, onNotify, savingForm]
  );

  const visibleSessions = showAllSessions ? recentSessions : recentSessions.slice(0, 6);

  return (
    <div className="cy-cli-stack">
      {/* Top Action Banner */}
      <section className="cy-page-card cy-cli-section">
        <div className="cy-cli-hero">
          <div className="cy-cli-hero-copy">
            <div className="cy-cli-hero-title-row">
              <span className="cy-cli-hero-icon" aria-hidden="true">
                <IconTerminal size={15} />
              </span>
              <h2 className="cy-cli-hero-title">全市场外部编码 CLI 接入中心</h2>
              <span className="cy-tag" data-tone="mint">
                已接入 {enabledWorkers.length} · 就绪 {readyCount}
              </span>
              {activeTurns.length > 0 ? (
                <span className="cy-tag cy-cli-live-pill" data-tone="done">
                  <span className="cy-cli-live-dot" aria-hidden="true" />
                  <span>运行中 {activeTurns.length}</span>
                </span>
              ) : null}
            </div>
            <p className="cy-cli-hero-desc">
              支持原生流式 JSON 与 ACP JSON-RPC 双协议，按实际输出活跃重置空闲超时（默认连续 10 分钟无输出才超时，总耗时上限 60 分钟）。你可以直接从下方卡片发起独立 CLI 对话或任务，也可在聊天输入框随时切换。
            </p>
          </div>
          <div className="cy-cli-hero-actions">
            {onStartCliChat && enabledWorkers.length > 0 ? (
              <button
                type="button"
                className="cy-btn cy-btn-primary cy-btn-sm"
                disabled={launching}
                onClick={() => openLaunchModal()}
              >
                <IconPlay size={12} />
                <span>发起 CLI 对话 / 任务</span>
              </button>
            ) : null}
            {enabledWorkers.length > 0 ? (
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={probingAll || loading}
                onClick={() => void handleProbeAll()}
              >
                <IconActivity size={13} className={cn(probingAll && "cy-spin")} />
                <span>{probingAll ? "探测中…" : "探测全部"}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="cy-btn cy-btn-mint cy-btn-sm"
              disabled={syncingAll || loading}
              onClick={() => void handleSyncDetected()}
            >
              {syncingAll ? <IconRefresh size={13} className="cy-spin" /> : <IconPlug size={13} />}
              <span>
                {availableNotConnectedCount > 0
                  ? `一键接入 (${availableNotConnectedCount})`
                  : "同步本地 CLI"}
              </span>
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={openCreateForm}
            >
              <IconPlus size={13} />
              <span>新增自定义</span>
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-icon"
              disabled={loading}
              title="刷新 CLI 状态"
              aria-label="刷新 CLI 状态"
              onClick={() => void loadAll()}
            >
              <IconRefresh size={13} className={cn(loading && "cy-spin")} />
            </button>
          </div>
        </div>
        {showSearch ? (
          <div className="cy-input-icon-wrap cy-cli-search">
            <IconSearch size={14} className="cy-input-leading-icon" />
            <input
              type="text"
              className="cy-input cy-input-with-icon"
              value={localSearch}
              onChange={(e) => setLocalSearch(e.target.value)}
              placeholder="搜索已接入或可安装的外部 CLI（如 agy / claude / codex / gemini）"
              aria-label="搜索外部 CLI"
            />
            {localSearch ? (
              <button
                type="button"
                className="cy-input-clear-btn"
                aria-label="清空搜索"
                onClick={() => setLocalSearch("")}
              >
                <IconX size={13} />
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      {error ? (
        <div className="cy-alert cy-alert-error" role="alert">
          <IconAlert size={14} />
          <span>{error}</span>
        </div>
      ) : null}

      {/* Live Active CLI Runs Monitor */}
      {activeTurns.length > 0 ? (
        <section className="cy-page-card cy-cli-section cy-cli-live-section">
          <div className="cy-cli-section-head">
            <strong className="cy-cli-section-title cy-cli-live-heading">
              <span className="cy-cli-live-dot" aria-hidden="true" />
              <span>正在运行的 CLI 任务 ({activeTurns.length})</span>
            </strong>
            <span className="cy-cli-section-meta">实时同步输出与工具调用进度</span>
          </div>
          <div className="cy-cli-live-list">
            {activeTurns.map((turn) => {
              const elapsedSecs = Math.max(0, Math.floor((nowMs - turn.started_at) / 1000));
              const idleSecs = Math.max(0, Math.floor((nowMs - turn.last_activity_at) / 1000));
              const idleWarn =
                turn.idle_timeout_secs > 0 && idleSecs >= turn.idle_timeout_secs * 0.65;
              return (
                <div key={turn.task_id} className="cy-cli-live-card">
                  <div className="cy-cli-live-card-head">
                    <div className="cy-cli-live-card-ident">
                      <span className="cy-cli-live-dot" aria-hidden="true" />
                      <strong className="cy-cli-live-worker">{turn.worker_name}</strong>
                      <span className="cy-tag cy-mono" data-tone="accent">
                        {turn.worker_kind}
                      </span>
                      <span className="cy-tag">{turn.protocol.toUpperCase()}</span>
                    </div>
                    <div className="cy-cli-live-card-actions">
                      {turn.chat_id && onOpenChat ? (
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm"
                          onClick={() => onOpenChat(turn.chat_id!)}
                        >
                          <IconExternalLink size={11} />
                          <span>查看对话</span>
                        </button>
                      ) : null}
                      {turn.run_id && onCancelRun ? (
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm cy-btn-danger"
                          disabled={cancellingRunId === turn.run_id}
                          onClick={() => void handleCancelActiveTurn(turn.run_id!)}
                        >
                          <IconStop size={11} />
                          <span>{cancellingRunId === turn.run_id ? "中止中…" : "中止"}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <div className="cy-cli-live-activity">{turn.activity}</div>
                  <div className="cy-cli-live-metrics">
                    <span className="cy-cli-metric">
                      <IconClock size={11} />
                      <span>已运行 {formatElapsed(elapsedSecs)}</span>
                    </span>
                    <span className={cn("cy-cli-metric", idleWarn && "is-warn")}>
                      <span>
                        {idleSecs < 5
                          ? "刚刚收到输出"
                          : `上次输出 ${formatElapsed(idleSecs)} 前`}
                        {turn.idle_timeout_secs > 0
                          ? `（空闲上限 ${formatElapsed(turn.idle_timeout_secs)}）`
                          : ""}
                      </span>
                    </span>
                    <span className="cy-cli-metric">
                      <span>已推进 {turn.step_count} 步</span>
                    </span>
                    {turn.output_chars > 0 ? (
                      <span className="cy-cli-metric">
                        <span>已输出 {turn.output_chars} 字符</span>
                      </span>
                    ) : null}
                  </div>
                  {turn.recent_steps.length > 1 ? (
                    <div className="cy-cli-live-trail">
                      {turn.recent_steps.slice(-3).map((step, idx) => (
                        <span key={`${turn.task_id}-step-${idx}`} className="cy-cli-trail-chip">
                          {step}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Launch CLI Chat / Task Modal */}
      {launchForm && typeof document !== "undefined"
        ? createPortal(
            <div
              className="cy-modal-backdrop cy-cli-modal-backdrop"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget) {
                  closeLaunchModal();
                }
              }}
            >
              <div
                className="cy-modal cy-cli-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="cy-cli-launch-title"
              >
                <div className="cy-modal-header cy-cli-modal-header">
                  <div className="cy-modal-head-brand">
                    <span className="cy-cli-hero-icon" aria-hidden="true">
                      <IconPlay size={14} />
                    </span>
                    <div className="cy-cli-modal-titles">
                      <h3 id="cy-cli-launch-title" className="cy-modal-title">
                        发起外部 CLI 对话 / 任务
                      </h3>
                      <p className="cy-modal-subtitle">
                        创建独立的 CLI 对话窗口（不影响总控或项目经理），填写指令即可立即执行并实时追踪进度
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="cy-btn cy-btn-icon"
                    disabled={launching || pickingLaunchDir}
                    onClick={closeLaunchModal}
                    aria-label="关闭"
                  >
                    <IconX size={14} />
                  </button>
                </div>

                <form onSubmit={(e) => void handleSubmitLaunch(e)} className="cy-cli-modal-form">
                  <div className="cy-modal-body cy-cli-modal-body">
                    <div className="cy-cli-form-grid">
                      <div className="cy-field">
                        <span className="cy-field-label">选择 CLI 代理</span>
                        <CustomSelect
                          ariaLabel="选择 CLI 代理"
                          value={launchForm.workerId}
                          options={enabledWorkers.map((w) => ({
                            value: w.id,
                            label: w.name,
                            description: w.model ? `${w.kind} · ${w.model}` : w.kind,
                          }))}
                          onChange={(val) =>
                            setLaunchForm((prev) =>
                              prev ? { ...prev, workerId: val } : prev
                            )
                          }
                        />
                      </div>

                      <div className="cy-field">
                        <span className="cy-field-label">执行权限模式</span>
                        <CustomSelect
                          ariaLabel="执行权限模式"
                          value={launchForm.readOnly ? "plan" : "default"}
                          options={[
                            {
                              value: "default",
                              label: "正常执行",
                              description: "允许读写文件与运行命令",
                            },
                            {
                              value: "plan",
                              label: "只读分析（Plan 模式）",
                              description: "只检查与规划，不修改文件",
                            },
                          ]}
                          onChange={(val) =>
                            setLaunchForm((prev) =>
                              prev ? { ...prev, readOnly: val === "plan" } : prev
                            )
                          }
                        />
                      </div>
                    </div>

                    <div className="cy-field">
                      <span className="cy-field-label">工作目录 / 项目</span>
                      <div className="cy-cli-cmd-input-row">
                        <CustomSelect
                          id="cy-cli-launch-project"
                          ariaLabel="工作目录 / 项目"
                          value={
                            launchForm.projectMode === "project"
                              ? launchForm.projectId
                              : launchForm.projectMode === "custom"
                                ? "__custom__"
                                : "__none__"
                          }
                          options={[
                            {
                              value: "__none__",
                              label: "不绑定项目（使用默认目录）",
                            },
                            ...projects.map((p) => ({
                              value: p.id,
                              label: p.label,
                              description: p.cwd,
                            })),
                            ...(launchForm.projectMode === "custom" && launchForm.customRoot
                              ? [
                                  {
                                    value: "__custom__",
                                    label: launchForm.customLabel || "自定义文件夹",
                                    description: launchForm.customRoot,
                                  },
                                ]
                              : []),
                          ]}
                          onChange={(val) => {
                            if (val === "__none__") {
                              setLaunchForm((prev) =>
                                prev
                                  ? { ...prev, projectMode: "none", projectId: "" }
                                  : prev
                              );
                            } else if (val === "__custom__") {
                              void handlePickLaunchFolder();
                            } else {
                              setLaunchForm((prev) =>
                                prev
                                  ? { ...prev, projectMode: "project", projectId: val }
                                  : prev
                              );
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm cy-cli-browse-btn"
                          disabled={pickingLaunchDir || launching}
                          onClick={() => void handlePickLaunchFolder()}
                        >
                          <IconFolderOpen size={13} />
                          <span>{pickingLaunchDir ? "打开中…" : "选目录…"}</span>
                        </button>
                      </div>
                    </div>

                    <label className="cy-field">
                      <span className="cy-field-label">对话 / 任务标题（可选）</span>
                      <input
                        className="cy-input"
                        value={launchForm.title}
                        placeholder="留空将自动按 CLI 与任务内容命名"
                        onChange={(e) =>
                          setLaunchForm((prev) =>
                            prev ? { ...prev, title: e.target.value } : prev
                          )
                        }
                      />
                    </label>

                    <label className="cy-field">
                      <span className="cy-field-label">
                        首条任务指令（留空则直接打开空白 CLI 对话窗口）
                      </span>
                      <textarea
                        ref={launchPromptRef}
                        className="cy-textarea"
                        rows={4}
                        value={launchForm.prompt}
                        placeholder="例如：检查当前仓库的测试失败原因并修复，最后运行全部测试验证。"
                        onChange={(e) =>
                          setLaunchForm((prev) =>
                            prev ? { ...prev, prompt: e.target.value } : prev
                          )
                        }
                      />
                    </label>
                  </div>

                  <div className="cy-modal-footer cy-cli-modal-footer">
                    <span className="cy-cli-form-toggle-label">
                      启动后自动进入对话页并实时展示工具步骤与状态
                    </span>
                    <div className="cy-cli-form-actions">
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={launching || pickingLaunchDir}
                        onClick={closeLaunchModal}
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        className="cy-btn cy-btn-primary cy-btn-sm"
                        disabled={launching || pickingLaunchDir}
                      >
                        {launching ? (
                          <IconRefresh size={13} className="cy-spin" />
                        ) : launchForm.prompt.trim() ? (
                          <IconPlay size={12} />
                        ) : (
                          <IconChat size={13} />
                        )}
                        <span>
                          {launching
                            ? "创建中…"
                            : launchForm.prompt.trim()
                              ? "立即启动任务"
                              : "打开 CLI 对话"}
                        </span>
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            </div>,
            document.body
          )
        : null}

      {/* Create / Edit Modal Dialog */}
      {form && typeof document !== "undefined"
        ? createPortal(
            <div
              className="cy-modal-backdrop cy-cli-modal-backdrop"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget) {
                  closeForm();
                }
              }}
            >
              <div
                className="cy-modal cy-cli-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="cy-cli-modal-title"
              >
                <div className="cy-modal-header cy-cli-modal-header">
                  <div className="cy-modal-head-brand">
                    <span className="cy-cli-hero-icon" aria-hidden="true">
                      <IconTerminal size={15} />
                    </span>
                    <div className="cy-cli-modal-titles">
                      <h3 id="cy-cli-modal-title" className="cy-modal-title">
                        {form.mode === "edit"
                          ? `编辑 CLI 代理：${form.name}`
                          : form.mode === "manual-path"
                            ? `手动指定路径：${form.name || form.kind}`
                            : "新增外部 CLI / ACP 代理"}
                      </h3>
                      <p className="cy-modal-subtitle">
                        {form.mode === "manual-path"
                          ? "点击「浏览」选择本机可执行文件，或直接粘贴完整路径后保存接入"
                          : "配置可执行文件路径、协议与环境变量，保存后即可在对话和代理派发中使用"}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="cy-btn cy-btn-icon"
                    disabled={savingForm || pickingFile}
                    onClick={closeForm}
                    aria-label="关闭"
                  >
                    <IconX size={14} />
                  </button>
                </div>

                <form onSubmit={(e) => void handleSaveForm(e)} className="cy-cli-modal-form">
                  <div className="cy-modal-body cy-cli-modal-body">
                    {form.installHint ? (
                      <div className="cy-cli-modal-hint">
                        <div className="cy-cli-modal-hint-copy">
                          <span className="cy-cli-modal-hint-label">尚未安装？参考安装命令</span>
                          <code className="cy-cli-modal-hint-code cy-mono" title={form.installHint}>
                            {form.installHint}
                          </code>
                        </div>
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm"
                          onClick={() => void handleCopyInstallHint(form.installHint!)}
                        >
                          {copiedHint ? <IconCheck size={12} /> : <IconCopy size={12} />}
                          <span>{copiedHint ? "已复制" : "复制"}</span>
                        </button>
                      </div>
                    ) : null}

                    <div className="cy-field">
                      <label htmlFor="cy-cli-command-input" className="cy-field-label">
                        可执行文件路径 / 命令（留空自动查找）
                      </label>
                      <div className="cy-cli-cmd-input-row">
                        <input
                          id="cy-cli-command-input"
                          ref={commandInputRef}
                          autoFocus={form.mode === "manual-path"}
                          className="cy-input cy-mono"
                          value={form.command}
                          placeholder="例如 agy 或 C:\Users\...\agy.exe / F:\ai-clis\bin\claude.cmd"
                          onChange={(e) =>
                            setForm((f) => (f ? { ...f, command: e.target.value } : f))
                          }
                        />
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm cy-cli-browse-btn"
                          disabled={pickingFile || savingForm}
                          onClick={() => void handleBrowseExecutable()}
                        >
                          {pickingFile ? (
                            <IconRefresh size={13} className="cy-spin" />
                          ) : (
                            <IconFolderOpen size={13} />
                          )}
                          <span>{pickingFile ? "打开中..." : "浏览…"}</span>
                        </button>
                      </div>
                    </div>

                    <div className="cy-cli-form-grid">
                      <label className="cy-field">
                        <span className="cy-field-label">显示名称</span>
                        <input
                          ref={nameInputRef}
                          className="cy-input"
                          value={form.name}
                          placeholder="例如 Antigravity CLI / Claude Code"
                          onChange={(e) =>
                            setForm((f) => (f ? { ...f, name: e.target.value } : f))
                          }
                        />
                      </label>

                      <div className="cy-field">
                        <span className="cy-field-label">CLI 类型 (Kind)</span>
                        <CustomSelect
                          ariaLabel="CLI 类型"
                          value={form.kind}
                          options={ALL_CLI_KINDS.map((opt) => ({
                            value: opt.value,
                            label: opt.label,
                          }))}
                          onChange={(nextKind) => {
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
                        />
                      </div>

                      <div className="cy-field">
                        <span className="cy-field-label">通信协议</span>
                        <CustomSelect
                          ariaLabel="通信协议"
                          value={form.protocol}
                          options={[
                            { value: "auto", label: "Auto（自动匹配流式 / ACP）" },
                            { value: "cli", label: "CLI 原生流式 JSON / 无头模式" },
                            { value: "acp", label: "ACP JSON-RPC 2.0 Stdio" },
                          ]}
                          onChange={(val) =>
                            setForm((f) =>
                              f ? { ...f, protocol: val as "auto" | "cli" | "acp" } : f
                            )
                          }
                        />
                      </div>

                      <label className="cy-field">
                        <span className="cy-field-label">默认模型覆盖（可选）</span>
                        <input
                          className="cy-input cy-mono"
                          value={form.model}
                          placeholder="留空则使用该 CLI 自身默认模型"
                          onChange={(e) =>
                            setForm((f) => (f ? { ...f, model: e.target.value } : f))
                          }
                        />
                      </label>
                    </div>

                    <label className="cy-field">
                      <span className="cy-field-label">附加启动参数（空格分隔，可选）</span>
                      <input
                        className="cy-input cy-mono"
                        value={form.argsText}
                        placeholder="例如 --max-turns 20"
                        onChange={(e) =>
                          setForm((f) => (f ? { ...f, argsText: e.target.value } : f))
                        }
                      />
                    </label>

                    <label className="cy-field">
                      <span className="cy-field-label">
                        自定义环境变量（每行 KEY=VALUE，可选；支持 SUBWAKE_CLI_IDLE_TIMEOUT_SECS / SUBWAKE_CLI_MAX_TIMEOUT_SECS 调整超时秒数）
                      </span>
                      <textarea
                        className="cy-textarea cy-mono"
                        rows={3}
                        value={form.envText}
                        placeholder={
                          "SUBWAKE_CLI_IDLE_TIMEOUT_SECS=900\nSUBWAKE_CLI_MAX_TIMEOUT_SECS=3600\nHTTP_PROXY=http://127.0.0.1:17809"
                        }
                        onChange={(e) =>
                          setForm((f) => (f ? { ...f, envText: e.target.value } : f))
                        }
                      />
                    </label>
                  </div>

                  <div className="cy-modal-footer cy-cli-modal-footer">
                    <div className="cy-cli-form-toggle">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={form.enabled}
                        className="cy-switch cy-switch-sm"
                        onClick={() => setForm((f) => (f ? { ...f, enabled: !f.enabled } : f))}
                      >
                        <span className="cy-switch-thumb" />
                      </button>
                      <span className="cy-cli-form-toggle-label">启用该 CLI 代理</span>
                    </div>
                    <div className="cy-cli-form-actions">
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={savingForm || pickingFile}
                        onClick={closeForm}
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        className="cy-btn cy-btn-mint cy-btn-sm"
                        disabled={savingForm || pickingFile}
                      >
                        <IconSave size={13} />
                        <span>{savingForm ? "保存中..." : "保存配置"}</span>
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            </div>,
            document.body
          )
        : null}

      {/* Registered CLI Workers */}
      <section className="cy-page-card cy-cli-section">
        <div className="cy-cli-section-head">
          <strong className="cy-cli-section-title">
            已接入的 CLI 代理 ({filteredWorkers.length})
          </strong>
          <span className="cy-cli-section-meta">
            {probingAll
              ? "正在检测本地 CLI 健康状态…"
              : `已就绪 ${readyCount} / 已启用 ${enabledWorkers.length}`}
          </span>
        </div>
        {filteredWorkers.length === 0 ? (
          <div className="cy-page-empty-box cy-cli-empty">
            <p>
              尚未接入任何外部 CLI。点击上方「一键接入」即可自动扫描并接入本机已安装的编码 CLI。
            </p>
          </div>
        ) : (
          <div className="cy-cli-grid">
            {filteredWorkers.map((w) => {
              const probe = probeResults[w.id];
              const workerActiveTurns = activeTurnsByWorker.get(w.id) || [];
              const liveTurn = workerActiveTurns[0] || null;
              const lastSess = latestSessionByWorker.get(w.id);
              const isProbingThis = probingId === w.id || (probingAll && w.enabled && !probe);

              const statusBadge = liveTurn
                ? { label: `运行中 (${workerActiveTurns.length})`, tone: "mint", pulse: true }
                : !w.enabled
                  ? { label: "已停用", tone: "warn", pulse: false }
                  : isProbingThis
                    ? { label: "探测中…", tone: "accent", pulse: false }
                    : probe?.ok === true
                      ? { label: "已就绪", tone: "done", pulse: false }
                      : probe?.ok === false
                        ? { label: "异常", tone: "error", pulse: false }
                        : { label: "已启用", tone: "accent", pulse: false };

              return (
                <div
                  key={w.id}
                  className={cn(
                    "cy-cli-item-card",
                    !w.enabled && "is-disabled",
                    liveTurn && "is-running"
                  )}
                >
                  <div className="cy-cli-item-head">
                    <div className="cy-cli-item-ident">
                      <span className="cy-cli-item-icon" aria-hidden="true">
                        <IconTerminal size={13} />
                      </span>
                      <strong className="cy-cli-item-name" title={w.name}>
                        {w.name}
                      </strong>
                    </div>
                    <span
                      className={cn("cy-tag cy-cli-status-tag", statusBadge.pulse && "cy-cli-live-pill")}
                      data-tone={statusBadge.tone}
                    >
                      {statusBadge.pulse ? (
                        <span className="cy-cli-live-dot" aria-hidden="true" />
                      ) : null}
                      <span>{statusBadge.label}</span>
                    </span>
                  </div>

                  <div className="cy-cli-cmd-pill cy-mono" title={w.command}>
                    {w.command}
                  </div>

                  <div className="cy-cli-tags-row">
                    <span className="cy-tag cy-mono" data-tone="accent">
                      {w.kind}
                    </span>
                    <span className="cy-tag">{protocolBadgeLabel(w.protocol, w.kind)}</span>
                    {w.model ? <span className="cy-tag cy-mono">model: {w.model}</span> : null}
                    {probe?.ok && probe.version ? (
                      <span className="cy-tag cy-mono" data-tone="done" title={probe.version}>
                        {probe.version.length > 26 ? `${probe.version.slice(0, 25)}…` : probe.version}
                      </span>
                    ) : null}
                    {w.read_only_supported ? <span className="cy-tag">支持只读</span> : null}
                  </div>

                  {liveTurn ? (
                    <div className="cy-cli-probe-banner is-running">
                      <span className="cy-cli-live-dot" aria-hidden="true" />
                      <span className="cy-cli-probe-running-copy">
                        {liveTurn.activity} · 已运行{" "}
                        {formatElapsed(Math.floor((nowMs - liveTurn.started_at) / 1000))}
                      </span>
                    </div>
                  ) : probe ? (
                    <div
                      className={cn(
                        "cy-cli-probe-banner",
                        probe.ok ? "is-ok" : "is-error"
                      )}
                    >
                      {probe.ok
                        ? `✓ ${probe.version || "已就绪"} (${probe.effective_protocol.toUpperCase()})`
                        : `✕ ${probe.error || "不可用"}`}
                    </div>
                  ) : null}

                  {!liveTurn && lastSess ? (
                    <div className="cy-cli-last-sess-row">
                      <span className="cy-cli-last-sess-label">
                        最近会话：{lastSess.chat_title || lastSess.task_id.slice(0, 12)} ·{" "}
                        {describeSessionState(lastSess).label}
                      </span>
                      {lastSess.chat_id && onOpenChat ? (
                        <button
                          type="button"
                          className="cy-cli-link-btn"
                          onClick={() => onOpenChat(lastSess.chat_id!)}
                        >
                          打开
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="cy-cli-item-footer cy-cli-item-footer-split">
                    {w.enabled && onStartCliChat ? (
                      <div className="cy-cli-footer-group">
                        <button
                          type="button"
                          className="cy-btn cy-btn-mint cy-btn-sm"
                          disabled={launching}
                          onClick={() => void handleQuickChat(w)}
                        >
                          <IconChat size={11} />
                          <span>直接对话</span>
                        </button>
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm"
                          disabled={launching}
                          onClick={() => openLaunchModal(w)}
                        >
                          <IconPlay size={11} />
                          <span>发起任务</span>
                        </button>
                      </div>
                    ) : null}
                    <div className="cy-cli-footer-group cy-cli-footer-manage">
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={isProbingThis}
                        onClick={() => void handleProbe(w)}
                      >
                        {isProbingThis ? (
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
                        className="cy-btn cy-btn-icon cy-cli-delete-btn"
                        disabled={deletingId === w.id}
                        title="删除"
                        aria-label="删除"
                        onClick={() => void handleDelete(w)}
                      >
                        <IconTrash size={12} />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Recent CLI Sessions & Tasks */}
      {recentSessions.length > 0 ? (
        <section className="cy-page-card cy-cli-section">
          <div className="cy-cli-section-head">
            <strong className="cy-cli-section-title">
              最近 CLI 对话与任务 ({recentSessions.length})
            </strong>
            {recentSessions.length > 6 ? (
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                onClick={() => setShowAllSessions((v) => !v)}
              >
                {showAllSessions ? "收起" : `展开全部 (${recentSessions.length})`}
              </button>
            ) : null}
          </div>
          <div className="cy-cli-sessions-list">
            {visibleSessions.map((sess) => {
              const badge = describeSessionState(sess);
              return (
                <div key={sess.task_id} className="cy-cli-session-row">
                  <div className="cy-cli-session-main">
                    <div className="cy-cli-session-top">
                      <span className="cy-tag" data-tone={badge.tone}>
                        {badge.label}
                      </span>
                      <strong className="cy-cli-session-title">
                        {sess.chat_title || sess.task_id}
                      </strong>
                      <span className="cy-tag cy-mono" data-tone="accent">
                        {sess.worker_name}
                      </span>
                      {sess.project_title ? (
                        <span className="cy-cli-session-proj">
                          <IconFolder size={11} />
                          <span>{sess.project_title}</span>
                        </span>
                      ) : null}
                      <span className="cy-cli-session-time">
                        {formatTimeAgo(sess.updated_at)}
                      </span>
                    </div>
                    {sess.run_error ? (
                      <div className="cy-cli-session-error" title={sess.run_error}>
                        <IconAlert size={12} />
                        <span>{sess.run_error}</span>
                      </div>
                    ) : sess.last_checkpoint ? (
                      <div className="cy-cli-session-preview">{sess.last_checkpoint}</div>
                    ) : null}
                  </div>
                  <div className="cy-cli-session-actions">
                    {sess.chat_id && onOpenChat ? (
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        onClick={() => onOpenChat(sess.chat_id!)}
                      >
                        <IconExternalLink size={11} />
                        <span>打开对话</span>
                      </button>
                    ) : null}
                    {!sess.active ? (
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={resettingSessionId === sess.task_id}
                        title="清除外部 CLI 会话绑定，下次消息将重新开启干净会话"
                        onClick={() => void handleResetSession(sess)}
                      >
                        <IconRefresh
                          size={11}
                          className={cn(resettingSessionId === sess.task_id && "cy-spin")}
                        />
                        <span>重置会话</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Market Directory (Detected Local & Supported CLIs) */}
      <section className="cy-page-card cy-cli-section">
        <div className="cy-cli-section-head">
          <strong className="cy-cli-section-title">
            主流编码 CLI 市场目录 ({filteredDetected.length})
          </strong>
          <span className="cy-cli-section-meta">
            本地已安装 {filteredDetected.filter((d) => d.available).length} 款
          </span>
        </div>
        <div className="cy-cli-grid">
          {filteredDetected.map((item) => {
            const isConnected = connectedKinds.has(item.kind);
            return (
              <div key={item.kind} className="cy-cli-item-card">
                <div className="cy-cli-item-head">
                  <div className="cy-cli-item-ident">
                    <strong className="cy-cli-item-name" title={item.name}>
                      {item.name}
                    </strong>
                    {item.vendor ? (
                      <span className="cy-cli-item-vendor">{item.vendor}</span>
                    ) : null}
                  </div>
                  <span className="cy-tag cy-cli-status-tag" data-tone={item.available ? "done" : "warn"}>
                    {item.available ? "已安装" : "未安装"}
                  </span>
                </div>

                {item.description ? (
                  <p className="cy-cli-item-desc">{item.description}</p>
                ) : null}

                <div className="cy-cli-tags-row">
                  <span className="cy-tag cy-mono">cli=&quot;{item.kind}&quot;</span>
                  {item.supports_stream_json ? <span className="cy-tag">Stream-JSON</span> : null}
                  {item.supports_acp ? <span className="cy-tag">ACP</span> : null}
                  {item.supports_resume ? <span className="cy-tag">续传</span> : null}
                  {item.supports_read_only ? <span className="cy-tag">只读</span> : null}
                </div>

                <div
                  className="cy-cli-cmd-pill cy-mono"
                  title={item.available ? item.command : item.install_hint}
                >
                  {item.available ? item.command : item.install_hint}
                </div>

                <div className="cy-cli-item-footer is-end">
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
                      onClick={() => openManualPathForm(item)}
                    >
                      <IconFolderOpen size={11} />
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
