import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { desktopBridge, hasDesktopBridge } from "../../lib/ipc";
import { v1Call } from "../../lib/v1Client";
import { cn } from "../../lib/format";
import { QqGroupAgents } from "./QqGroupAgents";
import { WorkActionDialog, type WorkDecision } from "./WorkActionDialog";
import {
  deleteQqChatBinding,
  formatBindableChatOption,
  qqBindingError,
  qqRebindWarning,
  upsertQqChatBinding,
  type QqBindableChatView,
  type QqChatBindingView,
} from "../../lib/qqBridge";
import {
  IconActivity,
  IconAlert,
  IconChat,
  IconCheck,
  IconExternalLink,
  IconFile,
  IconFolderOpen,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSend,
  IconShield,
  IconStop,
  IconTerminal,
  IconUsers,
  IconX,
} from "../Icons";

const STATUS_ENDPOINT = "/extensions/qq-bridge/status";
const CONFIG_ENDPOINT = "/extensions/qq-bridge/config";
const CONTROL_ENDPOINT = "/extensions/qq-bridge/control";
const IMPORT_ENDPOINT = "/extensions/qq-bridge/import";

interface QqBridgeConfigView {
  enabled: boolean;
  auto_start: boolean;
  auto_launch_napcat: boolean;
  forward_approvals: boolean;
  sync_all_replies: boolean;
  qq_account: string;
  allowed_users: string[];
  onebot_url: string;
  listen_port: number;
  napcat_dir: string;
  send_roots: string[];
  has_onebot_token: boolean;
  has_event_secret: boolean;
  max_attachments: number;
  max_attachment_mb: number;
  updated_at: number;
}

interface ProbeSnapshot {
  checked_at: number;
  reachable: boolean;
  online: boolean;
  good: boolean;
  login_user_id?: string | null;
  login_nickname?: string | null;
  error?: string | null;
}

interface IncomingRecord {
  dedup_key: string;
  qq_user: string;
  message_id?: string | null;
  text_preview: string;
  action: string;
  run_id?: string | null;
  status: string;
  error?: string | null;
  created_at: number;
  target_chat_id?: string | null;
}

interface OutgoingRecord {
  id: string;
  dedup_key: string;
  qq_user: string;
  kind: string;
  text_content?: string | null;
  display_name?: string | null;
  status: string;
  attempts: number;
  remote_message_id?: string | null;
  last_error?: string | null;
  created_at: number;
  updated_at: number;
  target_chat_id?: string | null;
}

interface InstallProgress {
  active: boolean;
  stage: string;
  downloaded_bytes: number;
  total_bytes: number;
  message: string;
  error?: string | null;
  updated_at: number;
}

interface LoginSessionSnapshot {
  active: boolean;
  phase: string;
  qr_data_url?: string | null;
  qr_updated_at?: number | null;
  uin?: string | null;
  nickname?: string | null;
  error?: string | null;
}

interface QqBridgeStatus {
  id: string;
  transport?: "native_sdk" | "onebot_legacy";
  checks_napcat_target?: boolean;
  config: QqBridgeConfigView;
  chat_bindings?: QqChatBindingView[];
  bindable_chats?: QqBindableChatView[];
  ready: boolean;
  running: boolean;
  bound_port?: number | null;
  event_endpoint: string;
  last_error?: string | null;
  probe?: ProbeSnapshot | null;
  onebot_port_listening: boolean;
  napcat_pid?: number | null;
  napcat_webui_url?: string | null;
  runtime_installed?: boolean;
  managed_runtime_dir?: string;
  install_progress?: InstallProgress | null;
  login_session?: LoginSessionSnapshot | null;
  outbox_dir: string;
  last_active_user?: string | null;
  recent_incoming: IncomingRecord[];
  recent_outgoing: OutgoingRecord[];
  uncertain_outgoing: OutgoingRecord[];
  imported_from?: string;
  generated_config?: { path: string };
  napcat_launch?: { ok: boolean; already_running?: boolean; message?: string };
  test_result?: { ok: boolean; user_id: string; message_id?: string | null };
  retried?: number;
  cleared?: number;
}

interface DraftForm {
  qq_account: string;
  allowed_users: string[];
  onebot_url: string;
  listen_port: string;
  napcat_dir: string;
  send_roots_text: string;
  onebot_token: string;
  event_secret: string;
  auto_start: boolean;
  auto_launch_napcat: boolean;
  forward_approvals: boolean;
  sync_all_replies: boolean;
}

function formFromConfig(cfg: QqBridgeConfigView): DraftForm {
  return {
    qq_account: cfg.qq_account || "",
    allowed_users: Array.isArray(cfg.allowed_users) ? [...cfg.allowed_users] : [],
    onebot_url: cfg.onebot_url || "http://127.0.0.1:13001",
    listen_port: String(cfg.listen_port ?? 13002),
    napcat_dir: cfg.napcat_dir || "",
    send_roots_text: (cfg.send_roots || []).join("\n"),
    onebot_token: "",
    event_secret: "",
    auto_start: Boolean(cfg.auto_start),
    auto_launch_napcat: Boolean(cfg.auto_launch_napcat),
    forward_approvals: Boolean(cfg.forward_approvals),
    sync_all_replies: Boolean(cfg.sync_all_replies),
  };
}

