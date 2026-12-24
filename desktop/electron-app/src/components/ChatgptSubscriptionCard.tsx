import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  V1ChatgptAccount,
  V1ChatgptAuthStatus,
  V1ChatgptQuota,
  V1ChatgptQuotaWindow,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import { cn } from "../lib/format";
import {
  IconAlert,
  IconCheck,
  IconDownload,
  IconFolder,
  IconLogOut,
  IconPlus,
  IconRefresh,
  IconShield,
  IconSparkles,
  IconTrash,
  IconX,
} from "./Icons";

export interface ChatgptSubscriptionCardProps {
  /** Optional externally managed status (kept fresh by App.tsx SSE) */
  initialStatus?: V1ChatgptAuthStatus | null;
  /** Called after login completes, Codex import succeeds, models sync, or sign-out */
  onUpdated?: () => Promise<void> | void;
  onNotify?: (message: string, tone?: "info" | "success" | "error") => void;
  compact?: boolean;
}

function errMsg(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err || "Unknown error");
}

function formatPlanLabel(plan?: string | null): string {
  if (!plan) return "ChatGPT";
  const norm = plan.trim().toLowerCase();
  if (norm === "pro") return "Pro";
  if (norm === "plus") return "Plus";
  if (norm === "team") return "Team";
  if (norm === "enterprise") return "Enterprise";
  if (norm === "free") return "Free";
  return plan.toUpperCase();
}

function formatWindowDuration(minutes: number | null | undefined, zh: boolean): string {
  if (!minutes || !Number.isFinite(minutes) || minutes <= 0) return "";
  if (minutes % (60 * 24) === 0) {
    const days = Math.round(minutes / (60 * 24));
    return zh ? `${days} 天` : `${days}d`;
  }
  if (minutes % 60 === 0) {
    const hours = Math.round(minutes / 60);
    return zh ? `${hours} 小时` : `${hours}h`;
  }
  return zh ? `${minutes} 分钟` : `${minutes}m`;
}

