import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "../../i18n";
import { v1Call } from "../../lib/v1Client";
import { cn } from "../../lib/format";
import {
  IconActivity,
  IconAlert,
  IconCheck,
  IconEye,
  IconMonitor,
  IconPause,
  IconPin,
  IconPlay,
  IconRefresh,
  IconSearch,
  IconShield,
  IconStop,
  IconX,
} from "../Icons";

const SESSION_ENDPOINT = "/extensions/computer-use-ultra/session";
const WINDOWS_ENDPOINT = "/extensions/computer-use-ultra/windows";
const PREVIEW_ENDPOINT = "/extensions/computer-use-ultra/preview";

interface ActionRecord {
  timestamp: number;
  session: "background" | "foreground";
  action: string;
  window_id?: string | null;
  window_title?: string | null;
  method?: string | null;
  ok: boolean;
  error?: string | null;
}

interface SessionStatus {
  state: "ready" | "stopped" | "busy";
  available: boolean;
  mode?: string;
  paused?: boolean;
  restricted?: boolean;
  allow_foreground_fallback?: boolean;
  allowed_window_ids?: string[];
  recent_actions?: ActionRecord[];
}

interface HostWindow {
  window_id: string;
  title: string;
  app?: string | null;
  executable?: string | null;
  class_name?: string | null;
  process_id: number;
  minimized: boolean;
  is_foreground?: boolean;
  elevated?: boolean;
  uipi_blocked?: boolean;
  on_current_desktop?: boolean | null;
  desktop_id?: string | null;
  allowed?: boolean;
  pinned?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

interface WindowsResponse {
  ok?: boolean;
  windows?: HostWindow[];
  restricted?: boolean;
  allowed_window_ids?: string[];
}

interface PreviewState {
  windowId: string;
  title: string;
  method: string;
  width: number;
  height: number;
  dataUrl: string;
}

function formatMethodLabel(method: string | null | undefined, zh: boolean): string {
  if (!method) return zh ? "后台" : "Background";
  if (method.startsWith("uia_")) return zh ? "UIA 直调" : "UIA Direct";
  if (method === "background_blocked_modifier_chord") return zh ? "需前台快捷键" : "Needs FG Chord";
  if (method === "background_message") return zh ? "后台消息" : "BG Message";
  if (method === "batch_background") return zh ? "后台批处理" : "BG Batch";
  if (method === "batch_foreground") return zh ? "前台批处理" : "FG Batch";
  if (method.startsWith("foreground_")) return zh ? "前台归位" : "FG Guarded";
  if (method === "windows_graphics_capture") return "WGC";
  if (method === "print_window") return "PrintWindow";
  if (method.startsWith("desktop_bitblt")) return zh ? "整屏截图" : "Desktop";
  if (method.startsWith("window_")) return zh ? "窗口管理" : "Window";
  if (method.startsWith("launch_")) return zh ? "启动应用" : "Launch";
  return method;
}

function formatActionLabel(action: string, zh: boolean): string {
  const map: Record<string, [string, string]> = {
    window_state: ["截窗观察", "Observe window"],
    find_elements: ["检索控件", "Find elements"],
    desktop_state: ["桌面观察", "Observe desktop"],
    click: ["点击", "Click"],
    hover: ["悬停", "Hover"],
    drag: ["拖拽", "Drag"],
    type_text: ["输入文本", "Type text"],
    press_key: ["按键", "Press key"],
    scroll: ["滚动", "Scroll"],
    set_value: ["写入控件", "Set value"],
    secondary_action: ["控件动作", "Control action"],
    batch: ["批量动作", "Batch"],
    manage_window: ["窗口管理", "Manage window"],
    launch_app: ["启动应用", "Launch app"],
    wait: ["等待", "Wait"],
  };
  const pair = map[action];
  return pair ? (zh ? pair[0] : pair[1]) : action;
}

export function ComputerUseSession() {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";

  const [status, setStatus] = useState<SessionStatus | null>(null);
  const [operation, setOperation] = useState<string | null>(null);
  const [windows, setWindows] = useState<HostWindow[]>([]);
  const [loadingWindows, setLoadingWindows] = useState(false);
  const [windowQuery, setWindowQuery] = useState("");
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (operation) return;
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    async function refresh() {
      try {
        const next = await v1Call<SessionStatus>("GET", SESSION_ENDPOINT, undefined, {
          signal: controller.signal,
        });
        if (mounted) {
          setStatus(next);
          setError("");
        }
      } catch (failure) {
        if (mounted) {
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      } finally {
        if (mounted) timer = setTimeout(() => void refresh(), 2500);
      }
    }
    void refresh();
    return () => {
      mounted = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [operation]);

  const loadWindows = useCallback(async () => {
    setLoadingWindows(true);
    setError("");
    try {
      const res = await v1Call<WindowsResponse>("GET", WINDOWS_ENDPOINT);
      setWindows(Array.isArray(res?.windows) ? res.windows : []);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoadingWindows(false);
    }
  }, []);

  useEffect(() => {
    void loadWindows();
  }, [loadWindows]);

  async function runSessionAction(
    action: "start" | "stop" | "pause" | "resume" | "update_policy",
    extra?: { allow_foreground_fallback?: boolean; allowed_window_ids?: string[] }
  ) {
    setError("");
    setOperation(action);
    try {
      const next = await v1Call<SessionStatus>(
        "POST",
        SESSION_ENDPOINT,
        { action, ...extra },
        { timeout: 30_000 }
      );
      setStatus(next);
      if (action === "start" || action === "update_policy") {
        void loadWindows();
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setOperation(null);
    }
  }

  async function handlePreviewWindow(win: HostWindow) {
    setError("");
    setPreviewingId(win.window_id);
    try {
      const res = await v1Call<{
        ok?: boolean;
        image_png?: string;
        method?: string;
        width?: number;
        height?: number;
        error?: string;
      }>("POST", PREVIEW_ENDPOINT, { window_id: win.window_id }, { timeout: 25_000 });
      if (!res?.image_png) {
        throw new Error(
          res?.error || (zh ? "该窗口暂无法后台截取画面" : "Could not capture this window")
        );
      }
      setPreview({
        windowId: win.window_id,
        title: win.title,
        method: res.method || "capture",
        width: res.width || 0,
        height: res.height || 0,
        dataUrl: `data:image/png;base64,${res.image_png}`,
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setPreviewingId(null);
    }
  }

  const allowedIds = useMemo(
    () => status?.allowed_window_ids || [],
    [status?.allowed_window_ids]
  );

  function handleTogglePinWindow(windowId: string) {
    const exists = allowedIds.includes(windowId);
    const nextIds = exists
      ? allowedIds.filter((id) => id !== windowId)
      : [...allowedIds, windowId];
    void runSessionAction("update_policy", { allowed_window_ids: nextIds });
  }

  const filteredWindows = useMemo(() => {
    const q = windowQuery.trim().toLowerCase();
    if (!q) return windows;
    return windows.filter(
      (w) =>
        w.title.toLowerCase().includes(q) ||
        (w.app || "").toLowerCase().includes(q) ||
        (w.executable || "").toLowerCase().includes(q)
    );
  }, [windows, windowQuery]);

  const ready = status?.state === "ready";
  const paused = Boolean(status?.paused);
  const busy = Boolean(operation) || status?.state === "busy";
  const unavailable = status?.available === false;
  const sessionTone = busy
    ? "busy"
    : paused
      ? "unavailable"
      : ready
        ? "ready"
        : unavailable
          ? "unavailable"
          : status
            ? "stopped"
            : "checking";

  const stateLabel = busy
    ? (zh ? "执行中" : "Busy")
    : paused
      ? (zh ? "已暂停" : "Paused")
      : ready
        ? (zh ? "运行中" : "Ready")
        : unavailable
          ? (zh ? "仅支持 Windows" : "Windows required")
          : status
            ? (zh ? "待命（按需自启）" : "Standby")
            : (zh ? "正在检查" : "Checking");

  const recentActions = status?.recent_actions || [];

  return (
    <div className="cy-cu-console">
      <section
        className="cy-plugin-detail-section cy-cu-session-card"
        data-state={sessionTone}
        aria-label={zh ? "宿主机零焦点后台操控" : "Host zero-focus background control"}
      >
        <div className="cy-cu-session-head">
          <div className="cy-cu-session-title-row">
            <span className="cy-cu-session-icon" aria-hidden="true">
              <IconMonitor size={16} />
            </span>
            <div className="cy-cu-session-heading">
              <h3 className="cy-cu-session-title">
                {zh ? "宿主机零焦点后台操控" : "Host zero-focus background control"}
              </h3>
              <span className="cy-cu-session-sub">
                {zh
                  ? "无需虚拟机 · 直接操作本机已开软件 · 不抢键鼠焦点"
                  : "No VM · Direct host apps · Preserves focus & cursor"}
              </span>
            </div>
          </div>
          <span className="cy-cu-status-pill" role="status" data-state={sessionTone}>
            <span className="cy-cu-status-dot" aria-hidden="true" />
            <span>{stateLabel}</span>
          </span>
        </div>

        <p className="cy-cu-session-desc">
          {zh
            ? "通过 Windows UI Automation 直调、子窗口后台消息投递与 WGC / PrintWindow 静默截窗，在后台操作浏览器、聊天软件、系统设置与终端，不打断你的当前操作。"
            : "Operates browsers, chat apps, Windows Settings, and terminals silently via UI Automation, child-HWND messages, and WGC/PrintWindow capture without stealing focus."}
        </p>

        <div className="cy-cu-session-actions">
          <button
            type="button"
            className={cn(
              "cy-btn cy-btn-sm",
              ready ? "cy-btn-danger-soft" : "cy-btn-primary"
            )}
            disabled={busy || unavailable}
            onClick={() => void runSessionAction(ready ? "stop" : "start")}
          >
            {operation === "start" || operation === "stop" ? (
              <IconRefresh size={12.5} className="cy-spin" />
            ) : ready ? (
              <IconStop size={12} />
            ) : (
              <IconPlay size={12} />
            )}
            <span>
              {ready
                ? (zh ? "停止引擎" : "Stop worker")
                : (zh ? "立即启动" : "Start worker")}
            </span>
          </button>

          <button
            type="button"
            className={cn(
              "cy-btn cy-btn-sm",
              paused ? "cy-btn-primary" : "cy-btn-warn-soft"
            )}
            disabled={busy || unavailable}
            onClick={() => void runSessionAction(paused ? "resume" : "pause")}
          >
            {paused ? <IconPlay size={12} /> : <IconPause size={12} />}
            <span>
              {paused
                ? (zh ? "恢复后台操控" : "Resume control")
                : (zh ? "紧急暂停" : "Pause control")}
            </span>
          </button>
        </div>

        <label className="cy-cu-policy-toggle">
          <input
            type="checkbox"
            checked={Boolean(status?.allow_foreground_fallback)}
            disabled={busy || unavailable}
            onChange={(e) =>
              void runSessionAction("update_policy", {
                allow_foreground_fallback: e.target.checked,
              })
            }
          />
          <span className="cy-cu-policy-copy">
            <strong>
              {zh
                ? "后台消息被拒绝时允许短暂前台兜底"
                : "Allow brief foreground fallback when background input is rejected"}
            </strong>
            <span>
              {zh
                ? "默认关闭（严格零焦点）。开启后仅在窗口拒绝后台输入时短暂切换，操作结束立即还原你的原窗口与鼠标位置。"
                : "Off by default (strict zero-focus). When enabled, restores your previous foreground window and cursor right after the step."}
            </span>
          </span>
        </label>

        {error && (
          <div role="alert" className="cy-cu-session-error">
            <IconAlert size={14} />
            <span>{error}</span>
          </div>
        )}
      </section>

      {/* Live Zero-Focus Window Preview */}
      {preview && (
        <section className="cy-cu-subcard cy-cu-preview-card">
          <div className="cy-cu-subcard-head">
            <div className="cy-cu-subcard-title">
              <IconEye size={13} />
              <span title={preview.title}>{preview.title}</span>
            </div>
            <div className="cy-cu-subcard-tools">
              <span className="cy-tag" data-tone="mint">
                {formatMethodLabel(preview.method, zh)}
              </span>
              <button
                type="button"
                className="cy-icon-btn"
                title={zh ? "刷新预览" : "Refresh preview"}
                disabled={Boolean(previewingId)}
                onClick={() => {
                  const found = windows.find((w) => w.window_id === preview.windowId);
                  if (found) void handlePreviewWindow(found);
                }}
              >
                <IconRefresh size={13} className={previewingId ? "cy-spin" : undefined} />
              </button>
              <button
                type="button"
                className="cy-icon-btn"
                title={zh ? "关闭预览" : "Close preview"}
                onClick={() => setPreview(null)}
              >
                <IconX size={13} />
              </button>
            </div>
          </div>
          <div className="cy-cu-preview-frame">
            <img src={preview.dataUrl} alt={preview.title} />
          </div>
        </section>
      )}

      {/* Controllable Host Windows & Scope Lock */}
      <section className="cy-cu-subcard">
        <div className="cy-cu-subcard-head">
          <div className="cy-cu-subcard-title">
            <IconShield size={13} />
            <span>
              {zh
                ? `宿主机窗口（${windows.length}）`
                : `Host windows (${windows.length})`}
            </span>
          </div>
          <div className="cy-cu-subcard-tools">
            {status?.restricted || allowedIds.length > 0 ? (
              <button
                type="button"
                className="cy-btn cy-btn-xs"
                onClick={() =>
                  void runSessionAction("update_policy", { allowed_window_ids: [] })
                }
              >
                <span>
                  {zh
                    ? `已限定 ${allowedIds.length} 个窗口 · 解锁全部`
                    : `${allowedIds.length} pinned · Unlock all`}
                </span>
              </button>
            ) : (
              <span className="cy-cu-scope-hint">
                {zh ? "全部窗口可控" : "All windows allowed"}
              </span>
            )}
            <button
              type="button"
              className="cy-icon-btn"
              title={zh ? "刷新窗口列表" : "Refresh windows"}
              disabled={loadingWindows}
              onClick={() => void loadWindows()}
            >
              <IconRefresh size={13} className={loadingWindows ? "cy-spin" : undefined} />
            </button>
          </div>
        </div>

        <div className="cy-cu-window-search">
          <IconSearch size={13} />
          <input
            type="text"
            value={windowQuery}
            onChange={(e) => setWindowQuery(e.target.value)}
            placeholder={
              zh
                ? "筛选窗口标题或应用（可点击图钉限定可控范围）…"
                : "Filter windows or apps (pin to restrict control scope)…"
            }
          />
        </div>

        <div className="cy-cu-window-list">
          {filteredWindows.length === 0 ? (
            <div className="cy-cu-empty">
              {loadingWindows
                ? (zh ? "正在扫描宿主机窗口…" : "Scanning host windows…")
                : (zh ? "没有匹配的可见窗口" : "No matching open windows")}
            </div>
          ) : (
            filteredWindows.slice(0, 24).map((win) => {
              const pinned = allowedIds.includes(win.window_id);
              const isPreviewing = previewingId === win.window_id;
              return (
                <div
                  key={win.window_id}
                  className={cn(
                    "cy-cu-window-row",
                    pinned && "is-pinned",
                    allowedIds.length > 0 && !pinned && "is-muted"
                  )}
                >
                  <div className="cy-cu-window-meta">
                    <div className="cy-cu-window-title" title={win.title}>
                      {win.title}
                    </div>
                    <div className="cy-cu-window-sub">
                      <span className="cy-mono">{win.app || `PID ${win.process_id}`}</span>
                      {win.minimized && (
                        <span className="cy-tag" data-tone="idle">
                          {zh ? "最小化" : "Minimized"}
                        </span>
                      )}
                      {win.is_foreground && (
                        <span className="cy-tag" data-tone="active">
                          {zh ? "当前前台" : "Active"}
                        </span>
                      )}
                      {win.uipi_blocked && (
                        <span
                          className="cy-tag"
                          data-tone="warn"
                          title={
                            zh
                              ? "该窗口以管理员高权限运行，Windows UIPI 禁止普通进程注入键鼠输入"
                              : "Elevated administrator window (UIPI blocks input injection)"
                          }
                        >
                          {zh ? "管理员(UIPI)" : "Elevated"}
                        </span>
                      )}
                      {win.on_current_desktop === false && (
                        <span className="cy-tag" data-tone="idle">
                          {zh ? "其他虚拟桌面" : "Other desktop"}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="cy-cu-window-btns">
                    <button
                      type="button"
                      className="cy-icon-btn"
                      title={zh ? "零焦点后台预览画面" : "Zero-focus background preview"}
                      disabled={Boolean(previewingId)}
                      onClick={() => void handlePreviewWindow(win)}
                    >
                      {isPreviewing ? (
                        <IconRefresh size={13} className="cy-spin" />
                      ) : (
                        <IconEye size={13} />
                      )}
                    </button>
                    <button
                      type="button"
                      className={cn("cy-icon-btn", pinned && "is-active")}
                      title={
                        pinned
                          ? (zh ? "取消限定此窗口" : "Unpin window")
                          : (zh ? "仅允许观察和操控已钉选窗口" : "Only pinned windows can be observed or controlled")
                      }
                      onClick={() => handleTogglePinWindow(win.window_id)}
                    >
                      {pinned ? <IconCheck size={13} /> : <IconPin size={13} />}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Recent Background Control Activity */}
      {recentActions.length > 0 && (
        <section className="cy-cu-subcard">
          <div className="cy-cu-subcard-head">
            <div className="cy-cu-subcard-title">
              <IconActivity size={13} />
              <span>{zh ? "最近后台操控记录" : "Recent control activity"}</span>
            </div>
          </div>
          <div className="cy-cu-activity-list">
            {recentActions.slice(0, 8).map((item, idx) => (
              <div
                key={`${item.timestamp}-${idx}`}
                className={cn("cy-cu-activity-row", !item.ok && "is-error")}
              >
                <div className="cy-cu-activity-main">
                  <span className="cy-cu-activity-action">
                    {formatActionLabel(item.action, zh)}
                  </span>
                  {item.window_title && (
                    <span className="cy-cu-activity-win" title={item.window_title}>
                      {item.window_title}
                    </span>
                  )}
                </div>
                <div className="cy-cu-activity-tags">
                  <span
                    className="cy-tag"
                    data-tone={
                      !item.ok
                        ? "warn"
                        : item.method?.startsWith("uia_")
                          ? "mint"
                          : item.method === "background_message"
                            ? "active"
                            : "accent"
                    }
                  >
                    {formatMethodLabel(item.method, zh)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
