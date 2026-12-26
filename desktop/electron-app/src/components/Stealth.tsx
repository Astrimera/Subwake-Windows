import { useEffect, useMemo, useRef, useState } from "react";
import { v1Api } from "../lib/v1Client";
import { cn } from "../lib/format";
import { CustomSelect, type CustomSelectOption } from "./CustomSelect";
import { IconAlert, IconCheck, IconEye, IconEyeOff, IconHistory, IconPlug, IconRefresh } from "./Icons";
import type { V1ChatSettings, V1Model } from "../types/protocol";
import "../styles/stealth.css";

export const STEALTH_PLUGIN_ID = "stealth-overlay";

const MODEL_KEY = "subwake-stealth-model";
const CHAT_KEY = "subwake-stealth-quick-chat";
const PROTECT_KEY = "subwake-stealth-content-protection";
const FADE_KEY = "subwake-stealth-fade-ms";

const FADE_OPTIONS = [
  { value: 5000, label: "5 秒" },
  { value: 8000, label: "8 秒" },
  { value: 15000, label: "15 秒" },
  { value: 0, label: "手动关闭" },
] as const;

type StealthMessagePayload = { id: string; text: string; files: string[] };

export type StealthPluginState = {
  connected: boolean;
  enabled?: boolean;
  hidden?: boolean;
  hideShortcut?: string;
  showShortcut?: string;
  hideShortcutRegistered?: boolean;
  showShortcutRegistered?: boolean;
  hasLastResult?: boolean;
  contentProtection?: boolean;
  fadeMs?: number;
};

export type DesktopPluginDescriptor = {
  id: string;
  name: string;
  version: string;
  description: string;
  category: string;
  shortcut?: string;
  capabilities?: string[];
  connected: boolean;
  state?: StealthPluginState;
};

declare global {
  interface Window {
    desktopPlugins?: {
      list(): Promise<DesktopPluginDescriptor[]>;
      connect(id: string, config?: Record<string, unknown>): Promise<DesktopPluginDescriptor>;
      disconnect(id: string): Promise<DesktopPluginDescriptor>;
      invoke(id: string, action: string, args?: unknown): Promise<unknown>;
      onEvent(id: string, listener: (event: string, payload: unknown) => void): () => void;
    };
  }
}

function readStoredProtection(): boolean {
  const raw = localStorage.getItem(PROTECT_KEY);
  return raw === null ? true : raw !== "false";
}

function readStoredFadeMs(): number {
  const raw = localStorage.getItem(FADE_KEY);
  if (raw === null) return 5000;
  const parsed = Number(raw);
  if (parsed === 0 || parsed === 5000 || parsed === 8000 || parsed === 15000) return parsed;
  return 5000;
}

export function readStealthPluginConfig(): { contentProtection: boolean; fadeMs: number } {
  return {
    contentProtection: readStoredProtection(),
    fadeMs: readStoredFadeMs(),
  };
}

function normalizeStealthState(raw: unknown): StealthPluginState {
  const rec = (raw && typeof raw === "object" ? raw : {}) as Partial<StealthPluginState>;
  return {
    connected: Boolean(rec.connected),
    enabled: Boolean(rec.enabled),
    hidden: Boolean(rec.hidden),
    hideShortcut: rec.hideShortcut || "Ctrl+Alt+H",
    showShortcut: rec.showShortcut || "Ctrl+Alt+S",
    hideShortcutRegistered: rec.hideShortcutRegistered,
    showShortcutRegistered: rec.showShortcutRegistered,
    hasLastResult: Boolean(rec.hasLastResult),
    contentProtection: rec.contentProtection,
    fadeMs: rec.fadeMs,
  };
}

