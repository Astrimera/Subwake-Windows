import React, { useCallback, useEffect, useState } from "react";
import type {
  V1ChatgptAuthStatus,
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
  IconRefresh,
  IconShield,
  IconSparkles,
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
  const [busyAction, setBusyAction] = useState<
    "login" | "cancel" | "import" | "sync" | "quota" | "disconnect" | null
  >(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (initialStatus) {
      setStatus(initialStatus);
      setLoading(false);
    }
  }, [initialStatus]);

  const refreshStatus = useCallback(async () => {
    if (!hasDesktopBridge()) {
      setLoading(false);
      return;
    }
    try {
      const next = await v1Api.getChatgptAuth();
      setStatus(next);
    } catch {
      // Ignore transient status fetch failure if backend is booting
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // Listen to backend auth.chatgpt_changed SSE for instant updates
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    return desktopBridge.onV1Event((evt) => {
      if (evt.kind === "auth.chatgpt_changed") {
        void refreshStatus();
        void onUpdated?.();
      }
    });
  }, [onUpdated, refreshStatus]);

  // Poll gently while OAuth browser login is pending
  useEffect(() => {
    if (status?.status !== "pending") return;
    let active = true;
    const timer = window.setInterval(() => {
      if (!active) return;
      void v1Api
        .getChatgptAuth()
        .then((next) => {
          if (!active) return;
          setStatus(next);
          if (next.connected) {
            void onUpdated?.();
            onNotify?.(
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
  }, [bi, onNotify, onUpdated, status?.status]);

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
    async (customPath?: string) => {
      if (busyAction) return;
      setBusyAction("import");
      setError("");
      try {
        const res = await v1Api.importCodexAuth({
          ...(customPath ? { path: customPath } : {}),
          sync_models: true,
        });
        await refreshStatus();
        await onUpdated?.();
        const planTag = res.account.plan_type
          ? ` (${formatPlanLabel(res.account.plan_type)})`
          : "";
        onNotify?.(
          bi(
            `已从 Codex 导入凭据${res.account.email ? ` · ${res.account.email}` : ""}${planTag}，已同步 ${res.models_synced} 个订阅模型`,
            `Imported Codex credentials${res.account.email ? ` · ${res.account.email}` : ""}${planTag} (${res.models_synced} models synced)`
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

  const handlePickCustomCodexAuth = useCallback(async () => {
    if (busyAction || !hasDesktopBridge()) return;
    try {
      const picked = await desktopBridge.pickSingleFile({
        title: bi("选择 Codex auth.json 凭据文件", "Select Codex auth.json"),
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (picked.canceled || !picked.path) return;
      await runCodexImport(picked.path);
    } catch (err) {
      const msg = errMsg(err);
      setError(msg);
      onNotify?.(msg, "error");
    }
  }, [bi, busyAction, onNotify, runCodexImport]);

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
      await refreshStatus();
      await onUpdated?.();
      onNotify?.(
        bi("已退出 ChatGPT 订阅登录", "Disconnected ChatGPT subscription"),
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

  const isConnected = Boolean(status?.connected && status.account);
  const isPending = status?.status === "pending";
  const quota = status?.quota ?? null;
  const busy = busyAction !== null;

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
              <h3 className="cy-models-section-title">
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
              {loading
                ? bi("正在检查 ChatGPT 订阅状态…", "Checking ChatGPT subscription status…")
                : isConnected && status?.account
                  ? bi(
                      `${status.account.email || status.account.account_id} · ${
                        status.account.source === "codex_import"
                          ? "来自 Codex 导入"
                          : "ChatGPT 账号登录"
                      }`,
                      `${status.account.email || status.account.account_id} · ${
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
                        "使用 ChatGPT Plus / Pro / Team 订阅，或一键从 Codex 导入凭据。",
                        "Sign in with your ChatGPT Plus / Pro / Team subscription, or import credentials from Codex."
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
                  <span>{bi("从 Codex auth.json 导入", "Import Codex auth.json")}</span>
                </button>
              )}
            </>
          ) : (
            <>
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
                  <span>{bi("从 Codex 重新导入", "Re-import Codex")}</span>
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
                    onClick={() => void handleDisconnect()}
                  >
                    <IconLogOut size={12} />
                    <span>{bi("确认退出", "Confirm Sign Out")}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="cy-btn cy-btn-ghost cy-btn-sm"
                  disabled={busy}
                  onClick={() => setConfirmDisconnect(true)}
                >
                  <IconLogOut size={12} />
                  <span>{bi("退出", "Sign Out")}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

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
            {bi("选择其他文件…", "Pick another file…")}
          </button>
        </div>
      )}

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
