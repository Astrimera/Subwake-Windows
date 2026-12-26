import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  V1ChatgptAccount,
  V1ChatgptAuthStatus,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import { useModalDialog } from "../lib/dialogFocus";
import { cn } from "../lib/format";
import {
  IconAlert,
  IconCheck,
  IconLogOut,
  IconPlus,
  IconRefresh,
  IconSparkles,
} from "./Icons";

export interface ChatgptSubscriptionCardProps {
  /** Optional externally managed status (kept fresh by App.tsx SSE) */
  initialStatus?: V1ChatgptAuthStatus | null;
  /** Called after login completes, models sync, or sign-out */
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

export function ChatgptSubscriptionCard({
  initialStatus = null,
  onUpdated,
  onNotify,
  compact = false,
}: ChatgptSubscriptionCardProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<V1ChatgptAuthStatus | null>(initialStatus);
  const [loading, setLoading] = useState(!initialStatus);
  const [unavailable, setUnavailable] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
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

  const pending = Boolean(status?.pending_login);
  const accounts = status?.accounts ?? [];
  const connected = status?.connected === true;
  const busy = Boolean(busyAction) || loading;
  const locked = busy || pending;
  const actionLock = useRef(false);

  // No quota polling. Refresh on auth changes, with a fallback only while
  // waiting for the browser callback in case the event stream reconnects.
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    return desktopBridge.onV1Event((evt) => {
      if (evt.kind === "auth.chatgpt_changed") {
        void refreshStatus();
        if (evt.data?.model_count != null || evt.data?.status === "signed_out") {
          void Promise.resolve(onUpdatedRef.current?.()).catch(() => {});
        }
      }
    });
  }, [refreshStatus]);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => {
      void refreshStatus().then(next => {
        if (next && !next.pending_login) void Promise.resolve(onUpdatedRef.current?.()).catch(() => {});
      });
    }, 2500);
    return () => window.clearInterval(timer);
  }, [pending, refreshStatus]);

  const run = async (action: string, operation: () => Promise<unknown>) => {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusyAction(action);
    setError("");
    setConfirmRemoveId(null);
    try {
      await operation();
      await refreshStatus();
      if (action !== "login" && action !== "cancel") await onUpdatedRef.current?.();
    } catch (err) {
      setError(errMsg(err));
      onNotifyRef.current?.(errMsg(err), "error");
      await refreshStatus();
    } finally {
      actionLock.current = false;
      setBusyAction(null);
    }
  };

  const login = (account?: V1ChatgptAccount) => run("login", () =>
    desktopBridge.v1StartChatgptLogin(account ? {
      account_id: account.id,
      consent: account.status === "consent",
    } : {})
  );
  const signOut = (account: V1ChatgptAccount) => run("signOut", async () => {
    const result = await v1Api.removeChatgptAccount(account.id);
    if (!result.revoked) setError(t("models.planRevokeWarning"));
  });
  const manage = () => {
    void desktopBridge.openChatgptUsage()
      .catch(err => setError(errMsg(err)));
  };
  const label = (account: V1ChatgptAccount) => {
    if (account.limited) return t("models.planLimited");
    switch (account.status) {
      case "connected": return account.is_active ? t("models.planActive") : t("models.planConnected");
      case "consent": return t("models.planNoConsent");
      case "signed_out": return t("models.planSignedOut");
      case "legacy": return t("models.planLegacy");
      default: return t("models.planReauth");
    }
  };

  return (
    <section className={cn("cy-models-card cy-cgpt-card", connected && "is-connected",
      pending && "is-pending", compact && "is-compact")} aria-label={t("models.chatgptTitle")}>
      <div className="cy-cgpt-head">
        <div className="cy-cgpt-brand">
          <span className="cy-cgpt-icon"><IconSparkles size={16} /></span>
          <div className="cy-cgpt-title-block">
            <div className="cy-cgpt-title-row">
              <h3 className="cy-models-section-title" data-setting="subscription">{t("models.chatgptTitle")}</h3>
              <span className="cy-status-dot" data-tone={connected ? "done" : "idle"} />
              {connected && (
                <span className="cy-pill cy-tabular">{t("models.planCount", { count: String(status?.model_count ?? 0) })}</span>
              )}
            </div>
            <p className="cy-models-section-desc" aria-live="polite">
              {pending ? t("models.chatgptPending")
                : status?.account?.limited ? t("models.planLimitHelp")
                : connected && !status?.model_count ? t("models.planSyncHelp")
                : t("models.planDescription")}
            </p>
          </div>
        </div>
        <div className="cy-cgpt-actions">
          {pending ? (
            <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
              onClick={() => void run("cancel", v1Api.cancelChatgptLogin)}>
              <IconRefresh size={13} className="cy-spin" />{t("models.chatgptCancel")}
            </button>
          ) : (
            <button type="button" data-oai-siwc-button="" className={cn("cy-btn cy-btn-sm", !accounts.length && "cy-btn-primary")}
              disabled={locked || unavailable} onClick={() => void login()}>
              {accounts.length > 0 && <IconPlus size={13} />}
              {accounts.length ? t("models.planAdd") : t("models.chatgptLogin")}
            </button>
          )}
          {connected && <button type="button" className="cy-btn cy-btn-sm" disabled={locked || status?.account?.limited}
            onClick={() => void run("sync", v1Api.syncChatgptModels)}>
            <IconRefresh size={13} className={busyAction === "sync" ? "cy-spin" : undefined} />{t("models.planSync")}
          </button>}
          <button type="button" className={cn("cy-btn cy-btn-sm", status?.account?.limited && "cy-btn-primary")}
            onClick={manage}>
            {t("models.planUsage")} ↗
          </button>
        </div>
      </div>

      {unavailable && <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
        onClick={() => void refreshStatus()}><IconRefresh size={13} />{t("models.planRetry")}</button>}
      {error && <div className="cy-alert" role="alert"><span className="cy-alert-inline">
        <IconAlert size={14} />{error}
      </span></div>}

      {accounts.length > 0 && (
        <div className="cy-cgpt-accounts">
          <div className="cy-cgpt-accounts-list">
            {accounts.map((account) => {
              const duplicate = !account.email || accounts.some(a => a.id !== account.id && a.email === account.email);
              const active = account.is_active && account.status === "connected";
              const authorized = account.status === "connected";
              const confirming = confirmRemoveId === account.id;
              const canSignOut = authorized || account.status === "consent" || account.status === "legacy";
              const signOutText = account.status === "legacy" ? t("models.planForget") : t("models.planSignOut");
              return (
                <div className={cn("cy-cgpt-account-row", active && "is-active")} key={account.id}>
                  <div className="cy-cgpt-account-info">
                    <span className="cy-status-dot" data-tone={active && !account.limited ? "done" : "idle"} />
                    <div className="cy-cgpt-account-text">
                      <div className="cy-cgpt-account-name-row">
                        <span className="cy-cgpt-account-name">{account.email || "ChatGPT"}{duplicate ? " · " + account.id.slice(0, 6) : ""}</span>
                        {account.plan_type && <span className="cy-pill">{formatPlanLabel(account.plan_type)}</span>}
                      </div>
                      <span className="cy-cgpt-account-source">{label(account)}</span>
                    </div>
                  </div>
                  <div className="cy-cgpt-account-actions">
                    {confirming ? <>
                      <button type="button" className="cy-btn cy-btn-sm" disabled={locked}
                        onClick={() => setConfirmRemoveId(null)}>{t("app.cancel")}</button>
                      <button type="button" className="cy-btn cy-btn-danger cy-btn-sm" disabled={locked}
                        onClick={() => void signOut(account)}>{signOutText}</button>
                    </> : <>
                      {account.limited ? (
                        <button type="button" className="cy-btn cy-btn-sm" disabled={locked}
                          onClick={() => void run("resume", () => v1Api.resumeChatgptAccount(account.id))}>{t("models.planResume")}</button>
                      ) : !authorized ? (
                        <button type="button" data-oai-siwc-button="" className="cy-btn cy-btn-sm" disabled={locked} onClick={() => void login(account)}>
                          {account.status === "consent" ? t("models.planEnable") :
                            account.status === "signed_out" ? t("models.chatgptLogin") : t("models.planReauth")}
                        </button>
                      ) : !active ? (
                        <button type="button" className="cy-btn cy-btn-sm" disabled={locked}
                          onClick={() => void run("switch", () => v1Api.activateChatgptAccount(account.id))}>
                          <IconCheck size={13} />{t("models.planSwitch")}
                        </button>
                      ) : null}
                      {canSignOut && (
                        <button type="button" className="cy-icon-btn" title={signOutText} aria-label={signOutText}
                          disabled={locked} onClick={() => setConfirmRemoveId(account.id)}><IconLogOut size={14} /></button>
                      )}
                    </>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

/** Shown once on the first verified connection with plan permission. */
export function ChatgptPlanWelcome({ onDismiss }: { onDismiss: () => void }) {
  const { t } = useI18n();
  const confirm = useRef<HTMLButtonElement>(null);
  const dialog = useModalDialog(true, confirm);
  const [error, setError] = useState("");
  const titleId = React.useId();
  const detailId = React.useId();
  return (
    <dialog ref={dialog} role="dialog" className="cy-modal-backdrop" aria-modal="true"
      aria-labelledby={titleId} aria-describedby={detailId}
      onCancel={e => { e.preventDefault(); onDismiss(); }}>
      <div className="cy-modal cy-cgpt-plan-welcome">
        <div className="cy-modal-header">
          <h2 className="cy-modal-title" id={titleId}>{t("models.planUsing")}</h2>
        </div>
        <div className="cy-modal-body">
          <p id={detailId}>{t("models.planWelcome")}</p>
          {error && <p className="cy-alert" role="alert">{error}</p>}
        </div>
        <div className="cy-modal-footer">
          <button type="button" className="cy-btn"
            onClick={() => void desktopBridge.openChatgptUsage().catch(err => setError(errMsg(err)))}>
            {t("models.planUsage")} ↗
          </button>
          <button ref={confirm} type="button" className="cy-btn cy-btn-primary" onClick={onDismiss}>
            {t("models.planGotIt")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