export function StealthPluginPanel({
  models = [],
  plugin,
  onSyncPlugin,
  onNotify,
}: {
  models?: V1Model[];
  plugin?: DesktopPluginDescriptor | null;
  onSyncPlugin?: (next: DesktopPluginDescriptor) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [state, setState] = useState<StealthPluginState>(() =>
    normalizeStealthState(plugin?.state ?? { connected: Boolean(plugin?.connected) })
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [resetDone, setResetDone] = useState(false);
  const [model, setModel] = useState(() => localStorage.getItem(MODEL_KEY) || "");
  const [contentProtection, setContentProtection] = useState(readStoredProtection);
  const [fadeMs, setFadeMs] = useState(readStoredFadeMs);

  useEffect(() => {
    if (plugin) {
      setState(normalizeStealthState(plugin.state ?? { connected: plugin.connected }));
    }
  }, [plugin]);

  useEffect(() => {
    return window.desktopPlugins?.onEvent(STEALTH_PLUGIN_ID, (event, payload) => {
      if (event === "state") {
        setState(normalizeStealthState(payload));
      }
    });
  }, []);

  const modelOptions = useMemo<CustomSelectOption[]>(() => {
    const opts: CustomSelectOption[] = [
      { value: "", label: "跟随快速对话默认模型", description: "自动沿用当前快速对话设置" },
    ];
    if (model && !models.some((item) => item.id === model)) {
      opts.push({ value: model, label: "已选模型不可用", description: model, disabled: true });
    }
    for (const item of models) {
      opts.push({
        value: item.id,
        label: item.spec.name,
        description: item.spec.model,
      });
    }
    return opts;
  }, [model, models]);

  const statusTone = state.connected ? (state.hidden ? "hidden" : "active") : "idle";
  const statusLabel = state.connected
    ? state.hidden
      ? "已连接 · 已隐藏"
      : "已连接 · 使用中"
    : "未连接";

  async function handleConnectToggle() {
    if (busy) return;
    setBusy(true);
    try {
      if (!window.desktopPlugins) throw new Error("仅桌面端可用");
      const updated = state.connected
        ? await window.desktopPlugins.disconnect(STEALTH_PLUGIN_ID)
        : await window.desktopPlugins.connect(STEALTH_PLUGIN_ID, {
            contentProtection,
            fadeMs,
          });
      setState(normalizeStealthState(updated.state ?? { connected: updated.connected }));
      onSyncPlugin?.(updated);
      setError("");
      onNotify?.(
        updated.connected ? "隐秘使用插件已连接，浮窗已就绪" : "隐秘使用插件已断开",
        "success"
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleShowOverlay() {
    if (!state.connected) return;
    try {
      const next = await window.desktopPlugins?.invoke(STEALTH_PLUGIN_ID, "show");
      if (next) setState(normalizeStealthState(next));
    } catch {
      // Ignore
    }
  }

  async function handleToggleProtection() {
    const next = !contentProtection;
    setContentProtection(next);
    localStorage.setItem(PROTECT_KEY, String(next));
    if (state.connected) {
      try {
        const updated = await window.desktopPlugins?.invoke(STEALTH_PLUGIN_ID, "configure", {
          contentProtection: next,
        });
        if (updated) setState(normalizeStealthState(updated));
      } catch {
        // Already persisted locally
      }
    }
  }

  async function handleChangeFadeMs(next: number) {
    setFadeMs(next);
    localStorage.setItem(FADE_KEY, String(next));
    if (state.connected) {
      try {
        const updated = await window.desktopPlugins?.invoke(STEALTH_PLUGIN_ID, "configure", {
          fadeMs: next,
        });
        if (updated) setState(normalizeStealthState(updated));
      } catch {
        // Already persisted locally
      }
    }
  }

  function handleChangeModel(value: string) {
    setModel(value);
    if (value) localStorage.setItem(MODEL_KEY, value);
    else localStorage.removeItem(MODEL_KEY);
  }

  function handleResetChat() {
    localStorage.removeItem(CHAT_KEY);
    setResetDone(true);
    window.setTimeout(() => setResetDone(false), 1800);
  }

  async function handleReplay() {
    if (!state.connected) return;
    try {
      await window.desktopPlugins?.invoke(STEALTH_PLUGIN_ID, "replay");
    } catch {
      // Ignore
    }
  }

  const hideShortcutParts = (state.hideShortcut || "Ctrl+Alt+H").split("+");
  const showShortcutParts = (state.showShortcut || "Ctrl+Alt+S").split("+");

  return (
    <div className="cy-stealth-panel">
      {/* Connection Hero Strip */}
      <div className="cy-stealth-connect-box" data-state={statusTone}>
        <div className="cy-stealth-connect-info">
          <div className="cy-stealth-connect-head">
            <span className="cy-stealth-status" data-state={statusTone} aria-live="polite">
              <span className="cy-stealth-status-dot" aria-hidden="true" />
              <span>{statusLabel}</span>
            </span>
          </div>
          <p className="cy-stealth-connect-desc">
            {state.connected
              ? state.hidden
                ? "插件已连接并在后台待命，按快捷键或点击恢复即可重新唤出浮窗。"
                : "右下角极简输入框与左下角回复浮窗已就绪，拖拽文件或直接输入即可对话。"
              : "连接后立即在屏幕角落唤出隐秘浮窗，无需额外配置，断开后完全释放系统资源。"}
          </p>
        </div>

        <div className="cy-stealth-connect-actions">
          {state.connected && state.hidden && (
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => void handleShowOverlay()}
            >
              <IconEye size={13} />
              <span>恢复显示</span>
            </button>
          )}
          <button
            type="button"
            className={cn(
              "cy-btn cy-btn-sm",
              state.connected ? "" : "cy-btn-mint"
            )}
            disabled={busy}
            onClick={() => void handleConnectToggle()}
          >
            {state.connected ? <IconEyeOff size={13} /> : <IconPlug size={13} />}
            <span>{state.connected ? "断开连接" : "一键连接"}</span>
          </button>
        </div>
      </div>

      {/* Plugin Configuration Rows */}
      <div className="cy-setting-list cy-stealth-panel-list">
        <div className="cy-setting-row">
          <div className="cy-setting-info">
            <span className="cy-setting-label">默认模型</span>
            <span className="cy-setting-desc">
              指定隐秘小窗专用模型，留空则跟随快速对话默认模型。
            </span>
          </div>
          <div className="cy-setting-control">
            <CustomSelect
              value={model}
              options={modelOptions}
              onChange={handleChangeModel}
              ariaLabel="隐秘使用默认模型"
              placeholder="跟随快速对话默认模型"
            />
          </div>
        </div>

        <div className="cy-setting-row">
          <div className="cy-setting-info">
            <span className="cy-setting-label">防截屏与录屏保护</span>
            <span className="cy-setting-desc" id="cy-stealth-protect-desc">
              对系统截屏、录屏及会议屏幕共享隐藏浮窗内容。
            </span>
          </div>
          <button
            type="button"
            className="cy-switch"
            role="switch"
            aria-label="防截屏与录屏保护"
            aria-describedby="cy-stealth-protect-desc"
            aria-checked={contentProtection}
            onClick={() => void handleToggleProtection()}
          >
            <span className="cy-switch-thumb" />
          </button>
        </div>

        <div className="cy-setting-row">
          <div className="cy-setting-info">
            <span className="cy-setting-label">回复停留时长</span>
            <span className="cy-setting-desc">
              鼠标移出左下角回复窗后自动淡出的时间，悬停时暂停计时。
            </span>
          </div>
          <div className="cy-settings-segmented" role="radiogroup" aria-label="回复停留时长">
            {FADE_OPTIONS.map((opt) => {
              const active = fadeMs === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={cn("cy-settings-seg-btn", active && "is-active")}
                  onClick={() => void handleChangeFadeMs(opt.value)}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Shortcuts & Session Utility Footer */}
      <div className="cy-stealth-footer">
        <div className="cy-stealth-shortcuts">
          <span className="cy-stealth-shortcut-item">
            <span>一键隐藏全部</span>
            <span className="cy-kbd-group">
              {hideShortcutParts.map((key, idx) => (
                <span key={key} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  {idx > 0 && <span className="cy-kbd-plus">+</span>}
                  <kbd className="cy-kbd">{key}</kbd>
                </span>
              ))}
            </span>
          </span>
          <span className="cy-stealth-shortcut-item">
            <span>一键显示聊天框</span>
            <span className="cy-kbd-group">
              {showShortcutParts.map((key, idx) => (
                <span key={key} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  {idx > 0 && <span className="cy-kbd-plus">+</span>}
                  <kbd className="cy-kbd">{key}</kbd>
                </span>
              ))}
            </span>
          </span>
        </div>

        <div className="cy-stealth-actions">
          {state.connected && state.hasLastResult && (
            <button type="button" className="cy-btn cy-btn-sm" onClick={() => void handleReplay()}>
              <IconHistory size={13} />
              <span>重显上次回复</span>
            </button>
          )}
          <button type="button" className="cy-btn cy-btn-sm" onClick={handleResetChat}>
            {resetDone ? <IconCheck size={13} /> : <IconRefresh size={13} />}
            <span>{resetDone ? "已重置对话" : "新建独立对话"}</span>
          </button>
        </div>
      </div>

      {error ? (
        <div className="cy-update-callout" data-tone="error" role="alert" style={{ marginTop: 12 }}>
          <IconAlert size={14} className="cy-update-callout-icon" />
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  );
}

export function StealthRunner({
  settings,
  resolveModel,
}: {
  settings: V1ChatSettings;
  resolveModel: (reference: string | null | undefined) => Promise<V1Model>;
}) {
  const latest = useRef({ settings, resolveModel });
  latest.current = { settings, resolveModel };
  const queue = useRef<Promise<void>>(Promise.resolve());

  useEffect(
    () =>
      window.desktopPlugins?.onEvent(STEALTH_PLUGIN_ID, (event, rawPayload) => {
        if (event !== "message" || !rawPayload || typeof rawPayload !== "object") return;
        const payload = rawPayload as StealthMessagePayload;
        queue.current = queue.current
          .catch(() => {})
          .then(async () => {
            try {
              const { settings, resolveModel } = latest.current;
              const model = await resolveModel(
                localStorage.getItem(MODEL_KEY) || settings.model_id
              );
              const quickSettings = {
                ...settings,
                role_id: null,
                agent_mode: "default" as const,
                acp_worker_id: null,
                model_id: model.id,
                effort:
                  settings.effort && model.spec.efforts.includes(settings.effort)
                    ? settings.effort
                    : null,
              };

              let chatId = localStorage.getItem(CHAT_KEY);
              let chat: Awaited<ReturnType<typeof v1Api.createChat>> | null = null;
              if (chatId) {
                try {
                  chat = await v1Api.getChat(chatId);
                } catch {
                  localStorage.removeItem(CHAT_KEY);
                  chatId = null;
                }
              }
              if (!chat) {
                chat = await v1Api.createChat({
                  title: "隐秘小窗",
                  mode: "quick",
                  settings: quickSettings,
                });
                localStorage.setItem(CHAT_KEY, chat.id);
              }

              const files: string[] = [];
              for (const file of payload.files || []) {
                files.push((await v1Api.uploadLocalFile(chat.id, file)).id);
              }
              const run = await v1Api.submitRun(chat.id, {
                request_id: crypto.randomUUID(),
                input: { text: payload.text, files },
                model_id: model.id,
                effort: quickSettings.effort,
              });

              let state = run;
              const startedAt = Date.now();
              const maxWaitMs = 5 * 60 * 1000;
              let pollCount = 0;
              while (["queued", "running", "waiting_workers"].includes(state.state)) {
                if (Date.now() - startedAt > maxWaitMs) {
                  throw new Error("响应超时，请稍后重试");
                }
                const delay = pollCount < 5 ? 600 : 1000;
                pollCount += 1;
                await new Promise((resolve) => setTimeout(resolve, delay));
                state = await v1Api.getRun(run.id);
              }

              const { messages } = await v1Api.getChatMessages(chat.id, { limit: 200 });
              const answer = messages
                .filter((m) => m.run_id === run.id && m.item.type === "assistant")
                .map((m) => (m.item.type === "assistant" ? m.item.text : ""))
                .filter(Boolean)
                .join("\n\n");

              await window.desktopPlugins?.invoke(STEALTH_PLUGIN_ID, "result", {
                id: payload.id,
                text:
                  answer ||
                  (state.error ? `运行失败：${state.error}` : `运行状态：${state.state}`),
              });
            } catch (err) {
              await window.desktopPlugins?.invoke(STEALTH_PLUGIN_ID, "result", {
                id: payload.id,
                text: `发送失败：${err instanceof Error ? err.message : String(err)}`,
              });
            }
          });
      }),
    []
  );

  return null;
}
