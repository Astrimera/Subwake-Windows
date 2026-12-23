import { useI18n, type I18nContextValue } from "../../i18n";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  DesktopHarnessSession,
  LocalProject,
  V1AcpWorker,
  V1CachedCliProbe,
  V1CliActiveTurn,
  V1CliSessionOverview,
  V1CliStatusSnapshot,
  V1DetectedCliAgent,
} from "../../types/protocol";
import { cn, formatCliElapsed } from "../../lib/format";
import { formatCommandArgs, parseCommandArgs } from "../../lib/commandArgs";
import { desktopBinding, desktopTextValid, desktopPeers, desktopWorkerName, harnessBinding, isDesktopWorker, isHarnessApp, isHarnessWorker } from "../../lib/desktopWorkers";
import type { DesktopPromptTarget } from "../../lib/desktopWorkers";
import { DesktopMessages } from "../DesktopMessages";
import { DesktopHarnessBrowser } from "../DesktopHarnessBrowser";
import { DesktopMode, DesktopSessionPicker } from "../DesktopSessionPicker";
import { WorkerRemovalDialog } from "../WorkerRemovalDialog";
import { parseCliEnvironment } from "../../lib/cliEnvironment";
import { checkSelectedWorkers, currentCliChecks } from "../../lib/cliChecks";
import { desktopBridge, hasDesktopBridge, makeRequestId } from "../../lib/ipc";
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
  IconMonitor,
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
  requestId?: string;
  workerId: string;
  desktopCommand?: string;
  onOpened?: (id: string) => void;
  workerName?: string;
  projectId?: string | null;
  projectRoot?: string | null;
  projectLabel?: string | null;
  title?: string;
  prompt?: string;
  readOnly?: boolean;
}

export interface CliWorkersPanelProps {
  desktopTarget?: DesktopPromptTarget;
  onDesktopTargetHandled?: () => void;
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
  revision?: number;
  id: string | null; // null = create new
  mode: "create" | "edit" | "manual-path";
  name: string;
  kind: string;
  command: string;
  protocol: "auto" | "cli" | "acp" | "desktop";
  model: string;
  argsText: string;
  envText: string;
  namedByUser?: boolean;
  direct?: boolean;
  harnessSession?: DesktopHarnessSession;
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

function DesktopConfig({ app }: { app: V1DetectedCliAgent }) {
  const { t } = useI18n();
  const [copy, setCopy] = useState<"ready" | "copied" | "manual">("ready");
  const config = app.desktop_config;
  const format = app.kind === "chatgpt-desktop" ? "TOML" : "JSON";
  useEffect(() => {
    if (copy !== "copied") return;
    const timer = window.setTimeout(() => setCopy("ready"), 2400);
    return () => window.clearTimeout(timer);
  }, [copy]);
  if (!config) return <span className="cy-cli-section-meta">{t("cli.configUnavailable")}</span>;
  return (
    <div className="cy-desktop-config">
      <button type="button" className="cy-btn cy-btn-sm" onClick={async () => {
        try {
          await navigator.clipboard.writeText(config);
          setCopy("copied");
        } catch {
          setCopy("manual");
        }
      }}>
        {copy === "copied" ? <IconCheck size={12} /> : <IconCopy size={12} />}
        {t(copy === "copied" ? "cli.copied" : "cli.copyConfig")}
      </button>
      <span className="cy-tag cy-mono">{format}</span>
      {copy === "manual" && (
        <label className="cy-field">
          {t("cli.copyError")}
          <textarea readOnly className="cy-textarea cy-mono" rows={4} value={config} onFocus={e => e.currentTarget.select()} />
        </label>
      )}
    </div>
  );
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
    return formatCommandArgs(arr);
  } catch {
    return "";
  }
}

function protocolBadgeLabel(protocol?: string, kind?: string): string {
  const p = (protocol || "auto").toLowerCase();
  if (p === "acp") return "ACP JSON-RPC";
  if (p === "cli") return "CLI Stream";
  if (p === "desktop") return "Desktop";
  return kind === "custom" ? "Auto (ACP)" : "Auto (CLI)";
}

