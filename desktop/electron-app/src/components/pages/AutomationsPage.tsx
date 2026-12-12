import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { basename, cn, normalizePath } from "../../lib/format";
import { desktopBridge, hasDesktopBridge } from "../../lib/ipc";
import type {
  AutomationItem,
  AutomationRunRecord,
  AutomationSchedule,
  LocalProject,
  StatusTone,
} from "../../types/protocol";
import {
  IconAlert,
  IconCalendar,
  IconClock,
  IconExternalLink,
  IconFolder,
  IconFolderOpen,
  IconHistory,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSave,
  IconShield,
  IconTerminal,
  IconTrash,
  IconX,
} from "../Icons";
import { CustomSelect } from "../CustomSelect";
import "../../styles/codex-page.css";

export interface AutomationsPageProps {
  projects: LocalProject[];
  defaultWorkspace: string;
  onOpenChat?: (chatId: string) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

type WeekdayCode = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";
type ScheduleType = AutomationSchedule["type"];

interface AutomationDraft {
  name: string;
  cwd: string;
  prompt: string;
  enabled: boolean;
  scheduleType: ScheduleType;
  intervalMinutes: number;
  hourlyHours: number;
  time: string;
  weeklyDays: WeekdayCode[];
  sandbox: AutomationItem["sandbox"];
  approvalPolicy: AutomationItem["approvalPolicy"];
}

const WEEKDAY_CODES: WeekdayCode[] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

// 2024-01-01 is a Monday in UTC; offset index 0..6 maps MO..SU reliably across locales.
const WEEKDAY_REF_DATES: Record<WeekdayCode, Date> = {
  MO: new Date(Date.UTC(2024, 0, 1)),
  TU: new Date(Date.UTC(2024, 0, 2)),
  WE: new Date(Date.UTC(2024, 0, 3)),
  TH: new Date(Date.UTC(2024, 0, 4)),
  FR: new Date(Date.UTC(2024, 0, 5)),
  SA: new Date(Date.UTC(2024, 0, 6)),
  SU: new Date(Date.UTC(2024, 0, 7)),
};

const SCHEDULE_TYPES: Array<{ type: ScheduleType; labelKey: string }> = [
  { type: "interval", labelKey: "automations.schedInterval" },
  { type: "hourly", labelKey: "automations.schedHourly" },
  { type: "daily", labelKey: "automations.schedDaily" },
  { type: "weekdays", labelKey: "automations.schedWeekdays" },
  { type: "weekly", labelKey: "automations.schedWeekly" },
];

const SANDBOX_OPTIONS: Array<{
  value: AutomationItem["sandbox"];
  labelKey: string;
}> = [
  { value: "read-only", labelKey: "chat.permReadOnly" },
  { value: "workspace-write", labelKey: "chat.permWorkspaceWrite" },
  { value: "danger-full-access", labelKey: "chat.permFullAccess" },
];

const APPROVAL_OPTIONS: Array<{
  value: AutomationItem["approvalPolicy"];
  labelKey: string;
}> = [
  { value: "on-request", labelKey: "chat.approvalOnRequest" },
  { value: "untrusted", labelKey: "chat.approvalUntrusted" },
  { value: "never", labelKey: "chat.approvalNever" },
];

function toEpochMs(ts: number | null | undefined): number | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  return ts < 1e11 ? ts * 1000 : ts;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err || "");
}

function automationStatusTone(
  status: AutomationItem["lastStatus"] | AutomationRunRecord["status"]
): StatusTone {
  switch (status) {
    case "running":
      return "active";
    case "completed":
      return "done";
    case "failed":
      return "error";
    default:
      return "idle";
  }
}

function statusLabelKey(
  status: AutomationItem["lastStatus"] | AutomationRunRecord["status"]
): string {
  switch (status) {
    case "running":
      return "status.running";
    case "completed":
      return "status.completed";
    case "failed":
      return "status.failed";
    default:
      return "status.idle";
  }
}

function formatWeekday(code: WeekdayCode, locale: string, style: "short" | "long"): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      weekday: style,
      timeZone: "UTC",
    }).format(WEEKDAY_REF_DATES[code]);
  } catch {
    return code;
  }
}

function formatUnitValue(value: number, unit: "minute" | "hour", locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit,
      unitDisplay: "short",
    }).format(value);
  } catch {
    return `${value}`;
  }
}

function formatScheduleSummary(
  schedule: AutomationSchedule,
  locale: string,
  t: (key: string) => string
): string {
  switch (schedule.type) {
    case "interval":
      return `${t("automations.schedInterval")} · ${formatUnitValue(
        Math.max(1, schedule.minutes),
        "minute",
        locale
      )}`;
    case "hourly":
      return `${t("automations.schedHourly")} · ${formatUnitValue(
        Math.max(1, schedule.intervalHours),
        "hour",
        locale
      )}`;
    case "daily":
      return `${t("automations.schedDaily")} · ${schedule.time || "09:00"}`;
    case "weekdays":
      return `${t("automations.schedWeekdays")} · ${schedule.time || "09:00"}`;
    case "weekly": {
      const daysText =
        schedule.days && schedule.days.length > 0
          ? schedule.days.map((d) => formatWeekday(d, locale, "short")).join(" / ")
          : t("automations.schedWeekly");
      return `${daysText} · ${schedule.time || "09:00"}`;
    }
  }
}

