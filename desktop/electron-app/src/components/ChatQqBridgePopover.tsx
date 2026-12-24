import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import {
  controlQqBridge,
  deleteQqChatBinding,
  getQqBridgeStatus,
  qqBindingError,
  qqChatKind,
  qqRebindWarning,
  upsertQqChatBinding,
  type QqBridgeSummaryStatus,
  type QqChatBindingView,
} from "../lib/qqBridge";
import {
  IconAlert,
  IconChat,
  IconCheck,
  IconExternalLink,
  IconPlay,
  IconPlus,
  IconSend,
  IconX,
} from "./Icons";

export interface ChatQqBridgePopoverProps {
  chatId: string;
  chatTitle: string;
  projectId?: string | null;
  isManager: boolean;
  refreshNonce?: number;
  onOpenQqSettings?: () => void;
  onToast?: (msg: string, tone?: "info" | "done" | "error") => void;
}

export function ChatQqBridgePopover({
  chatId,
  chatTitle,
  projectId,
  isManager,
  refreshNonce = 0,
  onOpenQqSettings,
  onToast,
}: ChatQqBridgePopoverProps) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";

  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<QqBridgeSummaryStatus | null>(null);
  const [qqInput, setQqInput] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const refresh = useRef(0);
  const loadStatus = useCallback(async (signal?: AbortSignal) => {
    const version = ++refresh.current;
    try {
      const next = await getQqBridgeStatus(signal);
      if (!signal?.aborted && refresh.current === version) {
        setStatus(next);
      }
    } catch {
      // Quietly ignore transient offline fetches when popover is closed.
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => controller.abort();
  }, [chatId, refreshNonce, loadStatus]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => controller.abort();
  }, [open, loadStatus]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(ev: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    }
    function onKeyDown(ev: KeyboardEvent) {
      if (ev.key === "Escape") {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const chatBindings = useMemo<QqChatBindingView[]>(
    () => (status?.chat_bindings || []).filter((b) => b.chat_id === chatId),
    [status, chatId]
  );

  const target = status?.bindable_chats?.find((chat) => chat.chat_id === chatId) || {
    chat_id: chatId, chat_title: chatTitle, project_id: projectId, is_manager: isManager,
  };
  const existing = status?.chat_bindings?.find((binding) => binding.qq_user === qqInput.trim());
  const warning = qqRebindWarning(existing, target, zh);
  const heading = zh ? `${qqChatKind(target, zh)} QQ 桥接` : `${qqChatKind(target, zh)} QQ Bridge`;
  const running = Boolean(status?.running);
  const qqOnline = Boolean(status?.probe?.reachable && status?.probe?.online);
  const linkedCount = chatBindings.length;

  const badgeText = useMemo(() => {
    if (linkedCount === 0) return "";
    if (linkedCount === 1) {
      const first = chatBindings[0];
      const name = first.label?.trim() || first.qq_user;
      return `QQ · ${name.length > 8 ? `${name.slice(0, 8)}…` : name}`;
    }
    return zh ? `QQ · ${linkedCount}人` : `QQ · ${linkedCount}`;
  }, [chatBindings, linkedCount, zh]);

  const bridgeTone = running && qqOnline ? "mint" : running ? "warn" : "idle";
  const bridgeStateText = running
    ? qqOnline
      ? zh
        ? "QQ 已在线"
        : "QQ Online"
      : zh
        ? "待小号登录"
        : "Sign in needed"
    : status?.ready
      ? zh
        ? "桥接已暂停"
        : "Bridge Paused"
      : zh
        ? "未开启"
        : "Not Started";

  function notify(msg: string, tone: "info" | "done" | "error") {
    if (tone === "error") {
      setError(msg);
      setNotice("");
    } else {
      setNotice(msg);
      setError("");
    }
    if (!open) {
      onToast?.(msg, tone);
    }
  }

  async function handleAddBinding(ev?: React.FormEvent) {
    ev?.preventDefault();
    const qq = qqInput.trim();
    if (!/^\d{5,16}$/.test(qq)) {
      setError(
        zh ? "请输入 5-16 位纯数字 QQ 号" : "Enter a valid 5-16 digit QQ number"
      );
      return;
    }
    if (busy || (warning && !window.confirm(warning))) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await upsertQqChatBinding({
        qq_user: qq,
        chat_id: chatId,
        label: labelInput.trim() || undefined,
        expected_chat_id: existing?.chat_id,
      });
      ++refresh.current;
      setStatus(next);
      setQqInput("");
      setLabelInput("");
      notify(
        zh ? `已将 QQ ${qq} 链接到此对话` : `Linked QQ ${qq} to this chat`,
        "done"
      );
    } catch (failure) {
      notify(qqBindingError(failure, zh), "error");
      void loadStatus();
    } finally {
      setBusy(false);
    }
  }

  async function handleToggle(
    binding: QqChatBindingView,
    patch: { sync_all_replies?: boolean; forward_approvals?: boolean }
  ) {
    setBusy(true);
    setError("");
    try {
      const next = await upsertQqChatBinding({
        qq_user: binding.qq_user,
        chat_id: binding.chat_id,
        expected_chat_id: binding.chat_id,
        ...patch,
      });
      ++refresh.current;
      setStatus(next);
    } catch (failure) {
      notify(qqBindingError(failure, zh), "error");
      void loadStatus();
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveBinding(binding: QqChatBindingView) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await deleteQqChatBinding(binding.qq_user, binding.chat_id);
      ++refresh.current;
      setStatus(next);
      notify(
        zh ? `已解除 QQ ${binding.qq_user} 的链接` : `Unlinked QQ ${binding.qq_user}`,
        "info"
      );
    } catch (failure) {
      notify(qqBindingError(failure, zh), "error");
      void loadStatus();
    } finally {
      setBusy(false);
    }
  }

  async function handleSendTest(binding: QqChatBindingView) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await controlQqBridge({
        action: "send_test",
        user_id: binding.qq_user,
        chat_id: binding.chat_id,
      });
      ++refresh.current;
      setStatus(next);
      notify(
        zh
          ? `测试消息已发送给 ${binding.label || binding.qq_user}`
          : `Test message sent to ${binding.qq_user}`,
        "done"
      );
    } catch (failure) {
      notify(qqBindingError(failure, zh), "error");
      void loadStatus();
    } finally {
      setBusy(false);
    }
  }

  async function handleStartBridge() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await controlQqBridge({ action: "start" });
      ++refresh.current;
      setStatus(next);
      notify(zh ? "QQ 桥接已开启" : "QQ Bridge started", "done");
    } catch (failure) {
      notify(qqBindingError(failure, zh), "error");
      void loadStatus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="cy-chat-more-wrap" ref={wrapRef} data-cy-popover="qq-chat-bridge">
      <button
        type="button"
        className={cn(
          linkedCount > 0 ? "cy-qq-hdr-pill" : "cy-chat-hdr-btn",
          open && "is-active"
        )}
        data-tone={linkedCount > 0 ? bridgeTone : undefined}
        onClick={() => setOpen((v) => !v)}
        title={
          linkedCount > 0
            ? zh
              ? `已链接 ${linkedCount} 个 QQ 联系人到此对话`
              : `${linkedCount} QQ user(s) linked to this chat`
            : zh
              ? "QQ 桥接 · 链接联系人到此对话"
              : "QQ Bridge · Link QQ user to this chat"
        }
        aria-label={heading}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        {linkedCount > 0 ? (
          <>
            <span className="cy-qq-hdr-dot" data-tone={bridgeTone} aria-hidden="true" />
            <IconChat size={13.5} />
            <span className="cy-qq-hdr-label">{badgeText}</span>
          </>
        ) : (
          <span className="cy-qq-short-label" aria-hidden="true">QQ</span>
        )}
      </button>

      {open ? (
        <div
          className="cy-qq-chat-popover"
          role="dialog"
          aria-label={heading}
        >
          <div className="cy-qq-chat-pop-head">
            <div className="cy-qq-chat-pop-title-group">
              <strong className="cy-qq-chat-pop-title">
                {heading}
              </strong>
              <span className="cy-qq-chat-pop-sub" title={chatTitle}>
                {chatTitle}
              </span>
            </div>
            <span className="cy-qq-chat-state-pill" data-tone={bridgeTone}>
              <span className="cy-qq-hdr-dot" data-tone={bridgeTone} aria-hidden="true" />
              <span>{bridgeStateText}</span>
            </span>
          </div>

          {!running || !qqOnline ? (
            <div className="cy-qq-chat-pop-status-bar">
              <span>
                {!qqOnline
                  ? zh
                    ? "需先在 QQ 桥接里登录机器人小号才能收发私聊。"
                    : "Sign in with your bot QQ in QQ Bridge settings first."
                  : zh
                    ? "小号已在线，开启桥接后即可收发私聊。"
                    : "Bot is online. Start bridge to relay messages."}
              </span>
              <div className="cy-qq-chat-pop-status-actions">
                {!running && status?.ready ? (
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm cy-btn-primary"
                    disabled={busy}
                    onClick={() => void handleStartBridge()}
                  >
                    <IconPlay size={11} />
                    <span>{zh ? "开启" : "Start"}</span>
                  </button>
                ) : null}
                {onOpenQqSettings ? (
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    onClick={() => {
                      setOpen(false);
                      onOpenQqSettings();
                    }}
                  >
                    <IconExternalLink size={11} />
                    <span>{zh ? "桥接设置" : "Settings"}</span>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {error ? (
            <div className="cy-qq-chat-pop-banner is-error" role="alert">
              <IconAlert size={12} />
              <span>{error}</span>
            </div>
          ) : null}
          {notice ? (
            <div className="cy-qq-chat-pop-banner is-success" role="status">
              <IconCheck size={12} />
              <span>{notice}</span>
            </div>
          ) : null}

          <div className="cy-qq-chat-binding-list">
            {chatBindings.length === 0 ? (
              <div className="cy-qq-chat-binding-empty">
                {zh
                  ? "暂未链接联系人。链接后，对方私聊你的 QQ 小号时，消息会进入当前对话。"
                  : "No contacts linked. A linked contact’s private messages will go to this chat."}
              </div>
            ) : (
              chatBindings.map((b) => (
                <div key={b.qq_user} className="cy-qq-chat-binding-row">
                  <div className="cy-qq-chat-binding-top">
                    <div className="cy-qq-chat-binding-id">
                      <strong>{b.label?.trim() || (zh ? "已链接联系人" : "Linked User")}</strong>
                      <span className="cy-mono">{b.qq_user}</span>
                    </div>
                    <div className="cy-qq-chat-binding-actions">
                      <button
                        type="button"
                        className="cy-qq-mini-icon-btn"
                        disabled={busy}
                        title={zh ? "发送测试消息" : "Send test message"}
                        aria-label={zh ? `给 ${b.qq_user} 发送测试消息` : `Send test to ${b.qq_user}`}
                        onClick={() => void handleSendTest(b)}
                      >
                        <IconSend size={12} />
                      </button>
                      <button
                        type="button"
                        className="cy-qq-mini-icon-btn is-danger"
                        disabled={busy}
                        title={zh ? "解除链接" : "Unlink"}
                        aria-label={zh ? `解除 ${b.qq_user}` : `Unlink ${b.qq_user}`}
                        onClick={() => void handleRemoveBinding(b)}
                      >
                        <IconX size={12} />
                      </button>
                    </div>
                  </div>
                  <div className="cy-qq-chat-binding-toggles">
                    <label
                      className="cy-qq-mini-toggle"
                      title={
                        zh
                          ? "开启后，你在桌面端发的回复也会同步给对方；关闭后仅回复对方自己发来的 QQ 消息"
                          : "Mirror all assistant replies in this chat, not only replies to their own QQ messages"
                      }
                    >
                      <input
                        type="checkbox"
                        checked={b.sync_all_replies}
                        disabled={busy}
                        onChange={(e) =>
                          void handleToggle(b, { sync_all_replies: e.target.checked })
                        }
                      />
                      <span>{zh ? "同步全部回复" : "Sync all replies"}</span>
                    </label>
                    <label
                      className="cy-qq-mini-toggle"
                      title={
                        zh
                          ? "默认关闭以保障安全（本机工具审批仍由你把关）；开启后允许对方在 QQ 批准本对话的权限请求"
                          : "Off by default for host safety; enable to let this QQ user approve permission requests in this chat"
                      }
                    >
                      <input
                        type="checkbox"
                        checked={b.forward_approvals}
                        disabled={busy}
                        onChange={(e) =>
                          void handleToggle(b, { forward_approvals: e.target.checked })
                        }
                      />
                      <span>{zh ? "允许对方审批" : "Allow approvals"}</span>
                    </label>
                  </div>
                </div>
              ))
            )}
          </div>

          <form className="cy-qq-chat-add-form" onSubmit={(e) => void handleAddBinding(e)}>
            <div className="cy-qq-chat-add-inputs">
              <input
                type="text"
                className="cy-input cy-mono"
                value={qqInput}
                disabled={busy}
                placeholder={zh ? "对方 QQ 号" : "Peer QQ number"}
                onChange={(e) => setQqInput(e.target.value)}
              />
              <input
                type="text"
                className="cy-input"
                value={labelInput}
                disabled={busy}
                placeholder={zh ? "称呼备注（可选）" : "Label (optional)"}
                onChange={(e) => setLabelInput(e.target.value)}
              />
            </div>
            {warning && <div role="alert" className="cy-qq-chat-pop-banner is-error">{warning}</div>}
            <div className="cy-qq-chat-add-foot">
              {onOpenQqSettings ? (
                <button
                  type="button"
                  className="cy-qq-link-btn"
                  onClick={() => {
                    setOpen(false);
                    onOpenQqSettings();
                  }}
                >
                  {zh ? "管理全部 QQ 桥接…" : "All QQ Bridge settings…"}
                </button>
              ) : (
                <span />
              )}
              <button
                type="submit"
                className="cy-btn cy-btn-sm cy-btn-primary"
                disabled={busy || !qqInput.trim()}
              >
                <IconPlus size={12} />
                <span>{warning ? (zh ? "改绑此 QQ…" : "Move link…") : zh ? "链接此 QQ" : "Link QQ"}</span>
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