function formatResetTime(resetsAt: number | null | undefined, locale: string): string {
  if (!resetsAt || !Number.isFinite(resetsAt) || resetsAt <= 0) return "";
  const ms = resetsAt < 1_000_000_000_000 ? resetsAt * 1000 : resetsAt;
  try {
    return new Date(ms).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function meterTone(pct: number): "ok" | "warn" | "high" {
  if (pct >= 90) return "high";
  if (pct >= 70) return "warn";
  return "ok";
}

function summarizeAccountQuota(quota: V1ChatgptQuota | null | undefined, zh: boolean): string {
  if (!quota) return "";
  const parts: string[] = [];
  if (quota.primary) {
    const rem = Math.max(0, 100 - Math.round(quota.primary.used_percent));
    const dur = formatWindowDuration(quota.primary.window_minutes, zh) || (zh ? "短期" : "5h");
    parts.push(zh ? `${dur} 剩 ${rem}%` : `${dur} ${rem}%`);
  }
  if (quota.secondary) {
    const rem = Math.max(0, 100 - Math.round(quota.secondary.used_percent));
    const dur = formatWindowDuration(quota.secondary.window_minutes, zh) || (zh ? "长期" : "7d");
    parts.push(zh ? `${dur} 剩 ${rem}%` : `${dur} ${rem}%`);
  }
  return parts.join(" · ");
}

export function ChatgptSubscriptionCard({
  initialStatus = null,
  onUpdated,
  onNotify,
  compact = false,
}: ChatgptSubscriptionCardProps) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const bi = useCallback((z: string, e: string) => (zh ? z : e), [zh]);

  const [status, setStatus] = useState<V1ChatgptAuthStatus | null>(initialStatus);
  const [loading, setLoading] = useState(!initialStatus);
  const [unavailable, setUnavailable] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const onUpdatedRef = useRef(onUpdated);
  onUpdatedRef.current = onUpdated;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const statusRequest = useRef(0);

  useEffect(() => {
    if (initialStatus) {
      statusRequest.current++;
      setStatus(initialStatus);
      setUnavailable(false);
      setLoading(false);
    }
  }, [initialStatus]);

  // SSE, a manual action and the sign-in poll can all be in flight. Responses
  // from before a profile switch or disconnect cannot restore stale controls.
  const refreshStatus = useCallback(async () => {
    if (!hasDesktopBridge()) {
      setLoading(false);
      return;
    }
    const request = ++statusRequest.current;
    try {
      const next = await v1Api.getChatgptAuth();
      if (request !== statusRequest.current) return;
      setStatus(next);
      setUnavailable(false);
      return next;
    } catch {
      if (request === statusRequest.current) setUnavailable(true);
    } finally {
      if (request === statusRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    return () => { statusRequest.current++; };
  }, [refreshStatus]);

  // Listen to backend auth.chatgpt_changed SSE for instant local card updates.
  // Do NOT trigger parent onUpdated here (App.tsx already subscribes to auth.chatgpt_changed
  // and passive quota header updates during agent replies must not trigger full modal reloads).
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    return desktopBridge.onV1Event((evt) => {
      if (evt.kind === "auth.chatgpt_changed") {
        void refreshStatus();
      }
    });
  }, [refreshStatus]);

  const hasPendingLogin = Boolean(status?.pending_login || status?.status === "pending");

  // Poll gently while an OAuth browser login (initial or additional account) is pending
  useEffect(() => {
    if (!hasPendingLogin) return;
    let active = true;
    const prevActiveId = status?.active_account_id ?? status?.account?.id ?? null;
    const timer = window.setInterval(() => {
      if (!active) return;
      void refreshStatus()
        .then((next) => {
          if (!active || !next) return;
          const nextActiveId = next.active_account_id ?? next.account?.id ?? null;
          if (!next.pending_login && next.connected && nextActiveId !== prevActiveId) {
            void onUpdatedRef.current?.();
            onNotifyRef.current?.(
              bi(
                `已连接 ChatGPT 订阅${next.account?.email ? ` (${next.account.email})` : ""}`,
                `Connected ChatGPT subscription${next.account?.email ? ` (${next.account.email})` : ""}`
              ),
              "success"
            );
          }
        })
        .catch(() => {});
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [bi, hasPendingLogin, refreshStatus, status?.account?.id, status?.active_account_id]);

  const isConnected = !!(status?.connected && status.account);

  const handleStartLogin = useCallback(async () => {
    if (busyAction || !hasDesktopBridge()) return;
    setBusyAction("login");
    setError("");
    try {
      await v1Api.startChatgptLogin();
      await refreshStatus();
      onNotify?.(
        bi(
          "已打开浏览器，请完成 ChatGPT 官方登录授权",
          "Browser opened — complete your ChatGPT sign-in"
        ),
        "info"
      );
    } catch (err) {
      const msg = errMsg(err);
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusyAction(null);
    }
  }, [bi, busyAction, onNotify, refreshStatus]);

  const handleCancelLogin = useCallback(async () => {
    if (busyAction) return;
    setBusyAction("cancel");
    setError("");
    try {
      await v1Api.cancelChatgptLogin();
      await refreshStatus();
    } catch (err) {
      const msg = errMsg(err);
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, onNotify, refreshStatus]);

  const runCodexImport = useCallback(
    async (customPaths?: string[]) => {
      if (busyAction) return;
      setBusyAction("import");
      setError("");
      try {
        const targets: Array<string | undefined> =
          customPaths && customPaths.length > 0 ? customPaths : [undefined];
        let added = 0;
        let updated = 0;
        let lastModelsSynced = 0;
        let batchSynced = false;
        let importedActive = false;
        let lastTotalCount = 0;
        let lastLabel = "";
        const errors: string[] = [];

        for (let i = 0; i < targets.length; i += 1) {
          const targetPath = targets[i];
          const isLast = i === targets.length - 1;
          try {
            const res = await v1Api.importCodexAuth({
              ...(targetPath ? { path: targetPath } : {}),
              sync_models: isLast,
              ...(isConnected ? { keep_active: true } : {}),
            });
            if (res.updated_existing) updated += 1;
            else added += 1;
            lastModelsSynced = res.models_synced;
            const active = res.account.is_active !== false;
            importedActive ||= active;
            batchSynced = isLast && active;
            lastTotalCount = res.account_count ?? lastTotalCount;
            const planTag = res.account.plan_type
              ? ` (${formatPlanLabel(res.account.plan_type)})`
              : "";
            lastLabel = `${res.account.email || res.account.account_id}${planTag}`;
          } catch (err) {
            const name = targetPath ? targetPath.split(/[\\/]/).pop() || targetPath : "auth.json";
            const index = targets.length > 1 ? `#${i + 1} ` : "";
            errors.push(`${index}${name} · ${errMsg(err)}`);
          }
        }

        const succeeded = added + updated;
        // A bad final file must not leave the successful accounts without
        // models. Sync only once for the current account after a mixed batch.
        if (importedActive && !batchSynced) {
          try {
            lastModelsSynced = (await v1Api.syncChatgptModels()).synced_count;
            batchSynced = true;
          } catch (reason) {
            errors.push(bi("模型同步失败", "Model sync failed") + " · " + errMsg(reason));
          }
        }
        await refreshStatus();
        await onUpdated?.();

        if (succeeded > 0) {
          if (targets.length === 1) {
            const countHint =
              lastTotalCount > 1
                ? bi(`（当前共 ${lastTotalCount} 个账号）`, ` (${lastTotalCount} accounts total)`)
                : "";
            const result = batchSynced
              ? bi(`已同步 ${lastModelsSynced} 个模型`, `${lastModelsSynced} models synced`)
              : bi("当前账号未切换", "Active account unchanged");
            onNotify?.(
              updated > 0
                ? bi(
                    `已更新 ChatGPT 账号 · ${lastLabel}${countHint}，${result}`,
                    `Updated ChatGPT account · ${lastLabel}${countHint} · ${result}`
                  )
                : bi(
                    `已新增 ChatGPT 账号 · ${lastLabel}${countHint}，${result}`,
                    `Added ChatGPT account · ${lastLabel}${countHint} · ${result}`
                  ),
              "success"
            );
          } else {
            onNotify?.(
              bi(
                `已导入 ${succeeded} 个文件（新增 ${added}，更新 ${updated}，失败 ${targets.length - succeeded}）` +
                  (batchSynced ? `，已同步 ${lastModelsSynced} 个模型` : ""),
                `Imported ${succeeded} files (${added} added, ${updated} updated, ${targets.length - succeeded} failed)` +
                  (batchSynced ? `, synced ${lastModelsSynced} models` : "")
              ),
              errors.length > 0 ? "info" : "success"
            );
          }
        }
        if (errors.length > 0) {
          const joined = errors.join("\n");
          setError(joined);
          if (succeeded === 0) onNotify?.(joined, "error");
        }
      } catch (err) {
        const msg = errMsg(err);
        setError(msg);
        onNotify?.(msg, "error");
      } finally {
        setBusyAction(null);
      }
    },
    [bi, busyAction, isConnected, onNotify, onUpdated, refreshStatus]
  );

  const handlePickCustomCodexAuth = useCallback(async () => {
    if (busyAction || !hasDesktopBridge()) return;
    try {
      const filters = [{ name: "JSON", extensions: ["json"] }];
      const title = bi(
        "选择一个或多个 Codex auth.json 凭据文件",
        "Select one or more Codex auth.json files"
      );
      if (typeof window.subwake?.pickFiles === "function") {
        const picked = await desktopBridge.pickFiles({ title, filters });
        if (picked.canceled || !picked.files || picked.files.length === 0) return;
        const paths = picked.files.map((f) => f.path).filter(Boolean);
        if (paths.length === 0) return;
        await runCodexImport(paths);
        return;
      }
      const picked = await desktopBridge.pickSingleFile({ title, filters });
      if (picked.canceled || !picked.path) return;
      await runCodexImport([picked.path]);
    } catch (err) {
      const msg = errMsg(err);
      setError(msg);
      onNotify?.(msg, "error");
    }
  }, [bi, busyAction, onNotify, runCodexImport]);

  const handleActivateAccount = useCallback(
    async (acc: V1ChatgptAccount) => {
      if (busyAction) return;
      setBusyAction(`activate:${acc.id}`);
      setError("");
      setConfirmRemoveId(null);
      try {
        await v1Api.activateChatgptAccount(acc.id);
        await refreshStatus();
        await onUpdated?.();
        onNotify?.(
          bi(
            `已切换至 ChatGPT 账号：${acc.email || acc.account_id}`,
            `Switched active ChatGPT account to ${acc.email || acc.account_id}`
          ),
          "success"
        );
      } catch (err) {
        const msg = errMsg(err);
        setError(msg);
        onNotify?.(msg, "error");
      } finally {
        setBusyAction(null);
      }
    },
    [bi, busyAction, onNotify, onUpdated, refreshStatus]
  );

  const handleRefreshAccountQuota = useCallback(
    async (acc: V1ChatgptAccount) => {
      if (busyAction) return;
      setBusyAction(`quota:${acc.id}`);
      setError("");
      try {
        await v1Api.refreshChatgptAccountQuota(acc.id);
        await refreshStatus();
        await onUpdated?.();
        onNotify?.(
          bi(
            `已刷新 ${acc.email || acc.account_id} 的额度`,
            `Refreshed quota for ${acc.email || acc.account_id}`
          ),
          "success"
        );
      } catch (err) {
        const msg = errMsg(err);
        setError(msg);
        onNotify?.(msg, "error");
      } finally {
        setBusyAction(null);
      }
    },
    [bi, busyAction, onNotify, onUpdated, refreshStatus]
  );

  const handleRemoveAccount = useCallback(
    async (acc: V1ChatgptAccount) => {
      if (busyAction) return;
      setBusyAction(`remove:${acc.id}`);
      setError("");
      try {
        await v1Api.removeChatgptAccount(acc.id);
        setConfirmRemoveId(null);
        await refreshStatus();
        await onUpdated?.();
        onNotify?.(
          bi(
            `已移除 ChatGPT 账号：${acc.email || acc.account_id}`,
            `Removed ChatGPT account ${acc.email || acc.account_id}`
          ),
          "info"
        );
      } catch (err) {
        const msg = errMsg(err);
        setError(msg);
        onNotify?.(msg, "error");
      } finally {
        setBusyAction(null);
      }
    },
    [bi, busyAction, onNotify, onUpdated, refreshStatus]
  );

  const handleSyncModels = useCallback(async () => {
    if (busyAction) return;
    setBusyAction("sync");
    setError("");
    try {
      const res = await v1Api.syncChatgptModels();
      await refreshStatus();
      await onUpdated?.();
      onNotify?.(
        bi(
          `已同步 ${res.synced_count} 个 ChatGPT 订阅模型`,
          `Synced ${res.synced_count} ChatGPT subscription models`
        ),
        "success"
      );
    } catch (err) {
      const msg = errMsg(err);
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusyAction(null);
    }
  }, [bi, busyAction, onNotify, onUpdated, refreshStatus]);

  const handleRefreshQuota = useCallback(async () => {
    if (busyAction) return;
    setBusyAction("quota");
    setError("");
    try {
      await v1Api.refreshChatgptQuota();
      await refreshStatus();
      await onUpdated?.();
      onNotify?.(
        bi("已刷新 ChatGPT 订阅额度", "Refreshed ChatGPT subscription quota"),
        "success"
      );
    } catch (err) {
      const msg = errMsg(err);
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusyAction(null);
    }
  }, [bi, busyAction, onNotify, onUpdated, refreshStatus]);

  const handleDisconnect = useCallback(async () => {
    if (busyAction) return;
    if (!confirmDisconnect) {
      setConfirmDisconnect(true);
      return;
    }
    setBusyAction("disconnect");
    setError("");
    try {
      await v1Api.disconnectChatgpt();
      setConfirmDisconnect(false);
      setConfirmRemoveId(null);
      await refreshStatus();
      await onUpdated?.();
      onNotify?.(
        bi("已退出所有 ChatGPT 订阅登录", "Disconnected all ChatGPT subscriptions"),
        "info"
      );
    } catch (err) {
      const msg = errMsg(err);
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusyAction(null);
    }
  }, [bi, busyAction, confirmDisconnect, onNotify, onUpdated, refreshStatus]);

  const accounts = useMemo<V1ChatgptAccount[]>(() => {
    if (Array.isArray(status?.accounts) && status.accounts.length > 0) {
      return status.accounts;
    }
    if (status?.account) {
      return [{ ...status.account, is_active: true, quota: status.quota }];
    }
    return [];
  }, [status]);

  const isPending = !isConnected && hasPendingLogin;
  const quota = status?.quota ?? null;
  const busy = busyAction !== null || loading || unavailable;
  const accountIds = accounts.map(account => account.id).sort().join(",");
  useEffect(() => {
    setConfirmDisconnect(false);
    setConfirmRemoveId(null);
  }, [accountIds, status?.active_account_id]);
  useEffect(() => {
    if (!confirmDisconnect && !confirmRemoveId) return;
    const dismiss = () => {
      setConfirmDisconnect(false);
      setConfirmRemoveId(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    };
    window.addEventListener("keydown", escape, true);
    const timer = window.setTimeout(dismiss, 6000);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.clearTimeout(timer);
    };
  }, [confirmDisconnect, confirmRemoveId]);

  const renderQuotaBar = (label: string, win?: V1ChatgptQuotaWindow | null) => {
    if (!win) return null;
    if ((win.window_minutes ?? 0) <= 0 && !win.resets_at && win.used_percent === 0) {
      return null;
    }
    const pct = Math.max(0, Math.min(100, Math.round(win.used_percent)));
    const remaining = Math.max(0, 100 - pct);
    const dur = formatWindowDuration(win.window_minutes, zh);
    const resetText = formatResetTime(win.resets_at, locale);
    const tone = meterTone(pct);

    return (
      <div className="cy-cgpt-meter">
        <div className="cy-cgpt-meter-head">
          <span className="cy-cgpt-meter-label">
            <span>{label}</span>
            {dur && <span className="cy-cgpt-meter-dur cy-mono">{dur}</span>}
          </span>
          <span className="cy-cgpt-meter-pct cy-tabular" data-tone={tone}>
            {bi(`已用 ${pct}% · 剩余 ${remaining}%`, `${pct}% used · ${remaining}% left`)}
          </span>
        </div>
        <div
          className="cy-cgpt-meter-track"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={label}
        >
          <div
            className="cy-cgpt-meter-fill"
            data-tone={tone}
            style={{ width: `${pct}%` }}
          />
        </div>
        {resetText && (
          <div className="cy-cgpt-meter-foot cy-tabular">
            {bi(`重置时间：${resetText}`, `Resets: ${resetText}`)}
          </div>
        )}
      </div>
    );
  };

  return (
    <section
      className={cn(
        "cy-models-card cy-cgpt-card",
        isConnected && "is-connected",
        isPending && "is-pending",
        compact && "is-compact"
      )}
      aria-label={bi("ChatGPT 订阅", "ChatGPT Subscription")}
    >
      <div className="cy-cgpt-head">
        <div className="cy-cgpt-brand">
          <span className="cy-cgpt-icon">
            <IconSparkles size={16} />
          </span>
          <div className="cy-cgpt-title-block">
            <div className="cy-cgpt-title-row">
              <h3 className="cy-models-section-title" data-setting="subscription">
                {bi("ChatGPT 订阅", "ChatGPT Subscription")}
              </h3>
              <span
                className="cy-status-dot"
                data-tone={
                  isConnected ? "done" : isPending ? "active" : "idle"
                }
              />
              {isConnected && status?.account?.plan_type && (
                <span className="cy-pill" data-tone="done">
                  {formatPlanLabel(status.account.plan_type)}
                </span>
              )}
              {isConnected && accounts.length > 1 && (
                <span className="cy-pill cy-tabular" data-tone="active">
                  {bi(`${accounts.length} 个账号`, `${accounts.length} accounts`)}
                </span>
              )}
              {isConnected && (
                <span className="cy-pill cy-tabular">
                  {bi(
                    `${status?.model_count ?? 0} 个模型`,
                    `${status?.model_count ?? 0} models`
                  )}
                </span>
              )}
            </div>
            <p className="cy-models-section-desc">
              {unavailable
                ? bi("暂时无法确认订阅状态", "Subscription status unavailable")
                : loading
                ? bi("正在检查 ChatGPT 订阅状态…", "Checking ChatGPT subscription status…")
                : isConnected && status?.account
                  ? bi(
                      `当前使用：${status.account.email || status.account.account_id} · ${
                        status.account.source === "codex_import"
                          ? "来自 Codex 导入"
                          : "ChatGPT 账号登录"
                      }`,
                      `Active: ${status.account.email || status.account.account_id} · ${
                        status.account.source === "codex_import"
                          ? "Imported from Codex"
                          : "ChatGPT sign-in"
                      }`
                    )
                  : isPending
                    ? bi(
                        "正在等待浏览器完成授权…",
                        "Waiting for authorization in your browser…"
                      )
                    : bi(
                        "使用 ChatGPT Plus / Pro / Team 订阅，或导入一个或多个 Codex auth.json 凭据。",
                        "Sign in with your ChatGPT Plus / Pro / Team subscription, or import one or more Codex auth.json files."
                      )}
            </p>
          </div>
        </div>

        <div className="cy-cgpt-actions">
          {!isConnected ? (
            <>
              {isPending ? (
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={busy}
                  onClick={() => void handleCancelLogin()}
                >
                  <IconRefresh size={13} className="cy-spin" />
                  <span>{bi("取消登录", "Cancel Sign-In")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={busy}
                  onClick={() => void handleStartLogin()}
                >
                  {busyAction === "login" ? (
                    <IconRefresh size={13} className="cy-spin" />
                  ) : (
                    <IconSparkles size={13} />
                  )}
                  <span>{bi("登录 ChatGPT", "Sign in with ChatGPT")}</span>
                </button>
              )}

              {status?.codex_import_available ? (
                <button
                  type="button"
                  className="cy-btn cy-btn-mint cy-btn-sm"
                  disabled={busy}
                  title={status.codex_auth_path || undefined}
                  onClick={() => void runCodexImport()}
                >
                  {busyAction === "import" ? (
                    <IconRefresh size={13} className="cy-spin" />
                  ) : (
                    <IconDownload size={13} />
                  )}
                  <span>{bi("一键从 Codex 导入", "One-Click Import from Codex")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={busy}
                  onClick={() => void handlePickCustomCodexAuth()}
                >
                  {busyAction === "import" ? (
                    <IconRefresh size={13} className="cy-spin" />
                  ) : (
                    <IconFolder size={13} />
                  )}
                  <span>{bi("导入 auth.json", "Import auth.json")}</span>
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                className="cy-btn cy-btn-mint cy-btn-sm"
                disabled={busy}
                onClick={() => void handlePickCustomCodexAuth()}
              >
                {busyAction === "import" ? (
                  <IconRefresh size={12} className="cy-spin" />
                ) : (
                  <IconFolder size={12} />
                )}
                <span>{bi("导入其他 auth.json", "Import auth.json")}</span>
              </button>
              {hasPendingLogin ? (
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={busy}
                  onClick={() => void handleCancelLogin()}
                >
                  <IconRefresh size={12} className="cy-spin" />
                  <span>{bi("取消新登录", "Cancel Sign-In")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={busy}
                  onClick={() => void handleStartLogin()}
                >
                  <IconPlus size={12} />
                  <span>{bi("登录新账号", "Add Account")}</span>
                </button>
              )}
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={busy}
                onClick={() => void handleSyncModels()}
              >
                <IconRefresh
                  size={12}
                  className={busyAction === "sync" ? "cy-spin" : undefined}
                />
                <span>{bi("同步模型", "Sync Models")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={busy}
                title={bi("自动刷新额度，当前账号每 5 分钟，其他账号每 15 分钟。", "Quota refreshes every 5 minutes for the active account and every 15 minutes for others.")}
            onClick={() => void handleRefreshQuota()}
              >
                <IconRefresh
                  size={12}
                  className={busyAction === "quota" ? "cy-spin" : undefined}
                />
                <span>{bi("刷新额度", "Refresh Quota")}</span>
              </button>
              {status?.codex_import_available && (
                <button
                  type="button"
                  className="cy-btn cy-btn-ghost cy-btn-sm"
                  disabled={busy}
                  title={status.codex_auth_path || undefined}
                  onClick={() => void runCodexImport()}
                >
                  <IconDownload size={12} />
                  <span>{bi("导入本机 Codex", "Import Local Codex")}</span>
                </button>
              )}
              {confirmDisconnect ? (
                <>
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost cy-btn-sm"
                    disabled={busy}
                    onClick={() => setConfirmDisconnect(false)}
                  >
                    {bi("取消", "Cancel")}
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-danger cy-btn-sm"
                    disabled={busy}
                    onClick={event => { if (event.detail <= 1) void handleDisconnect(); }}
                  >
                    <IconLogOut size={12} />
                    <span>{bi(accounts.length > 1 ? "确认全部退出" : "确认退出", accounts.length > 1 ? "Confirm Sign Out All" : "Confirm Sign Out")}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="cy-btn cy-btn-ghost cy-btn-sm"
                  disabled={busy}
                    onClick={() => { setConfirmRemoveId(null); setConfirmDisconnect(true); }}
                >
                  <IconLogOut size={12} />
                  <span>{bi(accounts.length > 1 ? "全部退出" : "退出", accounts.length > 1 ? "Sign Out All" : "Sign Out")}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Pending OAuth banner when adding an additional account */}
      {isConnected && hasPendingLogin && (
        <div className="cy-cgpt-codex-hint">
          <span className="cy-cgpt-codex-detected">
            <IconRefresh size={12} className="cy-spin" />
            <span>
              {bi(
                "正在等待浏览器完成新 ChatGPT 账号授权…",
                "Waiting for additional ChatGPT account authorization in your browser…"
              )}
            </span>
          </span>
          <button
            type="button"
            className="cy-link-btn"
            disabled={busy}
            onClick={() => void handleCancelLogin()}
          >
            {bi("取消登录", "Cancel")}
          </button>
        </div>
      )}

      {/* Secondary Codex file picker hint when auto-detected */}
      {!isConnected && status?.codex_import_available && (
        <div className="cy-cgpt-codex-hint">
          <span className="cy-cgpt-codex-detected">
            <IconCheck size={12} />
            <span>
              {bi(
                `已检测到本机 Codex 凭据：${status.codex_auth_path || "~/.codex/auth.json"}`,
                `Detected Codex credentials: ${status.codex_auth_path || "~/.codex/auth.json"}`
              )}
            </span>
          </span>
          <button
            type="button"
            className="cy-link-btn"
            disabled={busy}
            onClick={() => void handlePickCustomCodexAuth()}
          >
            {bi("选择其他 auth.json…", "Pick other auth.json…")}
          </button>
        </div>
      )}

      {unavailable && <div className="cy-alert" role="alert">
        <span>{bi("暂时无法确认当前账号，请刷新后再操作。", "Could not verify the active account. Refresh to try again.")}</span>
        <button type="button" className="cy-btn cy-btn-sm" disabled={loading || busyAction !== null}
          onClick={() => { setLoading(true); void refreshStatus(); }}>{bi("重试", "Retry")}</button>
      </div>}
      {error && (
        <div className="cy-alert" role="alert">
          <span className="cy-alert-inline">
            <IconAlert size={14} />
            <span>{error}</span>
          </span>
          <button
            type="button"
            className="cy-icon-btn"
            aria-label={bi("关闭", "Close")}
            onClick={() => setError("")}
          >
            <IconX size={13} />
          </button>
        </div>
      )}

      {/* Multi-Account Switcher & Management */}
      {isConnected && accounts.length > 0 && (
        <div className="cy-cgpt-accounts">
          <div className="cy-cgpt-accounts-head">
            <span className="cy-cgpt-accounts-title">
              {bi(`已连接账号（${accounts.length}）`, `Connected Accounts (${accounts.length})`)}
            </span>
            <button
              type="button"
              className="cy-link-btn"
              disabled={busy}
              title={bi("保留当前账号。导入后可点「使用」切换。", "Keep the active account. Choose Use to switch after importing.")}
              onClick={() => void handlePickCustomCodexAuth()}
            >
              {bi("+ 导入其他 auth.json", "+ Import another auth.json")}
            </button>
          </div>
          <div className="cy-cgpt-accounts-list">
            {accounts.map((acc) => {
              const active = Boolean(
                acc.is_active || (status?.active_account_id && status.active_account_id === acc.id)
              );
              const quotaSummary = summarizeAccountQuota(acc.quota ?? (active ? quota : null), zh);
              const removingThis = confirmRemoveId === acc.id;
              return (
                <div
                  key={acc.id}
                  className={cn("cy-cgpt-account-row", active && "is-active")}
                >
                  <div className="cy-cgpt-account-info">
                    <span className="cy-status-dot" data-tone={active ? "done" : "idle"} />
                    <div className="cy-cgpt-account-text">
                      <div className="cy-cgpt-account-name-row">
                        <span className="cy-cgpt-account-name">
                          {acc.email || acc.account_id}
                        </span>
                        {acc.plan_type && (
                          <span className="cy-pill" data-tone={active ? "done" : undefined}>
                            {formatPlanLabel(acc.plan_type)}
                          </span>
                        )}
                        <span className="cy-cgpt-account-source">
                          {acc.source === "codex_import"
                            ? bi("Codex 导入", "Codex")
                            : bi("OAuth", "OAuth")}
                        </span>
                      </div>
                      {quotaSummary && (
                        <span className="cy-cgpt-account-quota cy-tabular">
                          {quotaSummary}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="cy-cgpt-account-actions">
                    {active ? (
                      <span className="cy-pill" data-tone="done">
                        {bi("当前使用", "Active")}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={busy}
                        onClick={() => void handleActivateAccount(acc)}
                      >
                        {busyAction === `activate:${acc.id}` ? (
                          <IconRefresh size={11} className="cy-spin" />
                        ) : (
                          <IconCheck size={11} />
                        )}
                        <span>{bi("切换使用", "Use")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="cy-icon-btn"
                      disabled={busy}
                      title={bi("刷新此账号额度", "Refresh this account's quota")}
                      aria-label={bi("刷新此账号额度", "Refresh this account's quota")}
                      onClick={() => void handleRefreshAccountQuota(acc)}
                    >
                      <IconRefresh
                        size={12}
                        className={busyAction === `quota:${acc.id}` ? "cy-spin" : undefined}
                      />
                    </button>
                    {removingThis ? (
                      <>
                        <button
                          type="button"
                          className="cy-btn cy-btn-ghost cy-btn-sm"
                          disabled={busy}
                          onClick={() => setConfirmRemoveId(null)}
                        >
                          {bi("取消", "Cancel")}
                        </button>
                        <button
                          type="button"
                          className="cy-btn cy-btn-danger cy-btn-sm"
                          disabled={busy}
                          onClick={event => { if (event.detail <= 1) void handleRemoveAccount(acc); }}
                        >
                          {bi("确认移除", "Remove")}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="cy-icon-btn"
                        disabled={busy}
                        title={bi("移除此账号", "Remove account")}
                        aria-label={bi("移除此账号", "Remove account")}
                        onClick={() => { setConfirmDisconnect(false); setConfirmRemoveId(acc.id); }}
                      >
                        <IconTrash size={12} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Live Subscription Quota Panel */}
      {isConnected && (
        <div className="cy-cgpt-quota-box">
          <div className="cy-cgpt-quota-head">
            <span className="cy-cgpt-quota-title">
              <IconShield size={13} />
              <span>{bi("订阅额度与速率窗口", "Subscription Quota & Rate Limits")}</span>
            </span>
            <div className="cy-cgpt-quota-badges">
              {quota?.limit_reached && (
                <span className="cy-pill" data-tone="warn">
                  {bi("已触达窗口上限", "Limit reached")}
                </span>
              )}
              {quota?.credits?.has_credits && (
                <span className="cy-pill" data-tone="done">
                  {quota.credits.unlimited
                    ? bi("无限额度", "Unlimited credits")
                    : quota.credits.balance
                      ? bi(`附加余额 $${quota.credits.balance}`, `Credits $${quota.credits.balance}`)
                      : bi("含附加额度", "Credits active")}
                </span>
              )}
              {quota?.updated_at && (
                <span className="cy-cgpt-quota-time cy-tabular">
                  {formatResetTime(quota.updated_at, locale)}
                </span>
              )}
            </div>
          </div>

          {quota && (quota.primary || quota.secondary) ? (
            <div className="cy-cgpt-meters">
              {renderQuotaBar(bi("短期窗口", "Primary window"), quota.primary)}
              {renderQuotaBar(bi("长期窗口", "Secondary window"), quota.secondary)}
              {Array.isArray(quota.additional_rate_limits) &&
                quota.additional_rate_limits.map((extra) => (
                  <React.Fragment key={extra.limit_id}>
                    {renderQuotaBar(
                      extra.limit_name || extra.limit_id,
                      extra.primary
                    )}
                    {renderQuotaBar(
                      `${extra.limit_name || extra.limit_id} (${bi("长周期", "long")})`,
                      extra.secondary
                    )}
                  </React.Fragment>
                ))}
            </div>
          ) : (
            <div className="cy-cgpt-quota-empty">
              <span>
                {bi(
                  "点击「刷新额度」获取最新订阅配额窗口，对话过程中也会自动实时更新。",
                  "Click Refresh Quota to fetch current usage windows. Quotas also update automatically during chats."
                )}
              </span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