function formatTimeAgo(t: I18nContextValue["t"], tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 45) return t("cli.now");
  if (diffSec < 3600) return t("cli.minutesAgo", { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t("cli.hoursAgo", { n: Math.floor(diffSec / 3600) });
  return t("cli.daysAgo", { n: Math.floor(diffSec / 86400) });
}

function describeSessionState(t: I18nContextValue["t"], session: V1CliSessionOverview): {
  label: string;
  tone: "mint" | "done" | "warn" | "error" | "accent";
} {
  if (session.active || session.run_state === "running") {
    return { label: t("cli.running"), tone: "mint" };
  }
  if (session.run_state === "queued") {
    return { label: t("cli.queued"), tone: "accent" };
  }
  if (session.run_state === "cancelled") {
    return { label: t("cli.stopped"), tone: "warn" };
  }
  if (session.run_state === "failed" || Boolean(session.run_error)) {
    const isTimeout = Boolean(
      session.run_error &&
        (session.run_error.includes("timed out") ||
          session.run_error.includes("超时"))
    );
    return { label: isTimeout ? t("cli.timedOut") : t("cli.failed"), tone: "error" };
  }
  if (session.interrupted) {
    return { label: t("cli.interrupted"), tone: "warn" };
  }
  if (session.run_state === "succeeded") {
    return { label: t("cli.completed"), tone: "done" };
  }
  return { label: session.session_verified ? t("cli.ready") : t("cli.pending"), tone: "accent" };
}

export function CliWorkersPanel({
  desktopTarget,
  onDesktopTargetHandled,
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
  const { t } = useI18n();
  const [workers, setWorkers] = useState<V1AcpWorker[]>([]);
  const [preview, setPreview] = useState<{ id: string; justConnected?: boolean } | null>(null);
  const previewWorker = workers.find(w => w.id === preview?.id);
  const closePreview = useCallback(() => setPreview(null), []);
  const [detected, setDetected] = useState<V1DetectedCliAgent[]>([]);
  const [serverActiveTurns, setServerActiveTurns] = useState<V1CliActiveTurn[]>([]);
  const [recentSessions, setRecentSessions] = useState<V1CliSessionOverview[]>([]);
  const [localSearch, setLocalSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [probingAll, setProbingAll] = useState(false);
  const [connectingKind, setConnectingKind] = useState<string | null>(null);
  const [checking, setChecking] = useState<Set<string>>(new Set());
  const [cachedChecks, setCachedChecks] = useState<Record<string, V1CachedCliProbe>>({});
  const probeResults = useMemo(() => currentCliChecks(workers, cachedChecks), [workers, cachedChecks]);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [resettingSessionId, setResettingSessionId] = useState<string | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [bindingError, setBindingError] = useState<string | null>(null);
  const [pickingFile, setPickingFile] = useState(false);
  const [copiedHint, setCopiedHint] = useState(false);
  const [form, setForm] = useState<WorkerFormState | null>(null);
  const [formOpenNonce, setFormOpenNonce] = useState(0);
  const [showEnvironment, setShowEnvironment] = useState(false);
  const envField = useRef<HTMLTextAreaElement>(null);
  const [launchForm, setLaunchForm] = useState<LaunchFormState | null>(null);
  const [launching, setLaunching] = useState(false);
  const pendingLaunch = useRef<{ key: string; id: string } | null>(null);
  const [launchError, setLaunchError] = useState("");
  const [pickingLaunchDir, setPickingLaunchDir] = useState(false);
  const [showAllSessions, setShowAllSessions] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const commandInputRef = useRef<HTMLInputElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const launchPromptRef = useRef<HTMLTextAreaElement | null>(null);
  const refreshId = useRef(0);
  const checkSession = useRef(0);
  useEffect(() => () => { refreshId.current++; checkSession.current++; }, []);

  const applyProbeMap = useCallback((probes?: Record<string, V1CachedCliProbe>) => {
    if (!probes) return;
    setCachedChecks((prev) => {
      const next = { ...prev };
      for (const [wid, entry] of Object.entries(probes)) {
        const old = next[wid];
        if (!old || (entry.worker_updated_at ?? 0) > (old.worker_updated_at ?? 0) ||
          (entry.worker_updated_at === old.worker_updated_at && !(entry.probed_at < old.probed_at))) {
          next[wid] = entry;
        }
      }
      return next;
    });
  }, []);

  const loadAll = useCallback(async () => {
    if (!hasDesktopBridge()) {
      setLoading(false);
      return;
    }
    const token = ++refreshId.current;
    setLoading(true);
    setError(null);
    try {
      const res = await workApi.acpWorkers();
      if (token !== refreshId.current) return;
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

    } catch (err) {
      if (token === refreshId.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (token === refreshId.current) setLoading(false);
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

  const { filteredDetected, desktopApps } = useMemo(() => {
    const list = q
      ? detected.filter((d) =>
          [d.name, d.kind, d.vendor || "", d.description || "", d.command]
            .join(" ")
            .toLowerCase()
            .includes(q)
        )
      : detected;
    return {
      desktopApps: list.filter((d) => d.default_protocol === "desktop"),
      filteredDetected: list.filter((d) => d.default_protocol !== "desktop")
        .sort((a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name)),
    };
  }, [detected, q]);

  const peerLabels = useMemo(() => new Map([
    ...detected.flatMap((d) => desktopPeers(d).map((w) => [w.command, w.title || d.name] as const)),
    ...workers.filter(isHarnessWorker).map(w => [w.command, w.name] as const),
  ]), [detected, workers]);
  const enabledWorkers = useMemo(() => workers.filter((w) => w.enabled), [workers]);
  const launchWorkers = useMemo(() => enabledWorkers.filter((w) =>
    !isDesktopWorker(w) || isHarnessApp(w) || (peerLabels.has(w.command) && !latestSessionByWorker.has(w.id) && !activeTurnsByWorker.has(w.id))
  ), [enabledWorkers, peerLabels, latestSessionByWorker, activeTurnsByWorker]);
  const readyIds = useMemo(() => new Set(enabledWorkers.filter((w) =>
    probeResults[w.id]?.ok === true && (!isDesktopWorker(w) || peerLabels.has(w.command))
  ).map(w => w.id)), [enabledWorkers, probeResults, peerLabels]);

  const connectedKinds = useMemo(() => new Set(workers.map((w) => w.kind)), [workers]);
  const availableNotConnectedCount = useMemo(
    () => detected.filter((d) => d.default_protocol !== "desktop" && d.available && !connectedKinds.has(d.kind)).length,
    [detected, connectedKinds]
  );

  const checkWorker = useCallback(async (worker: V1AcpWorker, notify = false) => {
    const { id, name, updated_at } = worker;
    setChecking(prev => new Set(prev).add(id));
    try {
      const { probe } = await workApi.probeAcpWorker(id);
      if (probe.worker_updated_at != null && probe.worker_updated_at !== updated_at) return false;
      applyProbeMap({ [id]: { worker_updated_at: updated_at, ...probe } });
      if (notify) onNotify?.(probe.ok
        ? [t("cli.available", { name }), probe.version].filter(Boolean).join(" · ")
        : t("cli.probeError", { name, reason: probe.error || t("cli.unknown") }), probe.ok ? "success" : "error");
      return probe.ok;
    } catch (reason) {
      if (notify) onNotify?.(reason instanceof Error ? reason.message : String(reason), "error");
      return false;
    } finally {
      setChecking(prev => { const next = new Set(prev); next.delete(id); return next; });
    }
  }, [applyProbeMap, onNotify, t]);

  const checkSelection = useCallback(async (items: V1AcpWorker[], all = false) => {
    const session = checkSession.current;
    setProbingAll(true);
    try {
      let ok = 0, failed = 0;
      // The server checks four at a time, with a 15s timeout per executable.
      // Split larger lists so a single long batch cannot time out at the IPC boundary.
      if (all && items.length <= 8) {
        const { probes } = await workApi.probeAllAcpWorkers();
        applyProbeMap(probes);
        ok = items.filter(w => probes[w.id]?.ok).length;
        failed = items.length - ok;
      } else {
        const result = await checkSelectedWorkers(items, checkWorker, () => checkSession.current !== session);
        ok = result.passed;
        failed = result.failed;
      }
      if (checkSession.current === session) onNotify?.(failed === 0
        ? t("cli.probesGood", { ok, all: ok })
        : t("cli.probesSome", { ok, failed }), failed === 0 ? "success" : "error");
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setProbingAll(false);
    }
  }, [applyProbeMap, checkWorker, onNotify, t]);

  const checkTargets = q ? filteredWorkers.filter(w => w.enabled) : enabledWorkers;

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
          ? t("cli.added", { n: res.added_count })
          : t("cli.allConnected"),
        "success"
      );
      if (res.added?.length) await checkSelection(res.added);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSyncingAll(false);
    }
  }, [applyProbeMap, checkSelection, onCountChange, onNotify, syncingAll, t]);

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
        onNotify?.(t("cli.addedOne", { name: item.name }), "success");
        await loadAll();
        if (created?.id && created.enabled) void checkWorker(created, true);
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setConnectingKind(null);
      }
    },
    [checkWorker, connectingKind, loadAll, onNotify, t]
  );

  const handleToggleEnabled = useCallback(
    async (w: V1AcpWorker) => {
      try {
        const updated = await workApi.updateAcpWorker(w.id, { enabled: !w.enabled, expected_updated_at: w.updated_at });
        setWorkers((prev) => prev.map((item) => (item.id === w.id ? updated : item)));
        onNotify?.(t(updated.enabled ? "cli.activated" : "cli.deactivated", { name: w.name }), "info");
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [onNotify, t]
  );



  const handleResetSession = useCallback(
    async (session: V1CliSessionOverview) => {
      if (resettingSessionId) return;
      setResettingSessionId(session.task_id);
      try {
        await workApi.resetAcpSession(session.task_id);
        setRecentSessions((prev) => prev.filter((s) => s.task_id !== session.task_id));
        const worker = workers.find((w) => w.id === session.worker_id);
        onNotify?.(t(isDesktopWorker(worker) && !isHarnessApp(worker) ? "cli.peerReleased" : "cli.resetDone"), "success");
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setResettingSessionId(null);
      }
    },
    [onNotify, resettingSessionId, t, workers]
  );

  const handleCancelActiveTurn = useCallback(
    async (runId: string, protocol: string) => {
      if (!onCancelRun || cancellingRunId) return;
      setCancellingRunId(runId);
      try {
        await onCancelRun(runId);
        onNotify?.(t(protocol === "desktop" ? "cli.stoppedWaiting" : "cli.stopping"), "info");
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setCancellingRunId(null);
      }
    },
    [cancellingRunId, onCancelRun, onNotify, t]
  );

  const handleQuickChat = useCallback(
    async (worker: V1AcpWorker) => {
      if (!onStartCliChat || launching) return;
      setLaunching(true);
      const project = isDesktopWorker(worker) && !isHarnessApp(worker) ? undefined : projects[0];
      try {
        await onStartCliChat({
          workerId: worker.id,
          workerName: worker.name,
          projectId: project?.id ?? null,
          projectRoot: project?.cwd ?? null,
          projectLabel: project?.label ?? null,
        });
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setLaunching(false);
      }
    },
    [launching, onNotify, onStartCliChat, projects, t]
  );

  const openLaunchModal = useCallback(
    (worker?: V1AcpWorker) => {
      const defaultWorker = worker || launchWorkers[0];
      if (!defaultWorker) {
        onNotify?.(t("cli.connectFirst"), "error");
        return;
      }
      const firstProj = projects[0];
      pendingLaunch.current = null;
      setLaunchError("");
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
    [launchWorkers, onNotify, projects, t]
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
  }, [onNotify, pickingLaunchDir, projects, t]);

  const selectedWorker = launchWorkers.find((w) => w.id === launchForm?.workerId);
  const desktopLaunch = isDesktopWorker(selectedWorker);
  const fixedDesktop = desktopLaunch && !isHarnessApp(selectedWorker);
  const invalidDesktopPrompt = desktopLaunch && !desktopTextValid(launchForm?.prompt || "");

  const handleSubmitLaunch = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!launchForm || !onStartCliChat || launching || invalidDesktopPrompt) return;
      const worker = selectedWorker;
      if (!worker) {
        onNotify?.(t("cli.chooseValid"), "error");
        return;
      }
      const key = JSON.stringify(launchForm);
      if (pendingLaunch.current?.key !== key) pendingLaunch.current = { key, id: makeRequestId() };
      setLaunchError("");
      setLaunching(true);
      try {
        const chosenProj =
          !fixedDesktop && launchForm.projectMode === "project"
            ? projects.find((p) => p.id === launchForm.projectId)
            : null;
        if (!fixedDesktop && launchForm.projectMode === "project" && !chosenProj) {
          throw new Error(t("chat.draftProjectMissing"));
        }
        await onStartCliChat({
          requestId: pendingLaunch.current.id,
          workerId: worker.id,
          workerName: worker.name,
          projectId: chosenProj?.id ?? null,
          projectRoot:
            !fixedDesktop && launchForm.projectMode === "custom"
              ? launchForm.customRoot.trim() || null
              : chosenProj?.cwd ?? null,
          projectLabel:
            !fixedDesktop && launchForm.projectMode === "custom"
              ? launchForm.customLabel.trim() || null
              : chosenProj?.label ?? null,
          title: launchForm.title.trim() || undefined,
          prompt: launchForm.prompt.trim() || undefined,
          readOnly: !desktopLaunch && launchForm.readOnly,
        });
        pendingLaunch.current = null;
        setLaunchForm(null);
      } catch (err) {
        setLaunchError(err instanceof Error ? err.message : String(err));
      } finally {
        setLaunching(false);
      }
    },
    [launchForm, launching, onNotify, onStartCliChat, projects, selectedWorker, desktopLaunch, fixedDesktop, invalidDesktopPrompt, t]
  );

  const openCreateForm = useCallback(() => {
    setCopiedHint(false);
    setForm({ ...EMPTY_FORM, mode: "create" });
    setFormOpenNonce((n) => n + 1);
  }, []);

  const openDesktopForm = useCallback((app: V1DetectedCliAgent | V1AcpWorker, target?: DesktopPromptTarget, direct = false) => {
    const worker = "id" in app ? app : null;
    setBindingError(null);
    const peer = "desktop_channels" in app
      ? app.desktop_channels?.find((item) => item.command === target?.command) : undefined;
    const name = worker?.name ?? desktopWorkerName(app.name, peer?.title, workers);
    setForm({
      ...EMPTY_FORM,
      id: worker?.id ?? null,
      revision: worker?.updated_at,
      mode: worker ? "edit" : "create",
      namedByUser: Boolean(worker),
      direct: worker ? isHarnessWorker(worker) : direct,
      name,
      kind: app.kind,
      command: worker?.command ?? target?.command ?? "",
      protocol: "desktop",
      enabled: worker?.enabled ?? true,
    });
    setFormOpenNonce((n) => n + 1);
    if (!target) void loadAll();
  }, [loadAll, workers]);

  const connectApp = useCallback(async (app: V1DetectedCliAgent) => {
    const current = workers.find(w => isHarnessApp(w) && w.kind === app.kind);
    setConnectingKind(app.kind);
    setBindingError(null);
    try {
      const saved = current
        ? current.enabled ? current : await workApi.updateAcpWorker(current.id, { enabled: true, expected_updated_at: current.updated_at })
        : await workApi.createAcpWorker({
          name: desktopWorkerName(app.name, undefined, workers), kind: app.kind, command: `harness:${app.kind}:app`,
          protocol: "desktop", args: [], env: {}, enabled: true,
        });
      await loadAll();
      setPreview({ id: saved.id, justConnected: !current?.enabled });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setBindingError(message);
      onNotify?.(message, "error");
    } finally {
      setConnectingKind(null);
    }
  }, [workers, loadAll, onNotify]);

  const scannedTarget = useRef(desktopTarget);
  const handledTarget = useRef<DesktopPromptTarget | null>(null);
  useEffect(() => {
    if (!desktopTarget || loading || desktopTarget === handledTarget.current) return;
    // Settings can remain mounted while the home page discovers newly connected peers.
    if (scannedTarget.current !== desktopTarget) {
      scannedTarget.current = desktopTarget;
      void loadAll();
      return;
    }
    const app = detected.find(d => d.default_protocol === "desktop" && d.kind === desktopTarget.kind);
    if (!app) return;
    handledTarget.current = desktopTarget;
    void connectApp(app);
    onDesktopTargetHandled?.();
  }, [desktopTarget, detected, loading, loadAll, connectApp, onDesktopTargetHandled]);

  const openEditForm = useCallback((w: V1AcpWorker) => {
    if (isDesktopWorker(w)) {
      openDesktopForm(w);
      return;
    }
    setCopiedHint(false);
    setForm({
      id: w.id,
      revision: w.updated_at,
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
  }, [openDesktopForm]);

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
  const environment = useMemo(() => parseCliEnvironment(form?.envText ?? ""), [form?.envText]);
  const savedWorker = form?.id ? workers.find(w => w.id === form.id) : undefined;
  const staleForm = !!form?.id && (!savedWorker || savedWorker.updated_at !== form.revision);
  const savedEnv = savedWorker?.env_json;
  const hasSavedEnv = Boolean(form?.id && savedEnv && savedEnv !== "{}");
  const environmentUnchanged = Boolean(form?.id && form.envText === formatEnvLines(savedEnv));
  const envError = environment.invalidLine && !environmentUnchanged
    ? t(environment.reason === "format" ? "cli.envMalformed" :
        environment.reason === "duplicate" ? "cli.envDuplicate" : "cli.envOverLimit",
      { line: environment.invalidLine })
    : "";
  const desktopForm = form?.protocol === "desktop";
  const directForm = desktopForm && !!form?.direct;
  const selectedApp = desktopForm ? detected.find((d) => d.kind === form.kind) : undefined;
  const peers = desktopPeers(selectedApp, workers, form?.id);
  const peerSelected = directForm && form ? !!harnessBinding(form, form.harnessSession, workers)
    : peers.some((peer) => peer.command === form?.command);
  const [refreshingPeers, setRefreshingPeers] = useState(false);
  const peerRequest = useRef<AbortController | null>(null);
  const refreshDesktop = useCallback(async () => {
    if (peerRequest.current || loading || savingForm) return;
    const controller = new AbortController();
    peerRequest.current = controller;
    setRefreshingPeers(true);
    try {
      const status = await workApi.desktopStatus(controller.signal);
      if (controller.signal.aborted) return;
      setDetected(prev => [...prev.filter(d => d.default_protocol !== "desktop"), ...status.detected]);
      setWorkers(prev => [...prev.filter(w => !isDesktopWorker(w)), ...status.items]);
      setBindingError(null);
    } catch (err) {
      if (!controller.signal.aborted) setBindingError(err instanceof Error ? err.message : String(err));
    } finally {
      if (peerRequest.current === controller) {
        peerRequest.current = null;
        setRefreshingPeers(false);
      }
    }
  }, [loading, savingForm]);
  useEffect(() => {
    // The target assistant can finish its handshake while the setup dialog is open.
    const timer = desktopForm && !directForm ? window.setInterval(() => {
      if (!document.hidden) void refreshDesktop();
    }, 8000) : undefined;
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      peerRequest.current?.abort();
    };
  }, [desktopForm, directForm, refreshDesktop]);

  useEffect(() => {
    setShowEnvironment(false);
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
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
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
      onNotify?.(t("cli.noPicker"), "info");
      return;
    }
    setPickingFile(true);
    try {
      const picked = await desktopBridge.pickSingleFile({
        title: t("cli.chooseExe"),
        filters: [
          { name: t("cli.executables"), extensions: ["exe", "cmd", "bat", "ps1", "sh"] },
          { name: t("cli.allFiles"), extensions: ["*"] },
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
        t("cli.pickerError", { reason: err instanceof Error ? err.message : String(err) }),
        "error"
      );
    } finally {
      setPickingFile(false);
    }
  }, [onNotify, pickingFile, t]);

  const handleCopyInstallHint = useCallback(
    async (hint: string) => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(hint);
          setCopiedHint(true);
          window.setTimeout(() => setCopiedHint(false), 1800);
          onNotify?.(t("cli.commandCopied"), "success");
        }
      } catch {
        onNotify?.(t("cli.copyError"), "error");
      }
    },
    [onNotify, t]
  );

  const handleSaveForm = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!form || savingForm || staleForm) return;
      if (form.protocol === "desktop" && (loading || error || !peerSelected)) return;
      if (!form.name.trim()) {
        onNotify?.(t("cli.nameRequired"), "error");
        return;
      }
      if (form.protocol !== "desktop" && envError) {
        setShowEnvironment(true);
        window.requestAnimationFrame(() => envField.current?.focus());
        return;
      }
      const args = parseCommandArgs(form.argsText);
      if (!args) {
        onNotify?.(t("v1.mcpUnclosedQuote"), "error");
        return;
      }
      setSavingForm(true);
      setBindingError(null);
      try {
        const payload = form.protocol === "desktop" ? (form.direct
          ? harnessBinding(form, form.harnessSession, workers)
          : desktopBinding(form, detected, workers)) : {
          name: form.name.trim(),
          kind: form.kind,
          command: form.command.trim() || undefined,
          protocol: form.protocol,
          model: form.model.trim(),
          args,
          ...(environmentUnchanged ? {} : { env: environment.env }),
          enabled: form.enabled,
        };
        if (!payload) return;
        const saved = form.id
          ? await workApi.updateAcpWorker(form.id, { ...payload, expected_updated_at: form.revision })
          : await workApi.createAcpWorker(payload);
        onNotify?.(t(form.id ? "cli.updated" : "cli.created", { name: payload.name }), "success");
        setForm(null);
        await loadAll();
        if (saved?.id && saved.enabled) void checkWorker(saved, true);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("worker configuration changed")) await loadAll();
        else if (form.protocol === "desktop") setBindingError(message);
        else onNotify?.(message, "error");
      } finally {
        setSavingForm(false);
      }
    },
    [form, loadAll, checkWorker, onNotify, savingForm, t, detected, workers, peerSelected, loading, error,
      environment, envError, environmentUnchanged, staleForm]
  );

  const matchingSessions = useMemo(() => {
    if (!q) return recentSessions;
    const ids = new Set(filteredWorkers.map(worker => worker.id));
    return recentSessions.filter(session => ids.has(session.worker_id) ||
      [session.chat_title, session.project_title, session.worker_name, session.worker_kind]
        .some(value => value?.toLowerCase().includes(q)));
  }, [q, filteredWorkers, recentSessions]);
  const visibleSessions = showAllSessions ? matchingSessions : matchingSessions.slice(0, 6);

  return (
    <div className="cy-cli-stack">
      {deletingId && (
        <WorkerRemovalDialog id={deletingId} onClose={() => setDeletingId(null)}
          onOpenChat={onOpenChat}
          onRemoved={(name) => {
            setWorkers((prev) => prev.filter((item) => item.id !== deletingId));
            setRecentSessions((prev) => prev.filter((item) => item.worker_id !== deletingId));
            setDeletingId(null);
            onNotify?.(t("cli.removed", { name }), "info");
            void loadAll();
          }}
        />
      )}
      {previewWorker && isHarnessApp(previewWorker) ? (
        <DesktopHarnessBrowser key={previewWorker.id} worker={previewWorker}
          justConnected={preview?.justConnected} onClose={closePreview} />
      ) : previewWorker && isDesktopWorker(previewWorker) && (
        <DesktopMessages key={previewWorker.id + previewWorker.command} worker={previewWorker} onClose={closePreview} />
      )}
      {/* Top Action Banner */}
      <section className="cy-page-card cy-cli-section">
        <div className="cy-cli-hero">
          <div className="cy-cli-hero-copy">
            <div className="cy-cli-hero-title-row">
              <span className="cy-cli-hero-icon" aria-hidden="true">
                <IconTerminal size={15} />
              </span>
              <h2 className="cy-cli-hero-title">{t("cli.title")}</h2>
              <span className="cy-tag" data-tone="mint">
                {t("cli.counts", { connected: enabledWorkers.length, ready: readyIds.size })}
              </span>
              {activeTurns.length > 0 ? (
                <span className="cy-tag cy-cli-live-pill" data-tone="done">
                  <span className="cy-cli-live-dot" aria-hidden="true" />
                  <span>{t("cli.runningCount", { n: activeTurns.length })}</span>
                </span>
              ) : null}
            </div>
            <p className="cy-cli-hero-desc">
              {t("cli.intro")}
            </p>
          </div>
          <div className="cy-cli-hero-actions">
            {onStartCliChat && launchWorkers.length > 0 ? (
              <button
                type="button"
                className="cy-btn cy-btn-primary cy-btn-sm"
                disabled={launching}
                onClick={() => openLaunchModal()}
              >
                <IconPlay size={12} />
                <span>{t("cli.launch")}</span>
              </button>
            ) : null}
            {enabledWorkers.length > 0 ? (
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={probingAll || loading || syncingAll || checking.size > 0 || !checkTargets.length}
                onClick={() => void checkSelection(checkTargets, !q)}
              >
                <IconActivity size={13} className={cn(probingAll && "cy-spin")} />
                <span>{probingAll ? t("cli.checking") : q ? t("cli.checkFiltered", { n: checkTargets.length }) : t("cli.checkAll")}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="cy-btn cy-btn-mint cy-btn-sm"
              disabled={syncingAll || loading || probingAll || !!connectingKind}
              onClick={() => void handleSyncDetected()}
            >
              {syncingAll ? <IconRefresh size={13} className="cy-spin" /> : <IconPlug size={13} />}
              <span>
                {availableNotConnectedCount > 0
                  ? t("cli.connectAll", { n: availableNotConnectedCount })
                  : t("cli.sync")}
              </span>
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={openCreateForm}
            >
              <IconPlus size={13} />
              <span>{t("cli.custom")}</span>
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-icon"
              disabled={loading}
              title={t("cli.refresh")}
              aria-label={t("cli.refresh")}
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
              placeholder={t("cli.searchHint")}
              aria-label={t("cli.search")}
            />
            {localSearch ? (
              <button
                type="button"
                className="cy-input-clear-btn"
                aria-label={t("cli.clear")}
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
              <span>{activeTurns.some((turn) => turn.protocol === "desktop")
                ? t("cli.externalTasks", { n: activeTurns.length })
                : t("cli.activeTasks", { n: activeTurns.length })}</span>
            </strong>
            <span className="cy-cli-section-meta">{t("cli.live")}</span>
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
                          <span>{t("cli.view")}</span>
                        </button>
                      ) : null}
                      {turn.run_id && onCancelRun ? (
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm cy-btn-danger"
                          disabled={cancellingRunId === turn.run_id}
                          onClick={() => void handleCancelActiveTurn(turn.run_id!, turn.protocol)}
                        >
                          <IconStop size={11} />
                          <span>{cancellingRunId === turn.run_id ? t("cli.cancelling") : t(turn.protocol === "desktop" ? "cli.stopWaiting" : "cli.cancel")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <div className="cy-cli-live-activity">{turn.activity}</div>
                  <div className="cy-cli-live-metrics">
                    <span className="cy-cli-metric">
                      <IconClock size={11} />
                      <span>{t("cli.elapsed", { duration: formatCliElapsed(t, elapsedSecs) })}</span>
                    </span>
                    <span className={cn("cy-cli-metric", idleWarn && "is-warn")}>
                      <span>
                        {idleSecs < 5
                          ? t("cli.fresh")
                          : t("cli.lastOutput", { duration: formatCliElapsed(t, idleSecs) })}
                        {turn.idle_timeout_secs > 0
                          ? t("cli.idleLimit", { limit: formatCliElapsed(t, turn.idle_timeout_secs) })
                          : ""}
                      </span>
                    </span>
                    <span className="cy-cli-metric">
                      <span>{t("cli.steps", { n: turn.step_count })}</span>
                    </span>
                    {turn.output_chars > 0 ? (
                      <span className="cy-cli-metric">
                        <span>{t("cli.chars", { n: turn.output_chars })}</span>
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

      {desktopApps.length > 0 && (
        <section className="cy-page-card cy-cli-section">
          <div className="cy-cli-section-head">
            <strong className="cy-cli-section-title">{t("cli.desktopApps")}</strong>
            <button type="button" className="cy-btn cy-btn-sm" disabled={loading || refreshingPeers} onClick={() => void refreshDesktop()}>
              <IconRefresh size={12} className={cn(refreshingPeers && "cy-spin")} />
              <span>{t("cli.refreshPeers")}</span>
            </button>
          </div>
          <p className="cy-cli-item-desc">{t("cli.desktopIntro")}</p>
          {!desktopForm && bindingError && <p className="cy-alert cy-alert-error">{bindingError}</p>}
          <div className="cy-cli-grid cy-harness-grid">
            {desktopApps.map((app) => {
              const connected = workers.find(w => isHarnessApp(w) && w.kind === app.kind);
              return (
                <div key={app.kind} className="cy-cli-item-card">
                  <div className="cy-cli-item-head">
                    <div className="cy-cli-item-ident">
                      <span className="cy-cli-item-icon" aria-hidden="true"><IconMonitor size={14} /></span>
                      <strong className="cy-cli-item-name" title={app.name}>{app.name}</strong>
                    </div>
                  </div>
                  <div className="cy-cli-tags-row">
                    <span className="cy-tag" data-tone={connected?.enabled ? "mint" : "accent"}>
                      {t(connected?.enabled ? "cli.appConnected" : app.available ? "cli.appOpen" : app.installed ? "cli.appInstalled" : "cli.notDetected")}
                    </span>
                  </div>
                  <div className="cy-cli-item-footer cy-harness-actions">
                    {connected?.enabled ? <>
                      <button type="button" className="cy-btn cy-btn-sm cy-btn-mint" onClick={() => openLaunchModal(connected)}>
                        <IconChat size={12} />{t("cli.appNew")}
                      </button>
                      <button type="button" className="cy-btn cy-btn-sm" onClick={() => setPreview({ id: connected.id })}>
                        <IconFolderOpen size={13} />{t("cli.appLibrary")}
                      </button>
                    </> : <button type="button" className="cy-btn cy-btn-sm cy-btn-mint"
                      disabled={loading || !!connectingKind} onClick={() => void connectApp(app)}>
                      {connectingKind === app.kind ? <IconRefresh size={12} className="cy-spin" /> : <IconMonitor size={12} />}
                      {t("cli.appConnect")}
                    </button>}
                  </div>
                  <details className="cy-harness-legacy">
                    <summary>{t("cli.appLegacy")}</summary>
                    <button type="button" className="cy-btn cy-btn-sm" disabled={loading} onClick={() => openDesktopForm(app)}>
                      {t(desktopPeers(app, workers).length ? "cli.bindPeer" : "cli.setupPeer")}
                    </button>
                    <DesktopConfig app={app} />
                  </details>
                </div>
              );
            })}
          </div>
        </section>
      )}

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
                        {t("cli.newChat")}
                      </h3>
                      <p className="cy-modal-subtitle">
                        {t(isHarnessApp(selectedWorker) ? "cli.appLaunch" : isHarnessWorker(selectedWorker) ? "cli.directLaunch" : desktopLaunch ? "cli.desktopLaunch" : "cli.startHelp")}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="cy-btn cy-btn-icon"
                    disabled={launching || pickingLaunchDir}
                    onClick={closeLaunchModal}
                    aria-label={t("cli.close")}
                  >
                    <IconX size={14} />
                  </button>
                </div>

                <form onSubmit={(e) => void handleSubmitLaunch(e)} className="cy-cli-modal-form">
                  <div className="cy-modal-body cy-cli-modal-body">
                    <div className="cy-cli-form-grid">
                      <div className="cy-field">
                        <span className="cy-field-label">{t("cli.choose")}</span>
                        <CustomSelect
                          ariaLabel={t("cli.choose")}
                          value={launchForm.workerId}
                          options={launchWorkers.map((w) => ({
                            value: w.id,
                            label: w.name,
                            description: isDesktopWorker(w) ? peerLabels.get(w.command) : w.model ? `${w.kind} · ${w.model}` : w.kind,
                          }))}
                          onChange={(val) =>
                            setLaunchForm((prev) =>
                              prev ? { ...prev, workerId: val } : prev
                            )
                          }
                        />
                      </div>

                      {desktopLaunch && selectedWorker ? (
                        <div className="cy-field">
                          <span className="cy-field-label">{t(fixedDesktop ? "cli.peer" : "cli.desktopApps")}</span>
                          <span className="cy-cli-cmd-pill" title={peerLabels.get(selectedWorker.command)}>
                            {peerLabels.get(selectedWorker.command)}
                          </span>
                        </div>
                      ) : <div className="cy-field">
                        <span className="cy-field-label">{t("cli.execution")}</span>
                        <CustomSelect
                          ariaLabel={t("cli.execution")}
                          value={launchForm.readOnly ? "plan" : "default"}
                          options={[
                            {
                              value: "default",
                              label: t("cli.normal"),
                              description: t("cli.normalHelp"),
                            },
                            {
                              value: "plan",
                              label: t("cli.plan"),
                              description: t("cli.planHelp"),
                            },
                          ]}
                          onChange={(val) =>
                            setLaunchForm((prev) =>
                              prev ? { ...prev, readOnly: val === "plan" } : prev
                            )
                          }
                        />
                      </div>}
                    </div>

                    {desktopLaunch && <p className="cy-cli-item-desc">{t("cli.desktopLimits")}</p>}
                    {!fixedDesktop && <div className="cy-field">
                      <span className="cy-field-label">{t("cli.directory")}</span>
                      <div className="cy-cli-cmd-input-row">
                        <CustomSelect
                          id="cy-cli-launch-project"
                          ariaLabel={t("cli.directory")}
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
                              label: t("cli.noProject"),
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
                                    label: launchForm.customLabel || t("cli.customFolder"),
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
                          <span>{pickingLaunchDir ? t("cli.opening") : t("cli.chooseFolder")}</span>
                        </button>
                      </div>
                    </div>}

                    <label className="cy-field">
                      <span className="cy-field-label">{t("cli.taskTitle")}</span>
                      <input
                        className="cy-input"
                        value={launchForm.title}
                        placeholder={t("cli.taskTitleHint")}
                        onChange={(e) =>
                          setLaunchForm((prev) =>
                            prev ? { ...prev, title: e.target.value } : prev
                          )
                        }
                      />
                    </label>

                    <label className="cy-field">
                      <span className="cy-field-label">
                        {t("cli.firstTask")}
                      </span>
                      <textarea
                        ref={launchPromptRef}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) &&
                              !event.nativeEvent.isComposing && event.keyCode !== 229 && !launching) {
                            event.preventDefault();
                            event.currentTarget.form?.requestSubmit();
                          }
                        }}
                        aria-invalid={invalidDesktopPrompt}
                        className="cy-textarea"
                        rows={4}
                        value={launchForm.prompt}
                        placeholder={t("cli.taskHint")}
                        onChange={(e) =>
                          setLaunchForm((prev) =>
                            prev ? { ...prev, prompt: e.target.value } : prev
                          )
                        }
                      />
                    </label>
                  </div>

                  {launchError && <p className="cy-alert cy-alert-error" role="alert">{launchError}</p>}
                  <div className="cy-modal-footer cy-cli-modal-footer">
                    <span className="cy-cli-form-toggle-label">
                      {t(invalidDesktopPrompt ? "cli.desktopPromptLimit" : desktopLaunch ? "cli.stopHelp" : "cli.liveHelp")}
                    </span>
                    <div className="cy-cli-form-actions">
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={launching || pickingLaunchDir}
                        onClick={closeLaunchModal}
                      >
                        {t("cli.dismiss")}
                      </button>
                      <button
                        type="submit"
                        className="cy-btn cy-btn-primary cy-btn-sm"
                        disabled={launching || pickingLaunchDir || !selectedWorker || invalidDesktopPrompt}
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
                            ? t("cli.creating")
                            : launchForm.prompt.trim()
                              ? t("cli.start")
                              : t("cli.openChat")}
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
                      {desktopForm ? <IconMonitor size={15} /> : <IconTerminal size={15} />}
                    </span>
                    <div className="cy-cli-modal-titles">
                      <h3 id="cy-cli-modal-title" className="cy-modal-title">
                        {desktopForm ? t(form.id ? "cli.rebindPeer" : directForm ? "cli.directSessions" : peers.length ? "cli.bindPeer" : "cli.setupPeer") : form.mode === "edit"
                          ? t("cli.edit", { name: form.name })
                          : form.mode === "manual-path"
                            ? t("cli.manualPath", { name: form.name || form.kind })
                            : t("cli.add")}
                      </h3>
                      <p className="cy-modal-subtitle">
                        {desktopForm ? selectedApp?.name || form.name : form.mode === "manual-path"
                          ? t("cli.manualHelp")
                          : t("cli.addHelp")}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="cy-btn cy-btn-icon"
                    disabled={savingForm || pickingFile}
                    onClick={closeForm}
                    aria-label={t("cli.close")}
                  >
                    <IconX size={14} />
                  </button>
                </div>

                <form onSubmit={(e) => void handleSaveForm(e)} className="cy-cli-modal-form">
                  <div className="cy-modal-body cy-cli-modal-body">
                    {staleForm && <div className="cy-alert" role="alert">
                      <span>{t("cli.workerChanged")}</span>
                      {savedWorker && <button className="cy-btn cy-btn-sm" type="button" disabled={savingForm || loading}
                        onClick={() => openEditForm(savedWorker)}>{t("cli.loadLatest")}</button>}
                    </div>}
                    {desktopForm ? (
                      <>
                        <DesktopMode direct={directForm} locked={savingForm} onSwitch={direct => {
                          setBindingError(null);
                          setForm(prev => prev && { ...prev, direct, command: "", harnessSession: undefined,
                            name: prev.namedByUser ? prev.name : desktopWorkerName(selectedApp?.name || prev.kind, undefined, workers) });
                          if (!direct) void refreshDesktop();
                        }} />
                        {directForm ? (
                          <DesktopSessionPicker key={formOpenNonce} kind={form.kind} currentId={form.id}
                            workers={workers} selected={form.harnessSession} locked={savingForm}
                            onSelect={item => {
                              setBindingError(null);
                              setForm(prev => prev && { ...prev, harnessSession: item, command: item?.command || "",
                                name: prev.namedByUser ? prev.name : desktopWorkerName(item?.title || selectedApp?.name || prev.kind, undefined, workers) });
                            }} />
                        ) : <>
                        {selectedApp && (
                          <div className="cy-desktop-setup">
                            <DesktopConfig app={selectedApp} />
                            <ol>
                              <li>{t(form.kind === "chatgpt-desktop" ? "cli.setupCodex" : "cli.setupJson")}</li>
                              <li>{t("cli.setupCard")}</li>
                              <li>{t("cli.setupReply")}</li>
                            </ol>
                          </div>
                        )}
                        <div className="cy-field">
                          <span className="cy-field-label">{t("cli.peer")}</span>
                          <div className="cy-cli-cmd-input-row">
                            <CustomSelect
                              ariaLabel={t("cli.peer")}
                              value={peerSelected ? form.command : ""}
                              placeholder={t(peers.length ? "cli.pickPeer" : "cli.noFreePeers")}
                              disabled={savingForm || loading || !peers.length || Boolean(error)}
                              options={peers.map((w, index) => ({
                                value: w.command,
                                label: `${index + 1} · ${w.title || selectedApp?.name || form.name}`,
                              }))}
                              onChange={(command) => {
                                setBindingError(null);
                                const peer = peers.find((item) => item.command === command);
                                setForm((f) => f && {
                                  ...f, command,
                                  name: f.namedByUser || !selectedApp ? f.name
                                    : desktopWorkerName(selectedApp.name, peer?.title, workers),
                                });
                              }}
                            />
                            <button
                              type="button"
                              className="cy-btn cy-btn-sm cy-cli-browse-btn"
                              disabled={loading || savingForm || refreshingPeers}
                              onClick={() => void refreshDesktop()}
                            >
                              <IconRefresh size={13} className={cn(refreshingPeers && "cy-spin")} />
                              {t("cli.refreshPeers")}
                            </button>
                          </div>
                        </div>
                        </>}
                        <label className="cy-field">
                          <span className="cy-field-label">{t("cli.displayName")}</span>
                          <input
                            ref={nameInputRef}
                            className="cy-input"
                            value={form.name}
                            onChange={(e) => setForm((f) => f && { ...f, name: e.target.value, namedByUser: true })}
                          />
                        </label>
                        {!directForm && !loading && !peers.length && (
                          <p className="cy-alert cy-alert-warn">{t(desktopPeers(selectedApp).length ? "cli.allBoundHelp" : "cli.waitForPeer")}</p>
                        )}
                        <p className="cy-cli-item-desc">{t(directForm ? "cli.directConsent" : "cli.desktopConsent")}</p>
                        <p className="cy-cli-item-desc">{t("cli.desktopLimits")} {t("cli.stopHelp")}</p>
                        {form.id && <p className="cy-alert cy-alert-warn">{t("cli.rebindHelp")}</p>}
                        {(error || bindingError) && <p className="cy-alert cy-alert-error" role="alert">{error || bindingError}</p>}
                      </>
                    ) : <>
                    {form.installHint ? (
                      <div className="cy-cli-modal-hint">
                        <div className="cy-cli-modal-hint-copy">
                          <span className="cy-cli-modal-hint-label">{t("cli.installHelp")}</span>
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
                          <span>{copiedHint ? t("cli.copied") : t("cli.copy")}</span>
                        </button>
                      </div>
                    ) : null}

                    <div className="cy-field">
                      <label htmlFor="cy-cli-command-input" className="cy-field-label">
                        {t("cli.path")}
                      </label>
                      <div className="cy-cli-cmd-input-row">
                        <input
                          id="cy-cli-command-input"
                          ref={commandInputRef}
                          autoFocus={form.mode === "manual-path"}
                          className="cy-input cy-mono"
                          value={form.command}
                          placeholder={t("cli.pathHint")}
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
                          <span>{pickingFile ? t("cli.browsing") : t("cli.browse")}</span>
                        </button>
                      </div>
                    </div>

                    <div className="cy-cli-form-grid">
                      <label className="cy-field">
                        <span className="cy-field-label">{t("cli.displayName")}</span>
                        <input
                          ref={nameInputRef}
                          className="cy-input"
                          value={form.name}
                          placeholder={t("cli.nameHint")}
                          onChange={(e) =>
                            setForm((f) => (f ? { ...f, name: e.target.value } : f))
                          }
                        />
                      </label>

                      <div className="cy-field">
                        <span className="cy-field-label">{t("cli.kind")}</span>
                        <CustomSelect
                          ariaLabel={t("cli.type")}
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
                        <span className="cy-field-label">{t("cli.protocol")}</span>
                        <CustomSelect
                          ariaLabel={t("cli.protocol")}
                          value={form.protocol}
                          options={[
                            { value: "auto", label: t("cli.protocolAuto") },
                            { value: "cli", label: t("cli.protocolCli") },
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
                        <span className="cy-field-label">{t("cli.defaultModel")}</span>
                        <input
                          className="cy-input cy-mono"
                          value={form.model}
                          placeholder={t("cli.modelHint")}
                          onChange={(e) =>
                            setForm((f) => (f ? { ...f, model: e.target.value } : f))
                          }
                        />
                      </label>
                    </div>

                    <label className="cy-field">
                      <span className="cy-field-label">{t("cli.extraArgs")}</span>
                      <input
                        className="cy-input cy-mono"
                        value={form.argsText}
                        placeholder={t("cli.argsHint")}
                        onChange={(e) =>
                          setForm((f) => (f ? { ...f, argsText: e.target.value } : f))
                        }
                      />
                    </label>

                    <div className="cy-field">
                      <div className="cy-cli-env-heading">
                        <label className="cy-field-label" htmlFor="cy-worker-env">{t("cli.env")}</label>
                        {hasSavedEnv && (
                          <button type="button" className="cy-cli-link-btn" aria-expanded={showEnvironment}
                            onClick={() => setShowEnvironment((open) => !open)}>
                            {t(showEnvironment ? "cli.hideEnv" : "cli.showEnv")}
                          </button>
                        )}
                      </div>
                      {!hasSavedEnv || showEnvironment ? (
                        <textarea
                          id="cy-worker-env" ref={envField} className="cy-textarea cy-mono" rows={3}
                          spellCheck={false} autoComplete="off" value={form.envText}
                          aria-invalid={Boolean(envError)} aria-describedby={envError ? "cy-worker-env-error" : undefined}
                          placeholder={"SUBWAKE_CLI_IDLE_TIMEOUT_SECS=900\nSUBWAKE_CLI_MAX_TIMEOUT_SECS=3600"}
                          onChange={(e) => setForm((f) => f && { ...f, envText: e.target.value })}
                        />
                      ) : <span className="cy-card-subtitle">{t(environmentUnchanged ? "cli.envHidden" : "cli.envEdited")}</span>}
                      {envError && <p className="cy-alert cy-alert-error" id="cy-worker-env-error" role="alert">{envError}</p>}
                    </div>
                    </>}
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
                      <span className="cy-cli-form-toggle-label">{t("cli.enableWorker")}</span>
                    </div>
                    <div className="cy-cli-form-actions">
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={savingForm || pickingFile}
                        onClick={closeForm}
                      >
                        {t("cli.dismiss")}
                      </button>
                      <button
                        type="submit"
                        className="cy-btn cy-btn-mint cy-btn-sm"
                        disabled={savingForm || pickingFile || staleForm || (desktopForm && (loading || !peerSelected || !!error || !form.name.trim()))}
                      >
                        <IconSave size={13} />
                        <span>{savingForm ? t("cli.saving") : desktopForm ? t(form.id ? "cli.rebindPeer" : "cli.bindPeer") : t("cli.save")}</span>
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
            {t("cli.connected", { n: filteredWorkers.length })}
          </strong>
          <span className="cy-cli-section-meta">
            {probingAll
              ? t("cli.checkingLocal")
              : t("cli.readyEnabled", {
                  ready: checkTargets.filter(worker => readyIds.has(worker.id)).length,
                  enabled: checkTargets.length,
                })}
          </span>
        </div>
        {filteredWorkers.length === 0 ? (
          <div className="cy-page-empty-box cy-cli-empty">
            <p>
              {t(q ? "cli.noMatchingConnections" : "cli.empty")}
            </p>
          </div>
        ) : (
          <div className="cy-cli-grid">
            {filteredWorkers.map((w) => {
              const desktop = isDesktopWorker(w);
              const app = isHarnessApp(w);
              const missingPeer = desktop && !peerLabels.has(w.command);
              const targetLabel = desktop ? peerLabels.get(w.command) || t("cli.peerMissing") : w.command;
              const probe = missingPeer ? undefined : probeResults[w.id];
              const workerActiveTurns = activeTurnsByWorker.get(w.id) || [];
              const liveTurn = workerActiveTurns[0] || null;
              const lastSess = latestSessionByWorker.get(w.id);
              const isProbingThis = checking.has(w.id);

              const statusBadge = liveTurn
                ? { label: t("cli.activeCount", { n: workerActiveTurns.length }), tone: "mint", pulse: true }
                : !w.enabled
                  ? { label: t("cli.disabled"), tone: "warn", pulse: false }
                  : missingPeer
                    ? { label: t("cli.offline"), tone: "warn", pulse: false }
                  : isProbingThis
                    ? { label: t("cli.checking"), tone: "accent", pulse: false }
                    : probe?.ok === true
                      ? { label: t("cli.ready"), tone: "done", pulse: false }
                      : probe?.ok === false
                        ? { label: t("cli.error"), tone: "error", pulse: false }
                        : { label: t("cli.notChecked"), tone: "accent", pulse: false };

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
                        {desktop ? <IconMonitor size={13} /> : <IconTerminal size={13} />}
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

                  <div className={cn("cy-cli-cmd-pill", !desktop && "cy-mono")} title={targetLabel}>
                    {app ? t("cli.appLaunch") : isHarnessWorker(w) ? t("cli.directBound", { id: w.command.split(":")[2].slice(-6) })
                      : desktop && !missingPeer ? t("cli.peerLabel", { name: targetLabel }) : targetLabel}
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
                    {w.read_only_supported ? <span className="cy-tag">{t("cli.supportsReadOnly")}</span> : null}
                  </div>

                  {liveTurn ? (
                    <div className="cy-cli-probe-banner is-running">
                      <span className="cy-cli-live-dot" aria-hidden="true" />
                      <span className="cy-cli-probe-running-copy">
                        {liveTurn.activity} · {t("cli.runningTime")}{" "}
                        {formatCliElapsed(t, Math.floor((nowMs - liveTurn.started_at) / 1000))}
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
                        ? `✓ ${probe.version || t("cli.ready")} (${probe.effective_protocol.toUpperCase()})`
                        : `✕ ${probe.error || t("cli.unavailable")}`}
                    </div>
                  ) : null}

                  {!liveTurn && lastSess ? (
                    <div className="cy-cli-last-sess-row">
                      <span className="cy-cli-last-sess-label">
                        {t("cli.lastChat")} · {lastSess.chat_title || lastSess.task_id.slice(0, 12)} ·{" "}
                        {describeSessionState(t, lastSess).label}
                      </span>
                      {lastSess.chat_id && onOpenChat ? (
                        <button
                          type="button"
                          className="cy-cli-link-btn"
                          onClick={() => onOpenChat(lastSess.chat_id!)}
                        >
                          {t("cli.open")}
                        </button>
                      ) : null}
                      {desktop && !app && !lastSess.active ? (
                        <button
                          type="button"
                          className="cy-cli-link-btn"
                          disabled={resettingSessionId === lastSess.task_id}
                          title={t("cli.releaseHelp")}
                          onClick={() => void handleResetSession(lastSess)}
                        >
                          {t("cli.releasePeer")}
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="cy-cli-item-footer cy-cli-item-footer-split">
                    {desktop && (
                      <button type="button" className="cy-btn cy-btn-sm" disabled={!w.enabled}
                        title={t(app ? "cli.appLibrary" : "cli.previewHelp")}
                        onClick={() => setPreview({ id: w.id })}>
                        <IconChat size={12} />
                        {t(app ? "cli.appLibrary" : "cli.previewMessages")}
                      </button>
                    )}
                    {w.enabled && onStartCliChat && (!desktop || launchWorkers.includes(w)) ? (
                      <div className="cy-cli-footer-group">
                        <button
                          type="button"
                          className="cy-btn cy-btn-mint cy-btn-sm"
                          disabled={launching}
                          onClick={() => {
                            if (app || (!desktop && projects.length > 1)) openLaunchModal(w);
                            else void handleQuickChat(w);
                          }}
                        >
                          <IconChat size={11} />
                          <span>{t("cli.chat")}</span>
                        </button>
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm"
                          disabled={launching}
                          onClick={() => openLaunchModal(w)}
                        >
                          <IconPlay size={11} />
                          <span>{t("cli.newTask")}</span>
                        </button>
                      </div>
                    ) : null}
                    <div className="cy-cli-footer-group cy-cli-footer-manage">
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={isProbingThis || probingAll}
                        onClick={() => void checkWorker(w, true)}
                      >
                        {isProbingThis ? (
                          <IconRefresh size={11} className="cy-spin" />
                        ) : (
                          <IconCheck size={11} />
                        )}
                        <span>{t("cli.check")}</span>
                      </button>
                      {!app && <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={desktop && Boolean(liveTurn)}
                        onClick={() => openEditForm(w)}
                      >
                        <IconEdit size={11} />
                        <span>{t(desktop ? "cli.rebind" : "cli.configure")}</span>
                      </button>}
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        onClick={() => void handleToggleEnabled(w)}
                      >
                        <span>{w.enabled ? t("cli.disable") : t("cli.enable")}</span>
                      </button>
                      <button
                        type="button"
                        className="cy-btn cy-btn-icon cy-cli-delete-btn"
                        disabled={deletingId === w.id || Boolean(liveTurn)}
                        title={t(desktop && !app ? "cli.unbind" : "cli.remove")}
                        aria-label={t(desktop && !app ? "cli.unbind" : "cli.remove")}
                        onClick={() => setDeletingId(w.id)}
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
      {matchingSessions.length > 0 ? (
        <section className="cy-page-card cy-cli-section">
          <div className="cy-cli-section-head">
            <strong className="cy-cli-section-title">
              {t("cli.recent", { n: matchingSessions.length })}
            </strong>
            {matchingSessions.length > 6 ? (
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                onClick={() => setShowAllSessions((v) => !v)}
              >
                {showAllSessions ? t("cli.collapse") : t("cli.expand", { n: matchingSessions.length })}
              </button>
            ) : null}
          </div>
          <div className="cy-cli-sessions-list">
            {visibleSessions.map((sess) => {
              const badge = describeSessionState(t, sess);
              const related = workers.find((w) => w.id === sess.worker_id);
              const desktop = isDesktopWorker(related) && !isHarnessApp(related);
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
                        {formatTimeAgo(t, sess.updated_at)}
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
                        <span>{t("cli.openConversation")}</span>
                      </button>
                    ) : null}
                    {!sess.active ? (
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={resettingSessionId === sess.task_id}
                        title={t(desktop ? "cli.releaseHelp" : "cli.resetHint")}
                        onClick={() => void handleResetSession(sess)}
                      >
                        <IconRefresh
                          size={11}
                          className={cn(resettingSessionId === sess.task_id && "cy-spin")}
                        />
                        <span>{t(desktop ? "cli.releasePeer" : "cli.reset")}</span>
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
            {t("cli.catalog", { n: filteredDetected.length })}
          </strong>
          <span className="cy-cli-section-meta">
            {t("cli.localCount", { n: filteredDetected.filter((d) => d.available).length })}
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
                    {item.available ? t("cli.installed") : t("cli.notInstalled")}
                  </span>
                </div>

                {item.description ? (
                  <p className="cy-cli-item-desc">{item.description}</p>
                ) : null}

                <div className="cy-cli-tags-row">
                  <span className="cy-tag cy-mono">cli=&quot;{item.kind}&quot;</span>
                  {item.supports_stream_json ? <span className="cy-tag">Stream-JSON</span> : null}
                  {item.supports_acp ? <span className="cy-tag">ACP</span> : null}
                  {item.supports_resume ? <span className="cy-tag">{t("cli.resume")}</span> : null}
                  {item.supports_read_only ? <span className="cy-tag">{t("cli.readOnly")}</span> : null}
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
                      <span>{t("cli.linked")}</span>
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
                      <span>{t("cli.connect")}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      onClick={() => openManualPathForm(item)}
                    >
                      <IconFolderOpen size={11} />
                      <span>{t("cli.setPath")}</span>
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