function formatScheduleTimestamp(ts: number | null | undefined, locale: string): string {
  const ms = toEpochMs(ts);
  if (!ms) return "";
  try {
    const date = new Date(ms);
    const now = new Date();
    const sameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (sameDay) {
      return date.toLocaleTimeString(locale, {
        hour: "2-digit",
        minute: "2-digit",
      });
    }
    const sameYear = date.getFullYear() === now.getFullYear();
    return date.toLocaleString(locale, {
      ...(sameYear ? {} : { year: "numeric" }),
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatRunStartedAt(ts: number | null | undefined, locale: string): string {
  const ms = toEpochMs(ts);
  if (!ms) return "";
  try {
    const date = new Date(ms);
    const now = new Date();
    const sameYear = date.getFullYear() === now.getFullYear();
    return date.toLocaleString(locale, {
      ...(sameYear ? {} : { year: "numeric" }),
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatRunDuration(
  startedAt: number | null | undefined,
  finishedAt: number | null | undefined
): string {
  const startMs = toEpochMs(startedAt);
  const endMs = toEpochMs(finishedAt);
  if (!startMs || !endMs) return "";
  const durationMs = Math.max(0, endMs - startMs);
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const secs = durationMs / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  if (mins < 60) return `${mins}m ${rem}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

function sanitizeTimeValue(raw: string | undefined): string {
  if (!raw || !/^\d{2}:\d{2}$/.test(raw)) return "09:00";
  return raw;
}

function createEmptyDraft(defaultCwd: string): AutomationDraft {
  return {
    name: "",
    cwd: defaultCwd,
    prompt: "",
    enabled: true,
    scheduleType: "daily",
    intervalMinutes: 30,
    hourlyHours: 2,
    time: "09:00",
    weeklyDays: ["MO", "WE", "FR"],
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
  };
}

function draftFromItem(item: AutomationItem): AutomationDraft {
  const sched = item.schedule;
  return {
    name: item.name || "",
    cwd: item.cwd || "",
    prompt: item.prompt || "",
    enabled: Boolean(item.enabled),
    scheduleType: sched.type,
    intervalMinutes: sched.type === "interval" ? Math.max(1, sched.minutes || 30) : 30,
    hourlyHours: sched.type === "hourly" ? Math.max(1, sched.intervalHours || 2) : 2,
    time:
      sched.type === "daily" || sched.type === "weekdays" || sched.type === "weekly"
        ? sanitizeTimeValue(sched.time)
        : "09:00",
    weeklyDays:
      sched.type === "weekly" && Array.isArray(sched.days) && sched.days.length > 0
        ? [...sched.days]
        : ["MO", "WE", "FR"],
    sandbox: item.sandbox || "workspace-write",
    approvalPolicy: item.approvalPolicy || "on-request",
  };
}

function buildScheduleFromDraft(draft: AutomationDraft): AutomationSchedule {
  switch (draft.scheduleType) {
    case "interval":
      return {
        type: "interval",
        minutes: Math.max(1, Math.min(1440, Math.round(draft.intervalMinutes || 1))),
      };
    case "hourly":
      return {
        type: "hourly",
        intervalHours: Math.max(1, Math.min(168, Math.round(draft.hourlyHours || 1))),
      };
    case "daily":
      return {
        type: "daily",
        time: sanitizeTimeValue(draft.time),
      };
    case "weekdays":
      return {
        type: "weekdays",
        time: sanitizeTimeValue(draft.time),
      };
    case "weekly": {
      const orderedDays = WEEKDAY_CODES.filter((d) => draft.weeklyDays.includes(d));
      return {
        type: "weekly",
        days: orderedDays.length > 0 ? orderedDays : ["MO"],
        time: sanitizeTimeValue(draft.time),
      };
    }
  }
}

function draftsEqual(a: AutomationDraft, b: AutomationDraft): boolean {
  if (
    a.name !== b.name ||
    a.cwd !== b.cwd ||
    a.prompt !== b.prompt ||
    a.enabled !== b.enabled ||
    a.scheduleType !== b.scheduleType ||
    a.sandbox !== b.sandbox ||
    a.approvalPolicy !== b.approvalPolicy
  ) {
    return false;
  }
  switch (a.scheduleType) {
    case "interval":
      return a.intervalMinutes === b.intervalMinutes;
    case "hourly":
      return a.hourlyHours === b.hourlyHours;
    case "daily":
    case "weekdays":
      return a.time === b.time;
    case "weekly":
      return (
        a.time === b.time &&
        a.weeklyDays.length === b.weeklyDays.length &&
        a.weeklyDays.every((d) => b.weeklyDays.includes(d))
      );
  }
}

export function AutomationsPage({
  projects,
  defaultWorkspace,
  onOpenChat,
  onNotify,
}: AutomationsPageProps) {
  const { locale, t } = useI18n();
  const initialCwd = projects[0]?.cwd || defaultWorkspace || "";

  const [items, setItems] = useState<AutomationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);

  const [draft, setDraft] = useState<AutomationDraft>(() => createEmptyDraft(initialCwd));
  const [baselineDraft, setBaselineDraft] = useState<AutomationDraft>(() =>
    createEmptyDraft(initialCwd)
  );

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [togglingIds, setTogglingIds] = useState<Record<string, boolean>>({});
  const [triggeringIds, setTriggeringIds] = useState<Record<string, boolean>>({});
  const [actionError, setActionError] = useState("");

  const deleteTimerRef = useRef<number | null>(null);
  const loadedOnceRef = useRef(false);
  const selectedIdRef = useRef<string | null>(null);
  const creatingNewRef = useRef(false);
  const formDirtyRef = useRef(false);

  const selectedItem = useMemo(
    () => (creatingNew ? null : items.find((it) => it.id === selectedId) ?? null),
    [creatingNew, items, selectedId]
  );

  const formDirty = useMemo(() => !draftsEqual(draft, baselineDraft), [baselineDraft, draft]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    creatingNewRef.current = creatingNew;
  }, [creatingNew]);

  useEffect(() => {
    formDirtyRef.current = formDirty;
  }, [formDirty]);

  useEffect(() => {
    return () => {
      if (deleteTimerRef.current !== null) {
        window.clearTimeout(deleteTimerRef.current);
      }
    };
  }, []);

  const syncFormToItem = useCallback((item: AutomationItem) => {
    const next = draftFromItem(item);
    setDraft(next);
    setBaselineDraft(next);
  }, []);

  const applyIncomingItems = useCallback(
    (incoming: AutomationItem[]) => {
      const safeList = Array.isArray(incoming) ? incoming : [];
      setItems(safeList);

      if (creatingNewRef.current) return;

      const curSelectedId = selectedIdRef.current;
      const curMatch = curSelectedId
        ? safeList.find((it) => it.id === curSelectedId) ?? null
        : null;

      if (curMatch) {
        if (!formDirtyRef.current) {
          syncFormToItem(curMatch);
        }
        return;
      }

      if (safeList.length > 0) {
        const first = safeList[0];
        setSelectedId(first.id);
        syncFormToItem(first);
      } else {
        setSelectedId(null);
      }
    },
    [syncFormToItem]
  );

  const fetchAutomations = useCallback(async () => {
    if (!hasDesktopBridge()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError("");
    try {
      const list = await desktopBridge.listAutomations();
      loadedOnceRef.current = true;
      applyIncomingItems(list);
    } catch (err) {
      setLoadError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, [applyIncomingItems]);

  useEffect(() => {
    void fetchAutomations();
    if (!hasDesktopBridge()) return;
    const unsubscribe = desktopBridge.onAutomationsUpdated((updated) => {
      applyIncomingItems(updated);
    });
    return unsubscribe;
  }, [applyIncomingItems, fetchAutomations]);

  // Ensure default workspace populates empty draft cwd when projects arrive
  useEffect(() => {
    if (creatingNew && !draft.cwd && initialCwd) {
      setDraft((prev) => ({ ...prev, cwd: initialCwd }));
      setBaselineDraft((prev) => ({ ...prev, cwd: initialCwd }));
    }
  }, [creatingNew, draft.cwd, initialCwd]);

  const workspaceOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: Array<{ cwd: string; label: string }> = [];
    for (const p of projects) {
      const key = normalizePath(p.cwd);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      opts.push({ cwd: p.cwd, label: p.label || basename(p.cwd) });
    }
    if (defaultWorkspace && !seen.has(normalizePath(defaultWorkspace))) {
      seen.add(normalizePath(defaultWorkspace));
      opts.push({ cwd: defaultWorkspace, label: basename(defaultWorkspace) });
    }
    if (draft.cwd && !seen.has(normalizePath(draft.cwd))) {
      seen.add(normalizePath(draft.cwd));
      opts.push({ cwd: draft.cwd, label: basename(draft.cwd) });
    }
    return opts;
  }, [defaultWorkspace, draft.cwd, projects]);

  const handleSelectItem = useCallback(
    (item: AutomationItem) => {
      setCreatingNew(false);
      setSelectedId(item.id);
      syncFormToItem(item);
      setConfirmDeleteId(null);
      setActionError("");
    },
    [syncFormToItem]
  );

  const handleStartNew = useCallback(() => {
    const fresh = createEmptyDraft(projects[0]?.cwd || defaultWorkspace || "");
    setCreatingNew(true);
    setSelectedId(null);
    setDraft(fresh);
    setBaselineDraft(fresh);
    setConfirmDeleteId(null);
    setActionError("");
  }, [defaultWorkspace, projects]);

  const handleCancelNew = useCallback(() => {
    setCreatingNew(false);
    setActionError("");
    if (items.length > 0) {
      const first = items[0];
      setSelectedId(first.id);
      syncFormToItem(first);
    }
  }, [items, syncFormToItem]);

  const handlePickFolder = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    try {
      const res = await desktopBridge.pickFolder();
      if (!res.canceled && res.path) {
        setDraft((prev) => ({ ...prev, cwd: res.path! }));
      }
    } catch (err) {
      setActionError(formatError(err));
    }
  }, []);

  const handleToggleEnabledImmediate = useCallback(
    async (item: AutomationItem) => {
      if (togglingIds[item.id]) return;
      const nextEnabled = !item.enabled;
      setTogglingIds((prev) => ({ ...prev, [item.id]: true }));
      setActionError("");
      try {
        const saved = await desktopBridge.saveAutomation({
          ...item,
          enabled: nextEnabled,
        });
        setItems((prev) => prev.map((it) => (it.id === saved.id ? saved : it)));
        if (!creatingNewRef.current && selectedIdRef.current === saved.id) {
          setDraft((prev) => ({ ...prev, enabled: saved.enabled }));
          setBaselineDraft((prev) => ({ ...prev, enabled: saved.enabled }));
        }
      } catch (err) {
        const msg = formatError(err);
        setActionError(msg);
        onNotify?.(msg, "error");
      } finally {
        setTogglingIds((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      }
    },
    [onNotify, togglingIds]
  );

  const handleRunNow = useCallback(
    async (item: AutomationItem) => {
      if (triggeringIds[item.id] || item.lastStatus === "running") return;
      setTriggeringIds((prev) => ({ ...prev, [item.id]: true }));
      setActionError("");
      try {
        const res = await desktopBridge.runAutomationNow(item.id);
        if (!res.ok) {
          const msg = res.error || t("status.failed");
          setActionError(msg);
          onNotify?.(msg, "error");
        } else {
          onNotify?.(t("automations.runTriggered", { name: item.name }), "success");
        }
      } catch (err) {
        const msg = formatError(err);
        setActionError(msg);
        onNotify?.(msg, "error");
      } finally {
        setTriggeringIds((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      }
    },
    [onNotify, t, triggeringIds]
  );

  const canSave = useMemo(() => {
    if (saving) return false;
    if (!draft.name.trim() || !draft.cwd.trim() || !draft.prompt.trim()) return false;
    if (draft.scheduleType === "weekly" && draft.weeklyDays.length === 0) return false;
    return true;
  }, [draft, saving]);

  const handleSaveSubmit = useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault();
      if (!canSave) return;
      const trimmedName = draft.name.trim();
      const trimmedCwd = draft.cwd.trim();
      const trimmedPrompt = draft.prompt.trim();
      if (!trimmedCwd) {
        setActionError(t("chat.noWorkspaceError"));
        return;
      }

      setSaving(true);
      setActionError("");
      try {
        const schedule = buildScheduleFromDraft(draft);
        const payload = {
          ...(selectedItem ? { id: selectedItem.id } : {}),
          name: trimmedName,
          cwd: trimmedCwd,
          prompt: trimmedPrompt,
          enabled: draft.enabled,
          schedule,
          sandbox: draft.sandbox,
          approvalPolicy: draft.approvalPolicy,
          ...(selectedItem?.model !== undefined ? { model: selectedItem.model } : {}),
          ...(selectedItem?.effort !== undefined ? { effort: selectedItem.effort } : {}),
        };
        const saved = await desktopBridge.saveAutomation(payload);
        setItems((prev) => {
          const exists = prev.some((it) => it.id === saved.id);
          return exists
            ? prev.map((it) => (it.id === saved.id ? saved : it))
            : [saved, ...prev];
        });
        setCreatingNew(false);
        setSelectedId(saved.id);
        syncFormToItem(saved);
        onNotify?.(t("automations.saved"), "success");
      } catch (err) {
        const msg = formatError(err);
        setActionError(msg);
        onNotify?.(msg, "error");
      } finally {
        setSaving(false);
      }
    },
    [canSave, draft, onNotify, selectedItem, syncFormToItem, t]
  );

  const handleDeleteClick = useCallback(async () => {
    if (!selectedItem || deleting) return;
    if (confirmDeleteId !== selectedItem.id) {
      setConfirmDeleteId(selectedItem.id);
      if (deleteTimerRef.current !== null) {
        window.clearTimeout(deleteTimerRef.current);
      }
      deleteTimerRef.current = window.setTimeout(() => {
        setConfirmDeleteId(null);
        deleteTimerRef.current = null;
      }, 3800);
      return;
    }

    if (deleteTimerRef.current !== null) {
      window.clearTimeout(deleteTimerRef.current);
      deleteTimerRef.current = null;
    }

    setDeleting(true);
    setActionError("");
    const deletingId = selectedItem.id;
    try {
      await desktopBridge.deleteAutomation(deletingId);
      setConfirmDeleteId(null);
      setItems((prev) => {
        const remaining = prev.filter((it) => it.id !== deletingId);
        if (remaining.length > 0) {
          setSelectedId(remaining[0].id);
          syncFormToItem(remaining[0]);
        } else {
          setSelectedId(null);
        }
        return remaining;
      });
    } catch (err) {
      const msg = formatError(err);
      setActionError(msg);
      onNotify?.(msg, "error");
    } finally {
      setDeleting(false);
    }
  }, [confirmDeleteId, deleting, onNotify, selectedItem, syncFormToItem]);

  const handleToggleWeekday = useCallback((day: WeekdayCode) => {
    setDraft((prev) => {
      const exists = prev.weeklyDays.includes(day);
      const nextDays = exists
        ? prev.weeklyDays.filter((d) => d !== day)
        : WEEKDAY_CODES.filter((code) => code === day || prev.weeklyDays.includes(code));
      return { ...prev, weeklyDays: nextDays };
    });
  }, []);

  const sortedRuns = useMemo<AutomationRunRecord[]>(() => {
    if (!selectedItem || !Array.isArray(selectedItem.runs)) return [];
    return [...selectedItem.runs].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }, [selectedItem]);

  const showEditor = creatingNew || Boolean(selectedItem);
  const isSelectedRunning = Boolean(
    selectedItem &&
      (selectedItem.lastStatus === "running" || triggeringIds[selectedItem.id])
  );

  return (
    <section className="cy-page cy-auto-page" aria-label={t("automations.title")}>
      {/* Header */}
      <header className="cy-page-header">
        <div className="cy-page-title-wrap">
          <span className="cy-page-icon" aria-hidden="true">
            <IconCalendar size={18} />
          </span>
          <div className="cy-page-heading">
            <h1 className="cy-page-title">{t("automations.title")}</h1>
            <p className="cy-page-subtitle">{t("automations.subtitle")}</p>
          </div>
        </div>

        <div className="cy-page-actions">
          <button
            type="button"
            className="cy-btn cy-btn-ghost"
            onClick={() => void fetchAutomations()}
            disabled={loading}
            aria-label={t("skills.refresh")}
            title={t("skills.refresh")}
          >
            <IconRefresh size={14} className={cn(loading && "cy-spin")} />
          </button>
          <button
            type="button"
            className="cy-btn cy-btn-mint"
            onClick={handleStartNew}
          >
            <IconPlus size={14} />
            <span>{t("automations.newAutomation")}</span>
          </button>
        </div>
      </header>

      {loadError ? (
        <div className="cy-errors-banner">
          <div className="cy-alert" role="alert">
            <div className="cy-alert-content">
              <IconAlert size={14} />
              <span>{loadError}</span>
            </div>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => void fetchAutomations()}
            >
              {t("app.retry")}
            </button>
          </div>
        </div>
      ) : null}

      {/* Split Pane */}
      <div className="cy-page-split cy-auto-split">
        {/* Left List */}
        <aside className="cy-page-list-col cy-auto-list-col" aria-label={t("automations.title")}>
          {loading && !loadedOnceRef.current && items.length === 0 ? (
            <div className="cy-skeleton-stack" aria-busy="true">
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
            </div>
          ) : items.length === 0 ? (
            <div className="cy-empty-card">
              <span className="cy-empty-icon" aria-hidden="true">
                <IconCalendar size={20} />
              </span>
              <h2 className="cy-empty-title">{t("automations.emptyTitle")}</h2>
              <p className="cy-empty-desc">{t("automations.emptyDesc")}</p>
              <button
                type="button"
                className="cy-btn cy-btn-mint"
                onClick={handleStartNew}
              >
                <IconPlus size={14} />
                <span>{t("automations.newAutomation")}</span>
              </button>
            </div>
          ) : (
            items.map((item) => {
              const isSelected = !creatingNew && selectedId === item.id;
              const isRunning = item.lastStatus === "running" || Boolean(triggeringIds[item.id]);
              const isToggling = Boolean(togglingIds[item.id]);
              const tone = automationStatusTone(isRunning ? "running" : item.lastStatus);
              const scheduleSummary = formatScheduleSummary(item.schedule, locale, t);
              const nextRunLabel = isRunning
                ? t(item.lastError ? "automations.verifying" : "automations.running")
                : !item.enabled
                  ? t("automations.disabled")
                  : formatScheduleTimestamp(item.nextRunAt, locale) || t("automations.neverRun");

              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  className={cn(
                    "cy-card-item cy-auto-card",
                    isSelected && "is-selected",
                    !item.enabled && "is-disabled"
                  )}
                  aria-pressed={isSelected}
                  onClick={() => handleSelectItem(item)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleSelectItem(item);
                    }
                  }}
                >
                  <div className="cy-card-item-top">
                    <div className="cy-auto-card-title-row">
                      <span
                        className="cy-status-dot"
                        data-tone={tone}
                        title={t(statusLabelKey(isRunning ? "running" : item.lastStatus))}
                        aria-hidden="true"
                      />
                      <span className="cy-auto-card-name" title={item.name}>
                        {item.name}
                      </span>
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={item.enabled}
                      aria-label={
                        item.enabled ? t("automations.enabled") : t("automations.disabled")
                      }
                      title={
                        item.enabled ? t("automations.enabled") : t("automations.disabled")
                      }
                      className="cy-toggle"
                      disabled={isToggling}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleToggleEnabledImmediate(item);
                      }}
                    />
                  </div>

                  <div className="cy-card-item-meta">
                    <span
                      className="cy-tag"
                      data-tone={item.enabled ? "mint" : "idle"}
                      title={scheduleSummary}
                    >
                      <IconClock size={11} />
                      <span className="cy-auto-tag-text">{scheduleSummary}</span>
                    </span>
                    <span className="cy-tag" title={item.cwd}>
                      <IconFolder size={11} />
                      <span className="cy-auto-tag-text">{basename(item.cwd)}</span>
                    </span>
                  </div>

                  <div className="cy-auto-card-footer">
                    <span className="cy-auto-next-run cy-tabular" title={nextRunLabel}>
                      <span className="cy-auto-next-label">{t("automations.nextRun")}:</span>
                      <span>{nextRunLabel}</span>
                    </span>

                    <button
                      type="button"
                      className="cy-btn cy-btn-sm cy-auto-run-btn"
                      disabled={isRunning}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleRunNow(item);
                      }}
                      title={isRunning ? t("automations.running") : t("automations.runNow")}
                    >
                      {isRunning ? (
                        <IconRefresh size={11} className="cy-spin" />
                      ) : (
                        <IconPlay size={11} />
                      )}
                      <span>
                        {isRunning ? t("automations.running") : t("automations.runNow")}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </aside>

        {/* Right Detail / Editor & Run History */}
        <main className="cy-page-detail-col cy-auto-detail-col">
          {!showEditor ? (
            <div className="cy-empty-card">
              <span className="cy-empty-icon" aria-hidden="true">
                <IconCalendar size={20} />
              </span>
              <h2 className="cy-empty-title">
                {items.length === 0 ? t("automations.emptyTitle") : t("automations.title")}
              </h2>
              <p className="cy-empty-desc">
                {items.length === 0 ? t("automations.emptyDesc") : t("automations.selectHint")}
              </p>
              <button
                type="button"
                className="cy-btn cy-btn-mint"
                onClick={handleStartNew}
              >
                <IconPlus size={14} />
                <span>{t("automations.newAutomation")}</span>
              </button>
            </div>
          ) : (
            <>
              {/* Editor Card */}
              <form
                className="cy-card cy-auto-editor-card"
                onSubmit={(e) => void handleSaveSubmit(e)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    if (canSave) void handleSaveSubmit();
                  }
                }}
              >
                <div className="cy-card-head">
                  <div className="cy-auto-editor-heading">
                    <div className="cy-card-title-row">
                      <h2 className="cy-card-title">
                        {creatingNew
                          ? t("automations.newAutomation")
                          : t("automations.editAutomation")}
                      </h2>
                      {selectedItem ? (
                        <span
                          className="cy-pill"
                          data-tone={automationStatusTone(
                            isSelectedRunning ? "running" : selectedItem.lastStatus
                          )}
                        >
                          <span
                            className="cy-status-dot"
                            data-tone={automationStatusTone(
                              isSelectedRunning ? "running" : selectedItem.lastStatus
                            )}
                          />
                          <span>
                            {isSelectedRunning && selectedItem.lastError ? t("automations.verifying") : t(
                              statusLabelKey(
                                isSelectedRunning ? "running" : selectedItem.lastStatus
                              )
                            )}
                          </span>
                        </span>
                      ) : null}
                      {formDirty && !creatingNew ? (
                        <span className="cy-dirty-dot" aria-hidden="true" />
                      ) : null}
                    </div>

                    {selectedItem ? (
                      <div className="cy-auto-meta-strip cy-tabular">
                        <span>
                          {t("automations.lastRun")}:{" "}
                          {formatScheduleTimestamp(selectedItem.lastRunAt, locale) ||
                            t("automations.neverRun")}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {t("automations.nextRun")}:{" "}
                          {selectedItem.enabled
                            ? formatScheduleTimestamp(selectedItem.nextRunAt, locale) ||
                              t("automations.neverRun")
                            : t("automations.disabled")}
                        </span>
                      </div>
                    ) : null}
                  </div>

                  <label className="cy-auto-enable-switch">
                    <span className="cy-auto-enable-label">
                      {draft.enabled ? t("automations.enabled") : t("automations.disabled")}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      className="cy-toggle"
                      aria-checked={draft.enabled}
                      aria-label={
                        draft.enabled ? t("automations.enabled") : t("automations.disabled")
                      }
                      onClick={() =>
                        setDraft((prev) => ({ ...prev, enabled: !prev.enabled }))
                      }
                    />
                  </label>
                </div>

                {actionError ? (
                  <div className="cy-alert" role="alert">
                    <div className="cy-alert-content">
                      <IconAlert size={14} />
                      <span>{actionError}</span>
                    </div>
                    <button
                      type="button"
                      className="cy-icon-btn"
                      onClick={() => setActionError("")}
                      aria-label={t("app.close")}
                    >
                      <IconX size={13} />
                    </button>
                  </div>
                ) : null}

                <div className="cy-auto-form">
                  {/* Name */}
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-auto-name">
                      {t("automations.nameLabel")}
                    </label>
                    <input
                      id="cy-auto-name"
                      type="text"
                      className="cy-input"
                      value={draft.name}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, name: e.target.value }))
                      }
                      placeholder={t("automations.namePlaceholder")}
                      maxLength={140}
                      required
                    />
                  </div>

                  {/* Target Workspace */}
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-auto-cwd">
                      {t("automations.workspaceLabel")}
                    </label>
                    <div className="cy-auto-cwd-row">
                      <CustomSelect
                        id="cy-auto-cwd"
                        className="cy-select"
                        ariaLabel={t("automations.workspaceLabel")}
                        value={draft.cwd}
                        options={
                          workspaceOptions.length === 0
                            ? [{ value: "", label: t("codex.selectProject") }]
                            : workspaceOptions.map((opt) => ({
                                value: opt.cwd,
                                label: `${opt.label} — ${opt.cwd}`,
                              }))
                        }
                        onChange={(val) =>
                          setDraft((prev) => ({ ...prev, cwd: val }))
                        }
                      />
                      <button
                        type="button"
                        className="cy-btn cy-auto-pick-btn"
                        onClick={() => void handlePickFolder()}
                        title={t("codex.selectProject")}
                        aria-label={t("codex.selectProject")}
                      >
                        <IconFolderOpen size={14} />
                      </button>
                    </div>
                    {draft.cwd ? (
                      <span className="cy-auto-cwd-caption cy-mono" title={draft.cwd}>
                        {draft.cwd}
                      </span>
                    ) : null}
                  </div>

                  {/* Prompt */}
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-auto-prompt">
                      {t("automations.promptLabel")}
                    </label>
                    <textarea
                      id="cy-auto-prompt"
                      className="cy-textarea cy-auto-prompt"
                      rows={4}
                      value={draft.prompt}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, prompt: e.target.value }))
                      }
                      placeholder={t("automations.promptPlaceholder")}
                      required
                    />
                  </div>

                  {/* Schedule Config */}
                  <div className="cy-auto-schedule-box">
                    <div className="cy-field">
                      <span className="cy-field-label">{t("automations.scheduleTypeLabel")}</span>
                      <div
                        className="cy-auto-sched-pills"
                        role="radiogroup"
                        aria-label={t("automations.scheduleTypeLabel")}
                      >
                        {SCHEDULE_TYPES.map((opt) => {
                          const active = draft.scheduleType === opt.type;
                          return (
                            <button
                              key={opt.type}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              className={cn("cy-auto-sched-pill", active && "is-active")}
                              onClick={() =>
                                setDraft((prev) => ({ ...prev, scheduleType: opt.type }))
                              }
                            >
                              {t(opt.labelKey)}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Contextual Schedule Controls */}
                    <div className="cy-auto-sched-controls">
                      {draft.scheduleType === "interval" ? (
                        <div className="cy-field cy-auto-sched-field">
                          <label className="cy-field-label" htmlFor="cy-auto-minutes">
                            {t("automations.everyMinutes")}
                          </label>
                          <input
                            id="cy-auto-minutes"
                            type="number"
                            min={1}
                            max={1440}
                            className="cy-input cy-auto-num-input cy-tabular"
                            value={draft.intervalMinutes}
                            onChange={(e) => {
                              const parsed = parseInt(e.target.value, 10);
                              setDraft((prev) => ({
                                ...prev,
                                intervalMinutes: Number.isFinite(parsed)
                                  ? Math.max(1, Math.min(1440, parsed))
                                  : 1,
                              }));
                            }}
                          />
                        </div>
                      ) : null}

                      {draft.scheduleType === "hourly" ? (
                        <div className="cy-field cy-auto-sched-field">
                          <label className="cy-field-label" htmlFor="cy-auto-hours">
                            {t("automations.everyHours")}
                          </label>
                          <input
                            id="cy-auto-hours"
                            type="number"
                            min={1}
                            max={168}
                            className="cy-input cy-auto-num-input cy-tabular"
                            value={draft.hourlyHours}
                            onChange={(e) => {
                              const parsed = parseInt(e.target.value, 10);
                              setDraft((prev) => ({
                                ...prev,
                                hourlyHours: Number.isFinite(parsed)
                                  ? Math.max(1, Math.min(168, parsed))
                                  : 1,
                              }));
                            }}
                          />
                        </div>
                      ) : null}

                      {draft.scheduleType === "daily" ||
                      draft.scheduleType === "weekdays" ||
                      draft.scheduleType === "weekly" ? (
                        <div className="cy-field cy-auto-sched-field">
                          <label className="cy-field-label" htmlFor="cy-auto-time">
                            {t("automations.atTime")}
                          </label>
                          <input
                            id="cy-auto-time"
                            type="time"
                            className="cy-input cy-auto-time-input cy-tabular"
                            value={draft.time}
                            onChange={(e) =>
                              setDraft((prev) => ({ ...prev, time: e.target.value || "09:00" }))
                            }
                          />
                        </div>
                      ) : null}

                      {draft.scheduleType === "weekly" ? (
                        <div className="cy-field cy-auto-weekdays-field">
                          <span className="cy-field-label">{t("automations.daysOfWeek")}</span>
                          <div
                            className="cy-auto-day-pills"
                            role="group"
                            aria-label={t("automations.daysOfWeek")}
                          >
                            {WEEKDAY_CODES.map((day) => {
                              const active = draft.weeklyDays.includes(day);
                              const shortLabel = formatWeekday(day, locale, "short");
                              const longLabel = formatWeekday(day, locale, "long");
                              return (
                                <button
                                  key={day}
                                  type="button"
                                  aria-pressed={active}
                                  aria-label={longLabel}
                                  title={longLabel}
                                  className={cn("cy-auto-day-pill", active && "is-active")}
                                  onClick={() => handleToggleWeekday(day)}
                                >
                                  {shortLabel}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {/* Sandbox & Approval Policy */}
                  <div className="cy-auto-policy-grid">
                    <div className="cy-field">
                      <label className="cy-field-label" htmlFor="cy-auto-sandbox">
                        <span className="cy-auto-inline-label">
                          <IconShield size={12} />
                          <span>{t("automations.sandboxLabel")}</span>
                        </span>
                      </label>
                      <CustomSelect
                        id="cy-auto-sandbox"
                        ariaLabel={t("automations.sandboxLabel")}
                        value={draft.sandbox}
                        options={SANDBOX_OPTIONS.map((opt) => ({
                          value: opt.value,
                          label: t(opt.labelKey),
                        }))}
                        onChange={(val) =>
                          setDraft((prev) => ({
                            ...prev,
                            sandbox: val as AutomationItem["sandbox"],
                          }))
                        }
                      />
                    </div>

                    <div className="cy-field">
                      <label className="cy-field-label" htmlFor="cy-auto-approval">
                        {t("automations.approvalLabel")}
                      </label>
                      <CustomSelect
                        id="cy-auto-approval"
                        ariaLabel={t("automations.approvalLabel")}
                        value={draft.approvalPolicy}
                        options={APPROVAL_OPTIONS.map((opt) => ({
                          value: opt.value,
                          label: t(opt.labelKey),
                        }))}
                        onChange={(val) =>
                          setDraft((prev) => ({
                            ...prev,
                            approvalPolicy: val as AutomationItem["approvalPolicy"],
                          }))
                        }
                      />
                    </div>
                  </div>
                </div>

                {/* Action Bar */}
                <div className="cy-auto-action-bar">
                  <div className="cy-auto-action-left">
                    <button
                      type="submit"
                      className="cy-btn cy-btn-mint"
                      disabled={!canSave}
                    >
                      {saving ? (
                        <IconRefresh size={14} className="cy-spin" />
                      ) : (
                        <IconSave size={14} />
                      )}
                      <span>{saving ? t("automations.saving") : t("automations.save")}</span>
                    </button>

                    {creatingNew && items.length > 0 ? (
                      <button
                        type="button"
                        className="cy-btn cy-btn-ghost"
                        onClick={handleCancelNew}
                      >
                        {t("app.cancel")}
                      </button>
                    ) : null}

                    {!creatingNew && selectedItem ? (
                      <button
                        type="button"
                        className="cy-btn"
                        disabled={isSelectedRunning}
                        onClick={() => void handleRunNow(selectedItem)}
                      >
                        {isSelectedRunning ? (
                          <IconRefresh size={13} className="cy-spin" />
                        ) : (
                          <IconPlay size={13} />
                        )}
                        <span>
                          {isSelectedRunning
                            ? t("automations.running")
                            : t("automations.runNow")}
                        </span>
                      </button>
                    ) : null}
                  </div>

                  {!creatingNew && selectedItem ? (
                    <button
                      type="button"
                      className={cn(
                        "cy-btn",
                        confirmDeleteId === selectedItem.id
                          ? "cy-btn-danger"
                          : "cy-btn-ghost cy-auto-delete-btn"
                      )}
                      disabled={deleting}
                      onClick={() => void handleDeleteClick()}
                    >
                      <IconTrash size={13} />
                      <span>
                        {confirmDeleteId === selectedItem.id
                          ? t("automations.confirmDelete")
                          : t("automations.delete")}
                      </span>
                    </button>
                  ) : null}
                </div>
              </form>

              {/* Recent Runs History */}
              {!creatingNew && selectedItem ? (
                <section
                  className="cy-card cy-auto-runs-card"
                  aria-label={t("automations.runHistoryTitle")}
                >
                  <div className="cy-card-head">
                    <div className="cy-card-title-row">
                      <IconHistory size={15} className="cy-auto-runs-icon" />
                      <h3 className="cy-card-title">{t("automations.runHistoryTitle")}</h3>
                      <span className="cy-tag cy-tabular">{sortedRuns.length}</span>
                    </div>
                  </div>

                  {selectedItem.lastError && sortedRuns.length === 0 ? (
                    <div className="cy-alert" role="alert">
                      <div className="cy-alert-content">
                        <IconAlert size={14} />
                        <span>{selectedItem.lastError}</span>
                      </div>
                    </div>
                  ) : null}

                  {sortedRuns.length === 0 ? (
                    <div className="cy-auto-runs-empty">{t("automations.noRuns")}</div>
                  ) : (
                    <div className="cy-auto-runs-list">
                      {sortedRuns.map((run) => {
                        const tone = automationStatusTone(run.status);
                        const startedLabel = formatRunStartedAt(run.startedAt, locale);
                        const durationLabel =
                          run.status === "running"
                            ? t("automations.running")
                            : formatRunDuration(run.startedAt, run.finishedAt);

                        return (
                          <article key={run.id} className="cy-auto-run-row">
                            <div className="cy-auto-run-top">
                              <div className="cy-auto-run-meta">
                                <span className="cy-pill" data-tone={tone}>
                                  <span className="cy-status-dot" data-tone={tone} />
                                  <span>{t(statusLabelKey(run.status))}</span>
                                </span>
                                {startedLabel ? (
                                  <span className="cy-auto-run-time cy-tabular">
                                    {startedLabel}
                                  </span>
                                ) : null}
                                {durationLabel ? (
                                  <span className="cy-tag cy-tabular">{durationLabel}</span>
                                ) : null}
                              </div>

                              {run.threadId && onOpenChat ? (
                                <button
                                  type="button"
                                  className="cy-btn cy-btn-sm cy-auto-open-thread-btn"
                                  onClick={() => onOpenChat(run.threadId!)}
                                >
                                  <IconTerminal size={12} />
                                  <span>{t("automations.openThread")}</span>
                                  <IconExternalLink size={11} />
                                </button>
                              ) : null}
                            </div>

                            {run.summary ? (
                              <p className="cy-auto-run-summary">{run.summary}</p>
                            ) : null}

                            {run.error ? (
                              <div className="cy-auto-run-error" role="alert">
                                <IconAlert size={13} />
                                <span className="cy-mono">{run.error}</span>
                              </div>
                            ) : null}
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              ) : null}
            </>
          )}
        </main>
      </div>
    </section>
  );
}