function formatShortTime(ts: number): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatMb(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface QqBridgePanelProps {
  developerMode?: boolean;
  active?: boolean;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function QqBridgePanel({ active = true, developerMode = false, onNotify }: QqBridgePanelProps) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";

  const [tab, setTab] = useState<"general" | "groups" | "advanced">("general");
  const [groupsVersion, setGroupsVersion] = useState(0);
  useEffect(() => {
    if (!developerMode && tab === "groups") setTab("general");
  }, [developerMode, tab]);
  const [status, setStatus] = useState<QqBridgeStatus | null>(null);
  const [edits, setEdits] = useState<Partial<DraftForm>>({});
  const [decision, setDecision] = useState<WorkDecision | null>(null);
  const form = status ? { ...formFromConfig(status.config), ...edits } : null;
  const [whitelistInput, setWhitelistInput] = useState("");
  const [bindingChatId, setBindingChatId] = useState("");
  const [bindingQqInput, setBindingQqInput] = useState("");
  const [bindingLabelInput, setBindingLabelInput] = useState("");
  const advancedDirty = Object.keys(edits).some(key => key !== "allowed_users");
  const generalDirty = Boolean(edits.allowed_users || whitelistInput.trim());
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [logTab, setLogTab] = useState<"incoming" | "outgoing">("incoming");
  const [overwriteTarget, setOverwriteTarget] = useState("");
  const napcatTarget = status && {
    qq_account: status.config.qq_account,
    napcat_dir: status.config.napcat_dir,
    updated_at: status.config.updated_at,
  };
  const targetKey = napcatTarget ? JSON.stringify(napcatTarget) : "";
  const confirmOverwriteNapcat = !advancedDirty && !!targetKey && overwriteTarget === targetKey;
  const nativeTransport = status?.transport === "native_sdk";
  const missingPort = form?.listen_port === "0" && !status?.bound_port;
  const [statusError, setStatusError] = useState("");

  const fastPollRef = useRef(false);

  const applyStatus = useCallback((next: QqBridgeStatus, forceResetForm = false) => {
    setStatus(next);
    setStatusError("");
    fastPollRef.current = Boolean(
      next.install_progress?.active || next.login_session?.active
    );
    if (forceResetForm) {
      setEdits({});
      setWhitelistInput("");
    }
  }, []);

  useEffect(() => {
    if (!active || busyAction) return;
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();

    async function refresh() {
      try {
        const next = await v1Call<QqBridgeStatus>("GET", STATUS_ENDPOINT, undefined, {
          signal: controller.signal,
        });
        if (mounted) {
          applyStatus(next, false);
        }
      } catch (failure) {
        if (mounted && !(failure instanceof DOMException && failure.name === "AbortError")) {
          setStatusError(failure instanceof Error ? failure.message : String(failure));
        }
      } finally {
        if (mounted) {
          timer = setTimeout(() => void refresh(), fastPollRef.current ? 1000 : 3000);
        }
      }
    }

    void refresh();
    return () => {
      mounted = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, busyAction, applyStatus, groupsVersion]);

  function updateField<K extends keyof DraftForm>(key: K, value: DraftForm[K]) {
    setOverwriteTarget("");
    setEdits(prev => ({ ...prev, [key]: value }));
    setError("");
    setNotice("");
  }

  function showToast(msg: string, tone: "info" | "success" | "error" = "success") {
    if (tone === "error") {
      setError(msg);
      setNotice("");
    } else {
      setNotice(msg);
      setError("");
    }
    onNotify?.(msg, tone);
  }

  function parsePendingWhitelist(current: string[], rawInput: string): string[] {
    const extras = rawInput
      .split(/[\s,;，；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (extras.length === 0) return current;
    const merged = [...current];
    for (const qq of extras) {
      if (!/^\d{5,16}$/.test(qq)) {
        throw new Error(
          zh ? `QQ 号「${qq}」格式不正确（应为 5-16 位纯数字）` : `Invalid QQ number: ${qq}`
        );
      }
      if (!merged.includes(qq)) {
        merged.push(qq);
      }
    }
    return merged;
  }

  function handleAddWhitelistUser() {
    if (!form || !whitelistInput.trim()) return;
    try {
      const next = parsePendingWhitelist(form.allowed_users, whitelistInput);
      updateField("allowed_users", next);
      setWhitelistInput("");
      setError("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  function handleRemoveWhitelistUser(qq: string) {
    if (!form) return;
    updateField(
      "allowed_users",
      form.allowed_users.filter((u) => u !== qq)
    );
  }

  async function handleAddChatBinding() {
    const targetChatId = selectedBindableChatId;
    const qq = bindingQqInput.trim();
    if (!targetChatId) {
      setError(zh ? "请先选择一个对话" : "Choose a chat first");
      return;
    }
    if (!/^\d{5,16}$/.test(qq)) {
      setError(
        zh ? `QQ 号「${qq}」格式不正确（应为 5-16 位纯数字）` : `Invalid QQ number: ${qq}`
      );
      return;
    }
    if (busy || (bindingWarning && !window.confirm(bindingWarning))) return;
    setBusyAction("binding_save");
    setError("");
    setNotice("");
    try {
      const next = (await upsertQqChatBinding({
        qq_user: qq,
        chat_id: targetChatId,
        label: bindingLabelInput.trim() || undefined,
        expected_chat_id: priorBinding?.chat_id,
      })) as unknown as QqBridgeStatus;
      applyStatus(next, false);
      setBindingQqInput("");
      setBindingLabelInput("");
      showToast(
        zh ? `已将 QQ ${qq} 链接到选中的对话` : `Linked QQ ${qq} to the selected chat`,
        "success"
      );
    } catch (failure) {
      showToast(qqBindingError(failure, zh), "error");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggleChatBinding(
    binding: QqChatBindingView,
    patch: { sync_all_replies?: boolean; forward_approvals?: boolean }
  ) {
    setBusyAction("binding_save");
    setError("");
    try {
      const next = (await upsertQqChatBinding({
        qq_user: binding.qq_user,
        chat_id: binding.chat_id,
        expected_chat_id: binding.chat_id,
        ...patch,
      })) as unknown as QqBridgeStatus;
      applyStatus(next, false);
    } catch (failure) {
      showToast(qqBindingError(failure, zh), "error");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDeleteChatBinding(binding: QqChatBindingView) {
    setBusyAction("binding_delete");
    setError("");
    setNotice("");
    try {
      const next = (await deleteQqChatBinding(binding.qq_user, binding.chat_id)) as unknown as QqBridgeStatus;
      applyStatus(next, false);
      showToast(
        zh ? `已解除 QQ ${binding.qq_user} 的项目对话链接` : `Unlinked QQ ${binding.qq_user}`,
        "info"
      );
    } catch (failure) {
      showToast(qqBindingError(failure, zh), "error");
    } finally {
      setBusyAction(null);
    }
  }

  async function saveDraft(options?: {
    scope?: "general" | "all";
    regenerateSecrets?: boolean;
    silentToast?: boolean;
  }): Promise<QqBridgeStatus | null> {
    if (!form) return null;
    const scope = options?.scope || "all";
    const regenerateSecrets = Boolean(options?.regenerateSecrets);
    const mergedUsers = parsePendingWhitelist(form.allowed_users, whitelistInput);
    const payload: Record<string, unknown> = {
      allowed_users: mergedUsers,
    };

    if (scope === "all") {
      payload.qq_account = form.qq_account.trim();
      const sendRoots = form.send_roots_text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const listenPort = Number(form.listen_port);
      if (
        !/^\d+$/.test(form.listen_port) || !Number.isInteger(listenPort) ||
        (listenPort !== 0 && (listenPort < 1024 || listenPort > 65535))
      ) {
        throw new Error(
          zh ? "请输入 1024–65535 的整数端口，或用 0 自动分配。" : "Use port 1024–65535 or 0 for automatic assignment."
        );
      }
      payload.onebot_url = form.onebot_url.trim();
      payload.listen_port = listenPort;
      payload.napcat_dir = form.napcat_dir.trim();
      payload.send_roots = sendRoots;
      payload.auto_start = form.auto_start;
      payload.auto_launch_napcat = form.auto_launch_napcat;
      payload.forward_approvals = form.forward_approvals;
      payload.sync_all_replies = form.sync_all_replies;

      if (regenerateSecrets) {
        payload.regenerate_secrets = true;
      } else {
        if (form.onebot_token.trim()) {
          payload.onebot_token = form.onebot_token.trim();
        }
        if (form.event_secret.trim()) {
          payload.event_secret = form.event_secret.trim();
        }
      }
    }

    const next = await v1Call<QqBridgeStatus>("PUT", CONFIG_ENDPOINT, payload, {
      timeout: 20_000,
    });
    applyStatus(next);
    setWhitelistInput(current => current === whitelistInput ? "" : current);
    // Keep unsaved advanced edits and edits made while this save was in flight.
    setEdits(current => {
      const remaining = { ...current };
      for (const key of Object.keys(edits) as Array<keyof DraftForm>) {
        if ((scope === "all" || key === "allowed_users") && edits[key] === current[key]) delete remaining[key];
      }
      return remaining;
    });
    if (!options?.silentToast) {
      showToast(
        regenerateSecrets
          ? zh
            ? "已重置密钥；如需同步请点击「写入 NapCat 配置」"
            : "Secrets rotated; rewrite NapCat config to sync"
          : zh
            ? "设置已保存"
            : "Settings saved",
        "success"
      );
    }
    return next;
  }

  async function handleSave(scope: "general" | "all", regenerateSecrets = false) {
    setBusyAction(regenerateSecrets ? "regen" : "save");
    setError("");
    setNotice("");
    try {
      await saveDraft({ scope, regenerateSecrets });
    } catch (failure) {
      showToast(failure instanceof Error ? failure.message : String(failure), "error");
    } finally {
      setBusyAction(null);
    }
  }

  async function openExternalUrl(url: string) {
    if (hasDesktopBridge()) {
      await desktopBridge.openExternal(url);
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  async function handleBotLogin(fresh = false) {
    setBusyAction("login");
    setError("");
    setNotice("");
    try {
      if (generalDirty) {
        await saveDraft({ scope: "general", silentToast: true });
      }
      const next = await v1Call<QqBridgeStatus>(
        "POST",
        CONTROL_ENDPOINT,
        { action: "prepare_login", fresh },
        { timeout: 25_000 }
      );
      applyStatus(next, false);
      if (next.install_progress?.active) {
        setNotice(
          zh
            ? "首次使用正在自动下载 QQ 登录组件，完成后会自动弹出扫码二维码…"
            : "Downloading QQ login runtime for first-time setup..."
        );
      }
    } catch (failure) {
      showToast(failure instanceof Error ? failure.message : String(failure), "error");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRefreshQr() {
    setBusyAction("refresh_qr");
    setError("");
    try {
      const next = await v1Call<QqBridgeStatus>(
        "POST",
        CONTROL_ENDPOINT,
        { action: "refresh_qr" },
        { timeout: 15_000 }
      );
      applyStatus(next, false);
    } catch (failure) {
      showToast(failure instanceof Error ? failure.message : String(failure), "error");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCancelLogin() {
    setBusyAction("cancel_login");
    setError("");
    try {
      const next = await v1Call<QqBridgeStatus>(
        "POST",
        CONTROL_ENDPOINT,
        { action: "cancel_login" },
        { timeout: 10_000 }
      );
      applyStatus(next, false);
    } catch (failure) {
      showToast(failure instanceof Error ? failure.message : String(failure), "error");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleImportPath(targetPath: string, reviewed = false) {
    if (!reviewed && (advancedDirty || generalDirty)) {
      setDecision({
        title: zh ? "替换当前配置？" : "Replace the current configuration?",
        detail: zh ? "导入成功后会替换尚未保存的设置。" : "A successful import will replace your unsaved edits.",
        label: zh ? "继续导入" : "Continue import",
        action: () => void handleImportPath(targetPath, true),
      });
      return;
    }
    setBusyAction("import");
    setError("");
    setNotice("");
    try {
      const next = await v1Call<QqBridgeStatus>(
        "POST",
        IMPORT_ENDPOINT,
        { path: targetPath },
        { timeout: 25_000 }
      );
      applyStatus(next, true);
      showToast(
        zh
          ? `已从 ${next.imported_from || targetPath} 导入配置`
          : `Imported config from ${next.imported_from || targetPath}`,
        "success"
      );
    } catch (failure) {
      showToast(failure instanceof Error ? failure.message : String(failure), "error");
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePickImportFolder() {
    if (!hasDesktopBridge()) return;
    const picked = await desktopBridge.pickFolder();
    if (!picked.canceled && picked.path) {
      await handleImportPath(picked.path);
    }
  }

  async function handlePickImportFile() {
    if (!hasDesktopBridge()) return;
    const picked = await desktopBridge.pickFiles({
      title: zh ? "选择 OneBot 11 或桥接 JSON 配置文件" : "Select OneBot 11 / Bridge JSON Config",
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!picked.canceled && picked.files?.[0]?.path) {
      await handleImportPath(picked.files[0].path);
    }
  }

  async function handlePickNapcatFolder() {
    if (!hasDesktopBridge()) return;
    const picked = await desktopBridge.pickFolder();
    if (!picked.canceled && picked.path) {
      updateField("napcat_dir", picked.path);
    }
  }

  async function runControl(
    action:
      | "start"
      | "stop"
      | "check"
      | "start_napcat"
      | "send_test"
      | "retry_uncertain"
      | "clear_uncertain"
      | "generate_napcat_config",
    extra?: Record<string, unknown>
  ) {
    const usesSavedTarget = action === "generate_napcat_config" || action === "start_napcat";
    if (usesSavedTarget && (advancedDirty || !napcatTarget)) return;
    setBusyAction(action);
    setError("");
    setNotice("");
    try {
      if ((action === "start" || action === "send_test") && (generalDirty || (tab === "advanced" && advancedDirty))) {
        await saveDraft({ scope: tab === "advanced" ? "all" : "general", silentToast: true });
      }
      const next = await v1Call<QqBridgeStatus>(
        "POST",
        CONTROL_ENDPOINT,
        {
          action, ...extra,
          ...(usesSavedTarget && status?.checks_napcat_target
            ? { expected_napcat_target: napcatTarget } : {}),
        },
        { timeout: 25_000 }
      );
      applyStatus(next);
      setOverwriteTarget("");

      if (action === "start") {
        showToast(zh ? "QQ 桥接已开启" : "QQ bridge started", "success");
      } else if (action === "stop") {
        showToast(zh ? "QQ 桥接已暂停" : "QQ bridge paused", "info");
      } else if (action === "check") {
        if (next.probe?.reachable && next.probe?.online) {
          const who = next.probe.login_nickname
            ? `${next.probe.login_nickname} (${next.probe.login_user_id || ""})`
            : next.probe.login_user_id || "OK";
          showToast(zh ? `小号在线：${who}` : `Bot online: ${who}`, "success");
        } else if (next.probe?.reachable) {
          showToast(
            zh ? "已连接本地客户端，但小号尚未登录 QQ" : "Client reachable, waiting for QQ login",
            "info"
          );
        } else {
          showToast(
            zh ? "未检测到已登录的 QQ 小号，请先扫码登录或检查高级设置" : "Bot QQ is offline",
            "error"
          );
        }
      } else if (action === "start_napcat") {
        showToast(
          next.napcat_launch?.message || (next.transport === "native_sdk"
            ? (zh ? "已请求恢复本机 QQ 连接" : "Requested a native QQ reconnect")
            : (zh ? "已启动 NapCat" : "NapCat launched")),
          "success"
        );
      } else if (action === "send_test") {
        showToast(
          zh
            ? `测试消息已发送到白名单 QQ ${next.test_result?.user_id || ""}`
            : `Test message sent to QQ ${next.test_result?.user_id || ""}`,
          "success"
        );
      } else if (action === "retry_uncertain") {
        showToast(
          zh ? `已重新加入发送队列 (${next.retried ?? 0} 条)` : `Requeued ${next.retried ?? 0} item(s)`,
          "success"
        );
      } else if (action === "clear_uncertain") {
        showToast(zh ? "已忽略未确认记录" : "Dismissed uncertain item(s)", "info");
      } else if (action === "generate_napcat_config") {
        showToast(
          zh
            ? `已写入 NapCat 配置：${next.generated_config?.path || ""}`
            : `Wrote NapCat config: ${next.generated_config?.path || ""}`,
          "success"
        );
      }
    } catch (failure) {
      const msg = failure instanceof Error ? failure.message : String(failure);
      if (action === "generate_napcat_config" && msg.includes("已存在")) {
        setOverwriteTarget(targetKey);
      }
      showToast(msg, "error");
    } finally {
      setBusyAction(null);
    }
  }

  const running = Boolean(status?.running);
  const probe = status?.probe;
  const qqOnline = Boolean(probe?.reachable && probe?.online);
  const busy = Boolean(busyAction);
  const stateTone = busy
    ? "busy"
    : running && qqOnline
      ? "ready"
      : running
        ? "ready"
        : status?.ready
          ? "stopped"
          : "unavailable";

  const stateLabel = busy
    ? zh
      ? "处理中"
      : "Working"
    : running
      ? qqOnline
        ? zh
          ? "已连接"
          : "Connected"
        : zh
          ? "已开启 · 待扫码"
          : "Running · Sign in"
      : status?.ready
        ? zh
          ? "已暂停"
          : "Paused"
        : zh
          ? "待设置"
          : "Not set up";

  const install = status?.install_progress;
  const login = status?.login_session;
  const isInstalling = Boolean(install?.active);
  const isLoginInProgress = Boolean(login?.active);
  const downloadPct =
    install && install.total_bytes > 0
      ? Math.min(100, Math.round((install.downloaded_bytes / install.total_bytes) * 100))
      : 0;
  const loggedInUin =
    probe?.login_user_id || login?.uin || status?.config.qq_account || "";
  const loggedInNick = probe?.login_nickname || login?.nickname || "";

  const loginTone = qqOnline
    ? "mint"
    : isInstalling || isLoginInProgress || status?.onebot_port_listening
      ? "warn"
      : undefined;

  const loginBadgeText = qqOnline
    ? loggedInNick
      ? `${zh ? "已在线" : "Online"} · ${loggedInNick}`
      : `${zh ? "已在线" : "Online"}`
    : isInstalling
      ? zh
        ? "准备组件中"
        : "Installing"
      : login?.phase === "qrcode_scanned"
        ? zh
          ? "请在手机确认"
          : "Confirm on phone"
        : login?.phase === "waiting_qrcode"
          ? zh
            ? "请扫码登录"
            : "Scan QR"
          : isLoginInProgress
            ? zh
              ? "启动中"
              : "Starting"
            : zh
              ? "未登录"
              : "Offline";

  const uncertainItems = status?.uncertain_outgoing || [];
  const incomingItems = status?.recent_incoming || [];
  const outgoingItems = status?.recent_outgoing || [];
  const chatBindings = status?.chat_bindings || [];
  const bindableChats = status?.bindable_chats || [];
  const selectedBindableChatId =
    bindingChatId && bindableChats.some((c) => c.chat_id === bindingChatId)
      ? bindingChatId
      : "";
  const priorBinding = chatBindings.find((binding) => binding.qq_user === bindingQqInput.trim());
  const bindingWarning = qqRebindWarning(priorBinding, bindableChats.find((c) => c.chat_id === selectedBindableChatId), zh);
  const chatTitleById = new Map<string, string>();
  for (const b of chatBindings) {
    chatTitleById.set(b.chat_id, formatBindableChatOption(b, zh));
  }
  for (const c of bindableChats) {
    if (!chatTitleById.has(c.chat_id)) {
      chatTitleById.set(c.chat_id, formatBindableChatOption(c, zh));
    }
  }
  const canTestPrivate = Boolean(
    chatBindings.some((binding) => !binding.archived) ||
    (form && form.allowed_users.length > 0) ||
    whitelistInput.trim().length >= 5
  );
  const canStart = status?.ready || canTestPrivate;

  return (
    <div className="cy-cu-console">
      {active && decision && <WorkActionDialog decision={decision} close={() => setDecision(null)} />}
      {/* Compact Friendly Status Card */}
      <section
        className="cy-plugin-detail-section cy-cu-session-card"
        data-state={stateTone}
        aria-label={zh ? "QQ 远程总控状态" : "QQ Bridge Status"}
      >
        <div className="cy-cu-session-head">
          <div className="cy-cu-session-title-row">
            <span className="cy-cu-session-icon" aria-hidden="true">
              <IconChat size={16} />
            </span>
            <div className="cy-cu-session-heading">
              <h3 className="cy-cu-session-title">
                {zh ? "QQ 桥接" : "QQ Bridge"}
              </h3>
              <span className="cy-cu-session-sub">
                {developerMode
                  ? (zh ? "私聊连接总控，群聊使用独立分身" : "Private chats and independent group agents")
                  : (zh ? "通过 QQ 私聊连接总控，或将联系人链接到指定对话"
                    : "Connect QQ private chats to the Coordinator or link contacts to individual chats")}
              </span>
            </div>
          </div>
          <span className="cy-cu-status-pill" role="status" data-state={stateTone}>
            <span className="cy-cu-status-dot" aria-hidden="true" />
            <span>{stateLabel}</span>
          </span>
        </div>

        <div className="cy-qq-actions-row">
          {running ? (
            <button
              type="button"
              className="cy-btn cy-btn-sm cy-btn-warn-soft"
              disabled={busy}
              onClick={() => void runControl("stop")}
            >
              <IconStop size={12} />
              <span>{zh ? "暂停连接" : "Pause"}</span>
            </button>
          ) : (
            <button
              type="button"
              className="cy-btn cy-btn-sm cy-btn-primary"
              disabled={busy || !canStart}
              onClick={() => void runControl("start")}
            >
              <IconPlay size={12} />
              <span>{zh ? "开启连接" : "Connect"}</span>
            </button>
          )}

          {tab !== "groups" && (
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={busy || !canTestPrivate}
              onClick={() => void runControl("send_test")}
            >
              <IconSend size={12} />
              <span>{zh ? "发测试消息" : "Send Test"}</span>
            </button>
          )}
        </div>

        {uncertainItems.length > 0 && tab === "general" ? (
          <button
            type="button"
            className="cy-qq-banner is-warn cy-qq-banner-btn"
            onClick={() => setTab("advanced")}
          >
            <IconAlert size={13} />
            <span>
              {zh
                ? `有 ${uncertainItems.length} 条发送未确认的消息，点击前往高级设置查看或重试`
                : `${uncertainItems.length} uncertain message(s) — open Advanced to retry`}
            </span>
          </button>
        ) : null}

        {error || statusError ? (
          <div className="cy-qq-banner is-error" role="alert">
            <IconAlert size={13} />
            <span>{error || statusError}</span>
          </div>
        ) : null}

        {notice ? (
          <div className="cy-qq-banner is-success" role="status">
            <IconCheck size={13} />
            <span>{notice}</span>
          </div>
        ) : null}

        {status?.last_error && !error && !statusError ? (
          <div className="cy-qq-banner is-error">
            <IconAlert size={13} />
            <span>{status.last_error}</span>
          </div>
        ) : null}
      </section>

      <div className="cy-qq-tabs" data-groups={developerMode} role="tablist" aria-label={zh ? "设置分组" : "Settings Mode"}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "general"}
          className={cn("cy-qq-tab", tab === "general" && "is-active")}
          onClick={() => setTab("general")}
        >
          <span>{zh ? "一般设置" : "General"}</span>
        </button>
        {developerMode && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "groups"}
            className={cn("cy-qq-tab", tab === "groups" && "is-active")}
            onClick={() => setTab("groups")}
          >
            {zh ? "群聊分身" : "Group agents"}
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={tab === "advanced"}
          className={cn("cy-qq-tab", tab === "advanced" && "is-active")}
          onClick={() => setTab("advanced")}
        >
          <span>{zh ? "高级设置" : "Advanced"}</span>
          {advancedDirty && <span className="cy-status-dot" data-tone="warn" title={zh ? "有未保存的高级设置" : "Unsaved advanced settings"}/>}
          {uncertainItems.length > 0 ? (
            <span className="cy-qq-tab-badge">{uncertainItems.length}</span>
          ) : null}
        </button>
      </div>

      {developerMode && tab === "groups" && status && (
        <QqGroupAgents
          key={status.config.qq_account}
          active={active}
          account={status.config.qq_account}
          connected={running && status.config.enabled && qqOnline && probe?.login_user_id === status.config.qq_account}
          onLogin={() => setTab("general")}
          onRefresh={() => setGroupsVersion((n) => n + 1)}
        />
      )}

      {/* ================= GENERAL SETTINGS ================= */}
      {tab === "general" && form ? (
        <>
          {/* 1. Zero-Config Bot QQ Login Card */}
          <section className="cy-cu-subcard">
            <div className="cy-cu-subcard-head">
              <div className="cy-cu-subcard-title">
                <IconChat size={13} />
                <span>{zh ? "小号 QQ 登录" : "Bot QQ Login"}</span>
              </div>
              <span className="cy-tag" data-tone={loginTone}>
                {loginBadgeText}
              </span>
            </div>

            {qqOnline ? (
              <div className="cy-qq-account-card">
                <div className="cy-qq-account-meta">
                  <strong>
                    {loggedInNick || (zh ? "已登录 QQ 小号" : "Bot QQ Connected")}
                  </strong>
                  {loggedInUin ? (
                    <span className="cy-mono">QQ: {loggedInUin}</span>
                  ) : null}
                </div>
                <div className="cy-qq-actions-row">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={busy}
                    onClick={() => void runControl("check")}
                  >
                    <IconRefresh size={12} />
                    <span>{zh ? "刷新" : "Refresh"}</span>
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={busy}
                    onClick={() => void handleBotLogin(true)}
                  >
                    <span>{zh ? "切换小号" : "Switch"}</span>
                  </button>
                </div>
              </div>
            ) : isInstalling ? (
              <div className="cy-qq-progress-box">
                <div className="cy-qq-progress-head">
                  <span>{install?.message || (zh ? "正在准备 QQ 登录组件…" : "Preparing login runtime...")}</span>
                  <span className="cy-mono">
                    {install?.stage === "downloading" && install.total_bytes > 0
                      ? `${downloadPct}%`
                      : install?.stage === "extracting"
                        ? zh
                          ? "解压中"
                          : "Extracting"
                        : install?.stage === "verifying"
                          ? zh
                            ? "校验中"
                            : "Verifying"
                          : "…"}
                  </span>
                </div>
                <div className="cy-qq-progress-track">
                  <div
                    className={cn(
                      "cy-qq-progress-fill",
                      (!install?.total_bytes || install.stage !== "downloading") &&
                        "is-indeterminate"
                    )}
                    style={{
                      width:
                        install?.stage === "downloading" && install.total_bytes > 0
                          ? `${downloadPct}%`
                          : "42%",
                    }}
                  />
                </div>
                {install?.stage === "downloading" && install.total_bytes > 0 ? (
                  <span className="cy-cu-scope-hint cy-mono">
                    {formatMb(install.downloaded_bytes)} / {formatMb(install.total_bytes)}
                  </span>
                ) : null}
              </div>
            ) : isLoginInProgress ? (
              <div className="cy-qq-qr-box">
                {login?.qr_data_url ? (
                  <div className="cy-qq-qr-frame">
                    <img
                      src={login.qr_data_url}
                      alt={zh ? "QQ 登录二维码" : "QQ Login QR Code"}
                    />
                  </div>
                ) : (
                  <div className="cy-qq-qr-loading">
                    <span>
                      {login?.phase === "initializing"
                        ? zh
                          ? "正在完成登录并同步配置…"
                          : "Finishing sign-in..."
                        : zh
                          ? "正在获取登录二维码，请稍候几秒…"
                          : "Generating login QR code..."}
                    </span>
                  </div>
                )}

                <p className="cy-qq-qr-hint">
                  {login?.phase === "qrcode_scanned"
                    ? zh
                      ? "已扫码！请在手机 QQ 上点击「确认登录」"
                      : "QR scanned! Confirm login on your phone QQ."
                    : login?.qr_data_url
                      ? zh
                        ? "请用手机 QQ（专用小号）扫描上方二维码，登录成功后自动识别账号"
                        : "Scan with your dedicated bot QQ on mobile. Account is detected automatically."
                      : zh
                        ? "首次启动需要几秒初始化，二维码很快就会显示在这里"
                        : "First launch takes a few seconds to initialize."}
                </p>

                <div className="cy-qq-actions-row">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={busy}
                    onClick={() => void handleRefreshQr()}
                  >
                    <IconRefresh size={12} />
                    <span>{zh ? "刷新二维码" : "Refresh QR"}</span>
                  </button>
                  {status?.napcat_webui_url ? (
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      disabled={busy}
                      onClick={() => void openExternalUrl(status.napcat_webui_url!)}
                    >
                      <IconExternalLink size={12} />
                      <span>{zh ? "浏览器登录页" : "Browser Login"}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={busy}
                    onClick={() => void handleCancelLogin()}
                  >
                    <span>{zh ? "取消" : "Cancel"}</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                <p className="cy-cu-scope-hint">
                  {zh
                    ? "点击下方按钮扫码登录一个专用 QQ 小号，无需手动填写复杂参数；首次使用会自动下载登录组件。"
                    : "Click below to scan and sign in with a dedicated bot QQ account. First-time setup downloads components automatically."}
                </p>

                {login?.phase === "error" && login.error ? (
                  <div className="cy-qq-banner is-error">
                    <IconAlert size={13} />
                    <span>{login.error}</span>
                  </div>
                ) : null}

                <div className="cy-qq-actions-row">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm cy-btn-primary"
                    disabled={busy}
                    onClick={() => void handleBotLogin(false)}
                  >
                    <IconChat size={12} />
                    <span>{zh ? "扫码登录小号 QQ" : "Scan QR to Login Bot QQ"}</span>
                  </button>

                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={busy}
                    onClick={() => void runControl("check")}
                  >
                    <IconRefresh size={12} />
                    <span>{zh ? "刷新状态" : "Refresh"}</span>
                  </button>
                </div>
              </>
            )}
          </section>

          {/* 2. Allowed QQ Whitelist Card */}
          <section className="cy-cu-subcard">
            <div className="cy-cu-subcard-head">
              <div className="cy-cu-subcard-title">
                <IconUsers size={13} />
                <span>{zh ? "总控白名单 QQ 号（你的主号）" : "Coordinator Whitelist (Your QQ)"}</span>
              </div>
              <span className="cy-cu-scope-hint">
                {zh ? `已允许 ${form.allowed_users.length} 个` : `${form.allowed_users.length} allowed`}
              </span>
            </div>

            <p className="cy-cu-scope-hint">
              {zh
                ? "这里的 QQ 号直接连接总控，拥有总控对话与全局审批能力。若只希望联系人连接某个对话，请在下方添加对话链接。"
                : "QQ accounts listed here talk to the top Coordinator directly. To connect a contact to an individual chat, add a link below."}
            </p>

            {form.allowed_users.length > 0 ? (
              <div className="cy-qq-chip-list">
                {form.allowed_users.map((qq) => (
                  <span key={qq} className="cy-qq-chip cy-mono">
                    <span>{qq}</span>
                    <button
                      type="button"
                      className="cy-qq-chip-remove"
                      aria-label={zh ? `移除 ${qq}` : `Remove ${qq}`}
                      onClick={() => handleRemoveWhitelistUser(qq)}
                    >
                      <IconX size={11} />
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <div className="cy-qq-chip-empty">
                {zh ? "暂未添加白名单 QQ 号" : "No allowed QQ numbers yet"}
              </div>
            )}

            <div className="cy-qq-inline-input">
              <input
                type="text"
                className="cy-input"
                value={whitelistInput}
                placeholder={zh ? "输入你的 QQ 号，按回车添加" : "Enter your QQ number and press Enter"}
                onChange={(e) => { setWhitelistInput(e.target.value); setError(""); setNotice(""); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    handleAddWhitelistUser();
                  }
                }}
              />
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={busy || !whitelistInput.trim()}
                onClick={handleAddWhitelistUser}
              >
                <IconPlus size={12} />
                <span>{zh ? "添加" : "Add"}</span>
              </button>
            </div>

            <div className="cy-qq-general-save-row">
              {generalDirty ? (
                <span className="cy-tag" data-tone="warn">
                  {zh ? "有未保存更改" : "Unsaved changes"}
                </span>
              ) : (
                <span className="cy-cu-scope-hint">
                  {zh ? "保存后即可点击上方「开启连接」" : "Save, then click Connect above"}
                </span>
              )}
              <button
                type="button"
                className="cy-btn cy-btn-sm cy-btn-primary"
                disabled={busy}
                onClick={() => void handleSave("general", false)}
              >
                <IconCheck size={12} />
                <span>{zh ? "保存设置" : "Save"}</span>
              </button>
            </div>
          </section>

          {/* 3. QQ Chat Links Card */}
          <section className="cy-cu-subcard" aria-label={zh ? "对话 QQ 链接" : "QQ Chat Links"}>
            <div className="cy-cu-subcard-head">
              <div className="cy-cu-subcard-title">
                <IconChat size={13} />
                <span>{zh ? "对话 QQ 链接" : "QQ Chat Links"}</span>
              </div>
              <span className="cy-cu-scope-hint">
                {zh ? `已链接 ${chatBindings.length} 个` : `${chatBindings.length} linked`}
              </span>
            </div>

            <p className="cy-cu-scope-hint">
              {zh
                ? "每个联系人只能链接一个对话。链接后，私聊消息会进入所选对话。归档对话暂停同步。"
                : "Link each contact to one chat. Private messages go to the selected chat. Archived chats stop syncing."}
            </p>

            {chatBindings.length > 0 ? (
              <div className="cy-qq-binding-list">
                {chatBindings.map((b) => (
                  <div key={b.qq_user} className="cy-qq-binding-row">
                    <div className="cy-qq-binding-main">
                      <div className="cy-qq-binding-who">
                        <strong>{b.label?.trim() || (zh ? "已链接联系人" : "Linked Peer")}</strong>
                        <span className="cy-mono">{b.qq_user}</span>
                        <span className="cy-qq-binding-arrow" aria-hidden="true">→</span>
                        <span className="cy-tag" data-tone={b.is_manager ? "mint" : undefined}>
                          {formatBindableChatOption(b, zh)}
                        </span>
                      </div>
                    </div>
                    <div className="cy-qq-binding-foot">
                      <div className="cy-qq-binding-toggles">
                        <label className="cy-qq-mini-toggle">
                          <input
                            type="checkbox"
                            checked={b.sync_all_replies}
                            disabled={busy || b.archived}
                            onChange={(e) =>
                              void handleToggleChatBinding(b, {
                                sync_all_replies: e.target.checked,
                              })
                            }
                          />
                          <span>{zh ? "同步全部回复" : "Sync all replies"}</span>
                        </label>
                        <label className="cy-qq-mini-toggle">
                          <input
                            type="checkbox"
                            checked={b.forward_approvals}
                            disabled={busy || b.archived}
                            onChange={(e) =>
                              void handleToggleChatBinding(b, {
                                forward_approvals: e.target.checked,
                              })
                            }
                          />
                          <span>{zh ? "允许对方审批" : "Allow approvals"}</span>
                        </label>
                      </div>
                      <div className="cy-qq-binding-actions">
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm"
                          disabled={busy || b.archived}
                          title={zh ? "发测试消息给此联系人" : "Send test message"}
                          onClick={() =>
                            void runControl("send_test", {
                              user_id: b.qq_user,
                              chat_id: b.chat_id,
                            })
                          }
                        >
                          <IconSend size={11} />
                          <span>{zh ? "测试" : "Test"}</span>
                        </button>
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm"
                          disabled={busy}
                          onClick={() => void handleDeleteChatBinding(b)}
                        >
                          <IconX size={11} />
                          <span>{zh ? "解绑" : "Unlink"}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="cy-qq-chip-empty">
                {zh ? "暂未链接任何联系人" : "No QQ chat links yet"}
              </div>
            )}

            <div className="cy-qq-binding-add-grid">
              <select
                className="cy-input"
                aria-label={zh ? "选择对话" : "Select chat"}
                value={selectedBindableChatId}
                disabled={busy || bindableChats.length === 0}
                onChange={(e) => setBindingChatId(e.target.value)}
              >
                {bindableChats.length > 0 && <option value="">{zh ? "请选择目标对话" : "Choose the destination chat"}</option>}
                {bindableChats.length === 0 ? (
                  <option value="">
                    {zh ? "暂无可链接的对话，请先新建对话" : "No chats available"}
                  </option>
                ) : (
                  bindableChats.map((c) => (
                    <option key={c.chat_id} value={c.chat_id}>
                      {formatBindableChatOption(c, zh)}
                    </option>
                  ))
                )}
              </select>
              <input
                type="text"
                className="cy-input cy-mono"
                value={bindingQqInput}
                disabled={busy || bindableChats.length === 0}
                placeholder={zh ? "对方 QQ 号" : "Peer QQ number"}
                onChange={(e) => setBindingQqInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && !e.repeat) {
                    e.preventDefault();
                    void handleAddChatBinding();
                  }
                }}
              />
              <input
                type="text"
                className="cy-input"
                value={bindingLabelInput}
                disabled={busy || bindableChats.length === 0}
                placeholder={zh ? "备注（可选）" : "Label (optional)"}
                onChange={(e) => setBindingLabelInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && !e.repeat) {
                    e.preventDefault();
                    void handleAddChatBinding();
                  }
                }}
              />
              <button
                type="button"
                className="cy-btn cy-btn-sm cy-btn-primary"
                disabled={busy || !selectedBindableChatId || !bindingQqInput.trim()}
                onClick={() => void handleAddChatBinding()}
              >
                <IconPlus size={12} />
                <span>{bindingWarning ? (zh ? "改绑…" : "Move link…") : zh ? "添加链接" : "Add Link"}</span>
              </button>
            </div>
            {bindingWarning && <p className="cy-qq-chat-pop-banner is-error" role="alert">{bindingWarning}</p>}
          </section>
        </>
      ) : null}

      {/* ================= ADVANCED SETTINGS ================= */}
      {tab === "advanced" && form ? (
        <>
          {/* Uncertain Outgoing Queue */}
          {uncertainItems.length > 0 ? (
            <section className="cy-cu-subcard cy-qq-uncertain-card">
              <div className="cy-cu-subcard-head">
                <div className="cy-cu-subcard-title">
                  <IconAlert size={13} />
                  <span>
                    {zh
                      ? `未确认发送队列 (${uncertainItems.length})`
                      : `Uncertain Outgoing (${uncertainItems.length})`}
                  </span>
                </div>
                <div className="cy-cu-subcard-tools">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm cy-btn-primary"
                    disabled={busy}
                    onClick={() => void runControl("retry_uncertain")}
                  >
                    <IconRefresh size={12} />
                    <span>{zh ? "全部重试" : "Retry All"}</span>
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={busy}
                    onClick={() => void runControl("clear_uncertain")}
                  >
                    <span>{zh ? "全部忽略" : "Dismiss"}</span>
                  </button>
                </div>
              </div>
              <p className="cy-cu-scope-hint">
                {zh
                  ? "发送超时或连接中断的消息不会自动重发以防刷屏，确认 QQ 未收到后可手动重试。"
                  : "Uncertain sends are never auto-retried to avoid duplicates."}
              </p>
              <div className="cy-cu-activity-list">
                {uncertainItems.map((item) => (
                  <div key={item.id} className="cy-cu-activity-row is-error">
                    <div className="cy-cu-activity-main">
                      <span className="cy-cu-activity-action">
                        [{item.kind}] {item.qq_user}
                      </span>
                      <span className="cy-cu-activity-win" title={item.last_error || ""}>
                        {item.text_content || item.display_name || item.id} —{" "}
                        {item.last_error || (zh ? "发送未确认" : "Uncertain")}
                      </span>
                    </div>
                    <div className="cy-cu-activity-tags">
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={busy}
                        onClick={() =>
                          void runControl("retry_uncertain", { outgoing_id: item.id })
                        }
                      >
                        {zh ? "重试" : "Retry"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Protocol & NapCat Connection Settings */}
          <section className="cy-cu-subcard">
            <div className="cy-cu-subcard-head">
              <div className="cy-cu-subcard-title">
                <IconShield size={13} />
                <span>{zh ? "协议端与连接参数（OneBot 11）" : "OneBot 11 & NapCat"}</span>
              </div>
              <div className="cy-cu-subcard-tools">
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={busy}
                  onClick={() => void handlePickImportFolder()}
                >
                  <IconFolderOpen size={12} />
                  <span>{zh ? "导入目录" : "Import Dir"}</span>
                </button>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={busy}
                  onClick={() => void handlePickImportFile()}
                >
                  <IconFile size={12} />
                  <span>{zh ? "导入 JSON" : "JSON"}</span>
                </button>
              </div>
            </div>

            <div className="cy-qq-meta-row">
              <span className="cy-tag cy-mono" data-tone={running ? "mint" : undefined}>
                {status?.event_endpoint || "http://127.0.0.1:13002/events"}
              </span>
              <span
                className="cy-tag"
                data-tone={status?.onebot_port_listening ? "mint" : undefined}
              >
                {status?.onebot_port_listening
                  ? zh
                    ? "OneBot 端口在线"
                    : "OneBot port open"
                  : zh
                    ? "OneBot 未监听"
                    : "OneBot offline"}
              </span>
            </div>

            <div className="cy-qq-form-grid">
              <label className="cy-qq-field cy-qq-field-full">
                <span>{zh ? "小号 QQ 号（扫码登录后会自动填入）" : "Bot QQ Account (auto-filled on QR login)"}</span>
                <input
                  type="text"
                  className="cy-input cy-mono"
                  value={form.qq_account}
                  placeholder={zh ? "例如 100012345" : "e.g. 100012345"}
                  onChange={(e) => updateField("qq_account", e.target.value)}
                />
              </label>

              <div className="cy-qq-field cy-qq-field-full">
                <span>{zh ? "NapCat 运行目录（留空则使用内置自动下载组件）" : "NapCat Runtime Directory (optional override)"}</span>
                <div className="cy-qq-inline-input">
                  <input
                    type="text"
                    className="cy-input cy-mono"
                    value={form.napcat_dir}
                    placeholder={
                      zh ? "例如 C:\\Tools\\NapCat" : "e.g. C:\\Tools\\NapCat"
                    }
                    onChange={(e) => updateField("napcat_dir", e.target.value)}
                  />
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={busy}
                    title={zh ? "选择目录" : "Browse"}
                    onClick={() => void handlePickNapcatFolder()}
                  >
                    <IconFolderOpen size={12} />
                  </button>
                </div>
                <div className="cy-qq-actions-row">
                  <button
                    type="button"
                    className={cn(
                      "cy-btn cy-btn-sm",
                      confirmOverwriteNapcat ? "cy-btn-warn-soft" : ""
                    )}
                    disabled={busy || advancedDirty || missingPort || !form.napcat_dir.trim() || !form.qq_account.trim()}
                    onClick={(event) => {
                      if (event.detail <= 1) {
                        void runControl("generate_napcat_config", { overwrite: confirmOverwriteNapcat });
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
                    }}
                  >
                    <span>
                      {confirmOverwriteNapcat
                        ? zh
                          ? "确认覆盖 NapCat 配置"
                          : "Confirm Overwrite"
                        : zh
                          ? "写入 NapCat 配置"
                          : "Write NapCat Config"}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={busy || advancedDirty || (!nativeTransport && !form.napcat_dir.trim())}
                    onClick={() => void runControl("start_napcat")}
                  >
                    <IconTerminal size={12} />
                    <span>{nativeTransport
                      ? (zh ? "恢复本机 QQ 连接" : "Reconnect native QQ")
                      : (zh ? "启动 NapCat" : "Start NapCat")}</span>
                  </button>
                </div>
                {(advancedDirty || (missingPort && form.napcat_dir.trim())) && (
                  <span className="cy-cu-scope-hint" role="status">
                    {advancedDirty
                      ? (zh ? "请先保存高级设置，再写入配置或启动连接。" : "Save advanced settings before writing the config or starting a connection.")
                      : (zh ? "请先开启连接以获取自动端口，或保存固定端口后再写入配置。" : "Connect first to assign a port, or save a fixed port before writing the config.")}
                  </span>
                )}
              </div>

              <label className="cy-qq-field">
                <span>{zh ? "OneBot 11 地址（仅本机）" : "OneBot 11 URL"}</span>
                <input
                  type="text"
                  className="cy-input cy-mono"
                  value={form.onebot_url}
                  placeholder="http://127.0.0.1:13001"
                  onChange={(e) => updateField("onebot_url", e.target.value)}
                />
              </label>

              <label className="cy-qq-field">
                <span>{zh ? "本地事件监听端口（0 为自动）" : "Event port (0 for auto)"}</span>
                <input
                  type="number"
                  className="cy-input cy-mono"
                  value={form.listen_port}
                  min={0}
                  max={65535}
                  onChange={(e) => updateField("listen_port", e.target.value)}
                />
              </label>

              <label className="cy-qq-field">
                <span>
                  <span>OneBot Token</span>
                  {status?.config.has_onebot_token ? (
                    <em className="cy-qq-secret-tag">{zh ? "已加密" : "Stored"}</em>
                  ) : null}
                </span>
                <input
                  type="password"
                  className="cy-input cy-mono"
                  value={form.onebot_token}
                  placeholder={
                    status?.config.has_onebot_token
                      ? zh
                        ? "留空保持不变"
                        : "Leave blank to keep"
                      : zh
                        ? "留空自动生成"
                        : "Auto-generated"
                  }
                  onChange={(e) => updateField("onebot_token", e.target.value)}
                />
              </label>

              <label className="cy-qq-field">
                <span>
                  <span>{zh ? "事件签名密钥" : "Event Secret"}</span>
                  {status?.config.has_event_secret ? (
                    <em className="cy-qq-secret-tag">{zh ? "已加密" : "Stored"}</em>
                  ) : null}
                </span>
                <input
                  type="password"
                  className="cy-input cy-mono"
                  value={form.event_secret}
                  placeholder={
                    status?.config.has_event_secret
                      ? zh
                        ? "留空保持不变"
                        : "Leave blank to keep"
                      : zh
                        ? "留空自动生成"
                        : "Auto-generated"
                  }
                  onChange={(e) => updateField("event_secret", e.target.value)}
                />
              </label>

              <label className="cy-qq-field cy-qq-field-full">
                <span>
                  {zh
                    ? "额外允许发回 QQ 的本地目录（每行一个绝对路径）"
                    : "Extra Allowed Outbound Roots (one per line)"}
                </span>
                <textarea
                  className="cy-input cy-mono cy-qq-textarea"
                  rows={2}
                  value={form.send_roots_text}
                  placeholder={
                    zh
                      ? "例如 C:\\Users\\you\\Documents\\Reports"
                      : "e.g. C:\\Users\\you\\Documents\\Reports"
                  }
                  onChange={(e) => updateField("send_roots_text", e.target.value)}
                />
              </label>
            </div>

            <div className="cy-qq-toggles">
              <label className="cy-cu-policy-toggle">
                <input
                  type="checkbox"
                  checked={form.auto_start}
                  onChange={(e) => updateField("auto_start", e.target.checked)}
                />
                <span className="cy-cu-policy-copy">
                  <strong>{zh ? "随 Subwake 自动开启连接" : "Auto-start with Subwake"}</strong>
                  <span>
                    {zh
                      ? "打开 Subwake 时自动监听本地事件端口。"
                      : "Bind the local event listener automatically on startup."}
                  </span>
                </span>
              </label>

              <label className="cy-cu-policy-toggle">
                <input
                  type="checkbox"
                  checked={form.auto_launch_napcat}
                  onChange={(e) => updateField("auto_launch_napcat", e.target.checked)}
                />
                <span className="cy-cu-policy-copy">
                  <strong>{zh ? "开启连接时自动拉起 NapCat" : "Auto-launch NapCat"}</strong>
                  <span>
                    {zh
                      ? "若本地端口未在线，自动在后台启动 NapCat。"
                      : "Start NapCat in background when the OneBot port is closed."}
                  </span>
                </span>
              </label>

              <label className="cy-cu-policy-toggle">
                <input
                  type="checkbox"
                  checked={form.forward_approvals}
                  onChange={(e) => updateField("forward_approvals", e.target.checked)}
                />
                <span className="cy-cu-policy-copy">
                  <strong>{zh ? "转发审批与询问卡片到 QQ" : "Forward approvals to QQ"}</strong>
                  <span>
                    {zh
                      ? "在 QQ 回复「同意 / 拒绝」或答案即可远程拍板。"
                      : "Approve or answer pending prompts directly from QQ."}
                  </span>
                </span>
              </label>

              <label className="cy-cu-policy-toggle">
                <input
                  type="checkbox"
                  checked={form.sync_all_replies}
                  onChange={(e) => updateField("sync_all_replies", e.target.checked)}
                />
                <span className="cy-cu-policy-copy">
                  <strong>{zh ? "同步顶层总控全部回复到 QQ" : "Mirror all Coordinator replies"}</strong>
                  <span>
                    {zh
                      ? "关闭后仅转发由 QQ 发起的对话与后台定时/派工汇报。"
                      : "When off, only QQ-initiated runs and async wakeups are sent."}
                  </span>
                </span>
              </label>
            </div>

            <div className="cy-qq-form-footer">
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={busy}
                onClick={() => setDecision({
                  title: zh ? "重置连接密钥？" : "Rotate connection secrets?",
                  detail: zh ? "将保存当前设置并替换两个密钥。更新本地客户端配置后才能重新连接。"
                    : "This saves your settings and replaces both secrets. Update the local client configuration before reconnecting.",
                  label: zh ? "重置密钥" : "Rotate secrets",
                  action: () => void handleSave("all", true),
                })}
              >
                <IconRefresh size={12} />
                <span>{zh ? "重置随机密钥" : "Rotate Secrets"}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-sm cy-btn-primary"
                disabled={busy}
                onClick={() => void handleSave("all", false)}
              >
                <IconCheck size={12} />
                <span>{zh ? "保存高级设置" : "Save Advanced"}</span>
              </button>
            </div>

            {status?.outbox_dir ? (
              <p className="cy-cu-scope-hint cy-mono">
                {zh ? "默认外发目录：" : "Outbox: "}
                {status.outbox_dir}
              </p>
            ) : null}
          </section>

          {/* Recent Activity Log */}
          <section className="cy-cu-subcard">
            <div className="cy-cu-subcard-head">
              <div className="cy-cu-subcard-title">
                <IconActivity size={13} />
                <span>{zh ? "近期收发记录" : "Recent Activity"}</span>
              </div>
              <div className="cy-cu-subcard-tools">
                <button
                  type="button"
                  className={cn("cy-btn cy-btn-sm", logTab === "incoming" ? "cy-btn-primary" : "")}
                  onClick={() => setLogTab("incoming")}
                >
                  <span>
                    {zh ? `收到 (${incomingItems.length})` : `In (${incomingItems.length})`}
                  </span>
                </button>
                <button
                  type="button"
                  className={cn("cy-btn cy-btn-sm", logTab === "outgoing" ? "cy-btn-primary" : "")}
                  onClick={() => setLogTab("outgoing")}
                >
                  <span>
                    {zh ? `发出 (${outgoingItems.length})` : `Out (${outgoingItems.length})`}
                  </span>
                </button>
              </div>
            </div>

            {logTab === "incoming" ? (
              incomingItems.length === 0 ? (
                <div className="cy-cu-empty">
                  {zh ? "还没有收到 QQ 消息。" : "No incoming QQ messages yet."}
                </div>
              ) : (
                <div className="cy-cu-activity-list">
                  {incomingItems.slice(0, 12).map((item) => (
                    <div
                      key={item.dedup_key}
                      className={cn(
                        "cy-cu-activity-row",
                        item.status === "failed" ? "is-error" : ""
                      )}
                    >
                      <div className="cy-cu-activity-main">
                        <span className="cy-cu-activity-action">{item.qq_user}</span>
                        <span
                          className="cy-cu-activity-win"
                          title={item.error || item.text_preview}
                        >
                          {item.text_preview}
                        </span>
                      </div>
                      <div className="cy-cu-activity-tags">
                        {item.target_chat_id && item.target_chat_id !== "top" ? (
                          <span className="cy-tag" title={item.target_chat_id}>
                            {chatTitleById.get(item.target_chat_id) || (zh ? "项目对话" : "Project")}
                          </span>
                        ) : null}
                        <span
                          className="cy-tag"
                          data-tone={item.status === "failed" ? "error" : "mint"}
                        >
                          {item.action}
                        </span>
                        <span className="cy-cu-scope-hint cy-mono">
                          {formatShortTime(item.created_at)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : outgoingItems.length === 0 ? (
              <div className="cy-cu-empty">
                {zh ? "还没有发送到 QQ 的回复记录。" : "No outgoing QQ messages yet."}
              </div>
            ) : (
              <div className="cy-cu-activity-list">
                {outgoingItems.slice(0, 12).map((item) => (
                  <div
                    key={item.id}
                    className={cn(
                      "cy-cu-activity-row",
                      item.status === "uncertain" ? "is-error" : ""
                    )}
                  >
                    <div className="cy-cu-activity-main">
                      <span className="cy-cu-activity-action">
                        [{item.kind}] {item.qq_user}
                      </span>
                      <span
                        className="cy-cu-activity-win"
                        title={item.last_error || item.text_content || item.display_name || ""}
                      >
                        {item.text_content || item.display_name || item.id}
                      </span>
                    </div>
                    <div className="cy-cu-activity-tags">
                      {item.target_chat_id && item.target_chat_id !== "top" ? (
                        <span className="cy-tag" title={item.target_chat_id}>
                          {chatTitleById.get(item.target_chat_id) || (zh ? "项目对话" : "Project")}
                        </span>
                      ) : null}
                      <span
                        className="cy-tag"
                        data-tone={
                          item.status === "sent"
                            ? "mint"
                            : item.status === "uncertain"
                              ? "error"
                              : "warn"
                        }
                      >
                        {item.status}
                      </span>
                      <span className="cy-cu-scope-hint cy-mono">
                        {formatShortTime(item.updated_at)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
