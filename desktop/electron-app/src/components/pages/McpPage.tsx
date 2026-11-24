import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  NativeMcpResource,
  NativeMcpServerStatus,
  NativeMcpTool,
  StatusTone,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import { desktopBridge, hasDesktopBridge, nativeRpc } from "../../lib/ipc";
import { cn, formatBytes } from "../../lib/format";
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDatabase,
  IconExternalLink,
  IconFileCode,
  IconGlobe,
  IconKey,
  IconPlug,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconWrench,
  IconX,
} from "../Icons";
import "../../styles/ecosystem.css";

export interface McpPageProps {
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

type InspectorSubTab = "tools" | "resources";

interface McpServerListResponse {
  data: NativeMcpServerStatus[];
  nextCursor: string | null;
}

interface McpOauthLoginResponse {
  authorizationUrl: string;
  loginId?: string | null;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return String(err ?? "");
}

function isHttpsUrl(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== "string") return false;
  try {
    return new URL(raw.trim()).protocol === "https:";
  } catch {
    return false;
  }
}

function isSafeOAuthUrl(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function runtimeStatusMeta(
  status: NativeMcpServerStatus["runtimeStatus"]
): { tone: StatusTone; labelKey: string } {
  switch (status) {
    case "connected":
      return { tone: "done", labelKey: "mcp.statusConnected" };
    case "starting":
      return { tone: "active", labelKey: "mcp.statusStarting" };
    case "authenticationRequired":
      return { tone: "warn", labelKey: "mcp.statusAuthRequired" };
    case "failed":
      return { tone: "error", labelKey: "mcp.statusFailed" };
    case "disabled":
      return { tone: "idle", labelKey: "mcp.statusDisabled" };
    case "cancelled":
      return { tone: "idle", labelKey: "status.cancelled" };
    case "notStarted":
    default:
      return { tone: "idle", labelKey: "mcp.statusNotStarted" };
  }
}

function authStatusMeta(
  status: NativeMcpServerStatus["authStatus"]
): { tone: StatusTone; labelKey: string } {
  switch (status) {
    case "oAuth":
      return { tone: "active", labelKey: "mcp.authOauth" };
    case "bearerToken":
      return { tone: "done", labelKey: "mcp.authBearer" };
    case "notLoggedIn":
      return { tone: "warn", labelKey: "mcp.authNotLoggedIn" };
    case "unsupported":
      return { tone: "idle", labelKey: "mcp.authUnsupported" };
    case "unknown":
    default:
      return { tone: "idle", labelKey: "mcp.authUnknown" };
  }
}

function canTriggerOAuth(server: NativeMcpServerStatus): boolean {
  return (
    server.authStatus === "notLoggedIn" ||
    server.runtimeStatus === "authenticationRequired" ||
    server.authStatus === "oAuth"
  );
}

function mapStartupStateToRuntimeStatus(
  status: unknown,
  failureReason: unknown
): NativeMcpServerStatus["runtimeStatus"] | null {
  if (failureReason === "reauthenticationRequired") {
    return "authenticationRequired";
  }
  switch (status) {
    case "starting":
      return "starting";
    case "ready":
      return "connected";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return null;
  }
}

const JSON_TOKEN_RE =
  /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

function renderHighlightedJson(jsonText: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let idx = 0;
  let match: RegExpExecArray | null;
  JSON_TOKEN_RE.lastIndex = 0;

  while ((match = JSON_TOKEN_RE.exec(jsonText)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(jsonText.slice(lastIndex, match.index));
    }
    const token = match[0];
    let cls = "hl-num";
    if (token.startsWith('"')) {
      const rest = jsonText.slice(match.index + token.length);
      cls = /^\s*:/.test(rest) ? "hl-prop" : "hl-str";
    } else if (token === "true" || token === "false" || token === "null") {
      cls = "hl-kw";
    }
    nodes.push(
      <span key={idx++} className={cls}>
        {token}
      </span>
    );
    lastIndex = match.index + token.length;
  }

  if (lastIndex < jsonText.length) {
    nodes.push(jsonText.slice(lastIndex));
  }
  return nodes;
}

function formatSchemaJson(schema: unknown): string {
  try {
    return JSON.stringify(schema ?? {}, null, 2);
  } catch {
    return "{}";
  }
}

function toolMatchesQuery(tool: NativeMcpTool, q: string): boolean {
  if (!q) return true;
  return [tool.name, tool.title, tool.description]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .includes(q);
}

function resourceMatchesQuery(
  res: { name: string; title?: string; description?: string; uri?: string; uriTemplate?: string; mimeType?: string },
  q: string
): boolean {
  if (!q) return true;
  return [res.name, res.title, res.description, res.uri, res.uriTemplate, res.mimeType]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .includes(q);
}

function serverMatchesQuery(server: NativeMcpServerStatus, q: string): boolean {
  if (!q) return true;
  const metaHaystack = [
    server.name,
    server.serverInfo?.name,
    server.serverInfo?.title,
    server.serverInfo?.description,
    server.httpOrigin,
    server.pluginId,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (metaHaystack.includes(q)) return true;

  for (const tool of Object.values(server.tools || {})) {
    if (toolMatchesQuery(tool, q)) return true;
  }
  for (const res of server.resources || []) {
    if (resourceMatchesQuery(res, q)) return true;
  }
  for (const tpl of server.resourceTemplates || []) {
    if (resourceMatchesQuery(tpl, q)) return true;
  }
  return false;
}

export function McpPage({ onNotify }: McpPageProps) {
  const { t } = useI18n();

  const [servers, setServers] = useState<NativeMcpServerStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [fetchError, setFetchError] = useState("");

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<InspectorSubTab>("tools");

  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [oauthPendingServer, setOauthPendingServer] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const refreshTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const loadServers = useCallback(async (silent = false) => {
    if (!hasDesktopBridge()) return;
    const seq = ++loadSeqRef.current;
    if (!silent) {
      setLoading(true);
      setFetchError("");
    }
    try {
      const collected: NativeMcpServerStatus[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page += 1) {
        const params: Record<string, unknown> = { detail: "full" };
        if (cursor) params.cursor = cursor;
        const res = await nativeRpc<McpServerListResponse>(
          "mcpServerStatus/list",
          params
        );
        if (Array.isArray(res?.data)) {
          collected.push(...res.data);
        }
        if (!res?.nextCursor) break;
        cursor = res.nextCursor;
      }

      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      collected.sort((a, b) => a.name.localeCompare(b.name));
      setServers(collected);
      setFetchError("");
      setSelectedName((prev) => {
        if (prev && collected.some((s) => s.name === prev)) return prev;
        return collected[0]?.name ?? null;
      });
    } catch (err) {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      if (!silent) {
        setFetchError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  const scheduleSilentRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void loadServers(true);
    }, 260);
  }, [loadServers]);

  // Initial load
  useEffect(() => {
    void loadServers(false);
  }, [loadServers]);

  // Live subscription to MCP startup status & OAuth completion events
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    const unsubscribe = desktopBridge.onNativeEvent((event) => {
      if (event.kind !== "notification") return;

      if (event.method === "mcpServer/startupStatus/updated") {
        const serverName =
          typeof event.params?.name === "string" ? event.params.name : null;
        const nextStatus = mapStartupStateToRuntimeStatus(
          event.params?.status,
          event.params?.failureReason
        );
        if (serverName && nextStatus) {
          setServers((prev) =>
            prev.map((srv) =>
              srv.name === serverName ? { ...srv, runtimeStatus: nextStatus } : srv
            )
          );
        }
        scheduleSilentRefresh();
        return;
      }

      if (event.method === "mcpServer/oauthLogin/completed") {
        const success = event.params?.success;
        const errText =
          typeof event.params?.error === "string" ? event.params.error : "";
        if (success === false && errText) {
          onNotify?.(errText, "error");
        }
        void loadServers(true);
      }
    });

    return () => {
      unsubscribe();
    };
  }, [loadServers, onNotify, scheduleSilentRefresh]);

  const handleReloadServers = useCallback(async () => {
    if (!hasDesktopBridge() || reloading) return;
    setReloading(true);
    setFetchError("");
    try {
      await nativeRpc("config/mcpServer/reload");
      if (!mountedRef.current) return;
      await loadServers(false);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = errorMessage(err);
      setFetchError(msg);
      onNotify?.(msg, "error");
    } finally {
      if (mountedRef.current) setReloading(false);
    }
  }, [loadServers, onNotify, reloading]);

  const handleOAuthLogin = useCallback(
    async (serverName: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      if (!hasDesktopBridge() || oauthPendingServer) return;
      setOauthPendingServer(serverName);
      try {
        const res = await nativeRpc<McpOauthLoginResponse>("mcpServer/oauth/login", {
          name: serverName,
        });
        if (!mountedRef.current) return;
        const authUrl = res?.authorizationUrl;
        if (isSafeOAuthUrl(authUrl)) {
          await desktopBridge.openExternal(authUrl);
          onNotify?.(t("mcp.oauthOpened"), "info");
        } else {
          throw new Error(t("app.errorTitle"));
        }
      } catch (err) {
        if (!mountedRef.current) return;
        onNotify?.(errorMessage(err), "error");
      } finally {
        if (mountedRef.current) setOauthPendingServer(null);
      }
    },
    [oauthPendingServer, onNotify, t]
  );

  const handleOpenExternalHttps = useCallback(
    async (url: string) => {
      if (!isHttpsUrl(url)) return;
      try {
        await desktopBridge.openExternal(url);
      } catch (err) {
        onNotify?.(errorMessage(err), "error");
      }
    },
    [onNotify]
  );

  const handleCopyText = useCallback(
    async (key: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        setCopiedKey(key);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setCopiedKey(null);
        }, 1800);
      } catch (err) {
        onNotify?.(errorMessage(err), "error");
      }
    },
    [onNotify]
  );

  const queryLower = searchQuery.trim().toLowerCase();

  const filteredServers = useMemo(() => {
    if (!queryLower) return servers;
    return servers.filter((s) => serverMatchesQuery(s, queryLower));
  }, [servers, queryLower]);

  // Keep selection aligned with filtered list when needed
  const selectedServer = useMemo(() => {
    if (!filteredServers.length) return null;
    if (selectedName) {
      const exact = filteredServers.find((s) => s.name === selectedName);
      if (exact) return exact;
    }
    return filteredServers[0] ?? null;
  }, [filteredServers, selectedName]);

  const selectedTools = useMemo<NativeMcpTool[]>(() => {
    if (!selectedServer) return [];
    const all = Object.values(selectedServer.tools || {}).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    if (!queryLower) return all;
    const matched = all.filter((tool) => toolMatchesQuery(tool, queryLower));
    return matched.length > 0 ? matched : all;
  }, [selectedServer, queryLower]);

  const selectedResources = useMemo<NativeMcpResource[]>(() => {
    if (!selectedServer) return [];
    const all = selectedServer.resources || [];
    if (!queryLower) return all;
    const matched = all.filter((res) => resourceMatchesQuery(res, queryLower));
    return matched.length > 0 ? matched : all;
  }, [selectedServer, queryLower]);

  const selectedTemplates = useMemo(() => {
    if (!selectedServer) return [];
    const all = selectedServer.resourceTemplates || [];
    if (!queryLower) return all;
    const matched = all.filter((tpl) => resourceMatchesQuery(tpl, queryLower));
    return matched.length > 0 ? matched : all;
  }, [selectedServer, queryLower]);

  const totalToolCountSelected = selectedServer
    ? Object.keys(selectedServer.tools || {}).length
    : 0;
  const totalResourceCountSelected = selectedServer
    ? (selectedServer.resources?.length || 0) +
      (selectedServer.resourceTemplates?.length || 0)
    : 0;

  // Global summary pills
  const connectedCount = useMemo(
    () => servers.filter((s) => s.runtimeStatus === "connected").length,
    [servers]
  );
  const allToolsCount = useMemo(
    () => servers.reduce((acc, s) => acc + Object.keys(s.tools || {}).length, 0),
    [servers]
  );

  const toggleTool = useCallback((toolKey: string) => {
    setExpandedTools((prev) => ({
      ...prev,
      [toolKey]: !prev[toolKey],
    }));
  }, []);

  return (
    <div className="cy-eco-page">
      {/* Header */}
      <header className="cy-eco-header">
        <div className="cy-eco-header-top">
          <div className="cy-eco-title-group">
            <div className="cy-eco-icon-badge" aria-hidden="true">
              <IconPlug size={20} />
            </div>
            <div className="cy-eco-title-copy">
              <h1 className="cy-eco-title">{t("mcp.title")}</h1>
              <p className="cy-eco-subtitle">{t("mcp.subtitle")}</p>
            </div>
          </div>

          <div className="cy-eco-header-actions">
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={reloading || loading}
              onClick={() => void handleReloadServers()}
            >
              <IconRefresh
                size={13}
                className={cn((reloading || loading) && "cy-spin")}
              />
              <span>{reloading ? t("mcp.reloading") : t("mcp.reload")}</span>
            </button>
          </div>
        </div>

        {/* Search & Summary Strip */}
        <div className="cy-eco-toolbar">
          <div className="cy-eco-search-wrap">
            <span className="cy-eco-search-icon" aria-hidden="true">
              <IconSearch size={14} />
            </span>
            <input
              type="text"
              className="cy-eco-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("mcp.searchPlaceholder")}
              aria-label={t("mcp.searchPlaceholder")}
            />
            {searchQuery && (
              <button
                type="button"
                className="cy-eco-search-clear"
                aria-label={t("app.close")}
                onClick={() => setSearchQuery("")}
              >
                <IconX size={12} />
              </button>
            )}
          </div>

          {servers.length > 0 && (
            <div className="cy-mcp-inspector-meta">
              <span className="cy-pill" data-tone={connectedCount > 0 ? "done" : "idle"}>
                <span
                  className="cy-status-dot"
                  data-tone={connectedCount > 0 ? "done" : "idle"}
                />
                {connectedCount}/{servers.length} {t("mcp.statusConnected")}
              </span>
              <span className="cy-eco-chip">
                <IconWrench size={11} />
                {t("mcp.toolsCount", { count: allToolsCount })}
              </span>
            </div>
          )}
        </div>
      </header>

      {/* Fetch Error Banner */}
      {fetchError && (
        <div style={{ padding: "12px 24px 0", flexShrink: 0 }}>
          <div className="cy-alert" role="alert">
            <div className="cy-eco-alert-content">
              <IconAlert size={15} />
              <span>{fetchError}</span>
            </div>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => void loadServers(false)}
            >
              {t("app.retry")}
            </button>
          </div>
        </div>
      )}

      {/* Master-Detail Workspace */}
      <div className="cy-mcp-workspace">
        {/* Left Server Rail */}
        <aside className="cy-mcp-list-pane" aria-label={t("mcp.title")}>
          {loading && servers.length === 0 ? (
            <>
              {Array.from({ length: 4 }).map((_, idx) => (
                <div key={idx} className="cy-eco-skeleton-card">
                  <div className="cy-skeleton" style={{ height: 18, width: "62%" }} />
                  <div className="cy-skeleton" style={{ height: 22, width: "78%" }} />
                  <div className="cy-skeleton" style={{ height: 16, width: "45%" }} />
                </div>
              ))}
            </>
          ) : filteredServers.length === 0 ? (
            <div className="cy-eco-empty">
              <div className="cy-eco-empty-icon">
                <IconPlug size={22} />
              </div>
              <p className="cy-eco-empty-text">{t("mcp.noServers")}</p>
            </div>
          ) : (
            filteredServers.map((server) => {
              const statusInfo = runtimeStatusMeta(server.runtimeStatus);
              const authInfo = authStatusMeta(server.authStatus);
              const toolCount = Object.keys(server.tools || {}).length;
              const resourceCount =
                (server.resources?.length || 0) +
                (server.resourceTemplates?.length || 0);
              const isSelected = selectedServer?.name === server.name;
              const showOAuth = canTriggerOAuth(server);
              const isOAuthBusy = oauthPendingServer === server.name;

              return (
                <div
                  key={server.name}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  className={cn("cy-mcp-server-card", isSelected && "is-selected")}
                  onClick={() => setSelectedName(server.name)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedName(server.name);
                    }
                  }}
                >
                  <div className="cy-mcp-server-top">
                    <div className="cy-mcp-server-title-row">
                      <span
                        className="cy-status-dot"
                        data-tone={statusInfo.tone}
                        aria-hidden="true"
                      />
                      <span className="cy-mcp-server-name" title={server.name}>
                        {server.name}
                      </span>
                    </div>
                    {server.serverInfo?.version && (
                      <span className="cy-mcp-server-ver">
                        v{server.serverInfo.version}
                      </span>
                    )}
                  </div>

                  <div className="cy-mcp-server-badges">
                    <span className="cy-pill" data-tone={statusInfo.tone}>
                      {t(statusInfo.labelKey)}
                    </span>
                    <span className="cy-pill" data-tone={authInfo.tone}>
                      {t(authInfo.labelKey)}
                    </span>
                  </div>

                  <div className="cy-mcp-server-foot">
                    <div className="cy-mcp-server-counts">
                      <span className="cy-eco-chip">
                        <IconWrench size={10} />
                        {t("mcp.toolsCount", { count: toolCount })}
                      </span>
                      <span className="cy-eco-chip">
                        <IconDatabase size={10} />
                        {t("mcp.resourcesCount", { count: resourceCount })}
                      </span>
                    </div>

                    {showOAuth && (
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm cy-mcp-oauth-inline"
                        disabled={isOAuthBusy}
                        onClick={(e) => void handleOAuthLogin(server.name, e)}
                      >
                        {isOAuthBusy ? (
                          <IconRefresh size={11} className="cy-spin" />
                        ) : (
                          <IconKey size={11} />
                        )}
                        <span>{t("mcp.signInOauth")}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </aside>

        {/* Right Server Inspector */}
        <section className="cy-mcp-inspector-pane">
          {!selectedServer ? (
            <div className="cy-eco-empty" style={{ flex: 1 }}>
              <div className="cy-eco-empty-icon">
                <IconPlug size={24} />
              </div>
              <p className="cy-eco-empty-text">
                {servers.length === 0 ? t("mcp.noServers") : t("mcp.selectServerHint")}
              </p>
            </div>
          ) : (
            <>
              {/* Inspector Header */}
              <div className="cy-mcp-inspector-head">
                <div className="cy-mcp-inspector-head-row">
                  <div className="cy-mcp-inspector-identity">
                    <div className="cy-eco-icon-badge" aria-hidden="true">
                      <IconPlug size={19} />
                    </div>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <h2 className="cy-mcp-inspector-title">
                        <span>{selectedServer.name}</span>
                        {selectedServer.serverInfo?.version && (
                          <span className="cy-eco-chip cy-eco-chip-mono">
                            v{selectedServer.serverInfo.version}
                          </span>
                        )}
                        <span
                          className="cy-pill"
                          data-tone={runtimeStatusMeta(selectedServer.runtimeStatus).tone}
                        >
                          <span
                            className="cy-status-dot"
                            data-tone={
                              runtimeStatusMeta(selectedServer.runtimeStatus).tone
                            }
                          />
                          {t(runtimeStatusMeta(selectedServer.runtimeStatus).labelKey)}
                        </span>
                        <span
                          className="cy-pill"
                          data-tone={authStatusMeta(selectedServer.authStatus).tone}
                        >
                          {t(authStatusMeta(selectedServer.authStatus).labelKey)}
                        </span>
                      </h2>

                      {(selectedServer.serverInfo?.title ||
                        selectedServer.serverInfo?.description) && (
                        <p className="cy-mcp-inspector-subtitle">
                          {selectedServer.serverInfo?.title &&
                          selectedServer.serverInfo.title !== selectedServer.name
                            ? selectedServer.serverInfo.title
                            : null}
                          {selectedServer.serverInfo?.title &&
                          selectedServer.serverInfo.title !== selectedServer.name &&
                          selectedServer.serverInfo?.description
                            ? " — "
                            : null}
                          {selectedServer.serverInfo?.description || null}
                        </p>
                      )}
                    </div>
                  </div>

                  {canTriggerOAuth(selectedServer) && (
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm cy-btn-primary"
                      disabled={oauthPendingServer === selectedServer.name}
                      onClick={() => void handleOAuthLogin(selectedServer.name)}
                    >
                      {oauthPendingServer === selectedServer.name ? (
                        <IconRefresh size={13} className="cy-spin" />
                      ) : (
                        <IconKey size={13} />
                      )}
                      <span>{t("mcp.signInOauth")}</span>
                    </button>
                  )}
                </div>

                {/* Metadata Chips: httpOrigin, pluginId, websiteUrl */}
                {(selectedServer.httpOrigin ||
                  selectedServer.pluginId ||
                  isHttpsUrl(selectedServer.serverInfo?.websiteUrl)) && (
                  <div className="cy-mcp-inspector-meta">
                    {selectedServer.httpOrigin &&
                      (isHttpsUrl(selectedServer.httpOrigin) ? (
                        <button
                          type="button"
                          className="cy-eco-chip cy-eco-chip-mono cy-mcp-meta-link"
                          onClick={() =>
                            void handleOpenExternalHttps(selectedServer.httpOrigin!)
                          }
                        >
                          <IconGlobe size={11} />
                          <span>{selectedServer.httpOrigin}</span>
                          <IconExternalLink size={10} />
                        </button>
                      ) : (
                        <span className="cy-eco-chip cy-eco-chip-mono">
                          <IconGlobe size={11} />
                          {selectedServer.httpOrigin}
                        </span>
                      ))}

                    {selectedServer.pluginId && (
                      <span className="cy-eco-chip cy-eco-chip-mint">
                        <IconPuzzle size={11} />
                        {t("skills.pluginSource", { id: selectedServer.pluginId })}
                      </span>
                    )}

                    {isHttpsUrl(selectedServer.serverInfo?.websiteUrl) && (
                      <button
                        type="button"
                        className="cy-eco-chip cy-mcp-meta-link"
                        onClick={() =>
                          void handleOpenExternalHttps(
                            selectedServer.serverInfo!.websiteUrl!
                          )
                        }
                      >
                        <IconExternalLink size={11} />
                        <span>{t("plugins.openWebsite")}</span>
                      </button>
                    )}
                  </div>
                )}

                {/* Sub-tabs: Tools & Resources */}
                <div>
                  <div
                    className="cy-eco-tabs"
                    role="tablist"
                    style={
                      {
                        "--eco-tab-count": 2,
                        "--eco-tab-index": subTab === "tools" ? 0 : 1,
                      } as React.CSSProperties
                    }
                  >
                    <span className="cy-eco-tabs-indicator" aria-hidden="true" />
                    <button
                      type="button"
                      role="tab"
                      aria-selected={subTab === "tools"}
                      className={cn("cy-eco-tab", subTab === "tools" && "is-active")}
                      onClick={() => setSubTab("tools")}
                    >
                      <IconWrench size={13} />
                      <span>{t("mcp.toolsTab")}</span>
                      <span className="cy-eco-tab-count">{totalToolCountSelected}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={subTab === "resources"}
                      className={cn("cy-eco-tab", subTab === "resources" && "is-active")}
                      onClick={() => setSubTab("resources")}
                    >
                      <IconDatabase size={13} />
                      <span>{t("mcp.resourcesTab")}</span>
                      <span className="cy-eco-tab-count">
                        {totalResourceCountSelected}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Inspector Body */}
              <div className="cy-mcp-inspector-body">
                {/* Clean toolsError Banner */}
                {selectedServer.toolsError && (
                  <div className="cy-alert" role="alert">
                    <div className="cy-eco-alert-content">
                      <IconAlert size={15} />
                      <span>
                        {t("mcp.toolsError", { error: selectedServer.toolsError })}
                      </span>
                    </div>
                  </div>
                )}

                {/* TOOLS SUB-TAB */}
                {subTab === "tools" && (
                  <>
                    {selectedTools.length === 0 ? (
                      <div className="cy-eco-empty">
                        <div className="cy-eco-empty-icon">
                          <IconWrench size={20} />
                        </div>
                        <p className="cy-eco-empty-text">{t("mcp.noTools")}</p>
                      </div>
                    ) : (
                      <div className="cy-mcp-tool-list">
                        {selectedTools.map((tool) => {
                          const toolKey = `${selectedServer.name}::${tool.name}`;
                          const isOpen = Boolean(expandedTools[toolKey]);
                          const schemaText = isOpen
                            ? formatSchemaJson(tool.inputSchema)
                            : "";
                          const isCopied = copiedKey === toolKey;

                          return (
                            <article
                              key={toolKey}
                              className="cy-mcp-tool-card"
                              data-open={isOpen ? "true" : "false"}
                            >
                              <button
                                type="button"
                                className="cy-mcp-tool-trigger"
                                aria-expanded={isOpen}
                                onClick={() => toggleTool(toolKey)}
                              >
                                <div className="cy-mcp-tool-trigger-main">
                                  <span className="cy-mcp-tool-icon" aria-hidden="true">
                                    <IconWrench size={13} />
                                  </span>
                                  <div className="cy-mcp-tool-text">
                                    <div className="cy-mcp-tool-name-row">
                                      <span className="cy-mcp-tool-name">{tool.name}</span>
                                      {tool.title && tool.title !== tool.name && (
                                        <span className="cy-mcp-tool-title">
                                          {tool.title}
                                        </span>
                                      )}
                                    </div>
                                    {!isOpen && tool.description && (
                                      <span className="cy-mcp-tool-preview">
                                        {tool.description}
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <span
                                  className="cy-mcp-tool-chevron"
                                  aria-hidden="true"
                                >
                                  <IconChevronDown size={15} />
                                </span>
                              </button>

                              <div
                                className="cy-accordion-body"
                                data-open={isOpen ? "true" : "false"}
                              >
                                <div className="cy-accordion-inner">
                                  {isOpen && (
                                    <div className="cy-mcp-tool-details">
                                      {tool.description && (
                                        <p className="cy-mcp-tool-desc">
                                          {tool.description}
                                        </p>
                                      )}

                                      <div className="cy-mcp-schema-box">
                                        <div className="cy-mcp-schema-head">
                                          <span className="cy-mcp-schema-label">
                                            <IconFileCode size={12} />
                                            <span>{t("mcp.schemaLabel")}</span>
                                          </span>
                                          <button
                                            type="button"
                                            className="cy-btn cy-btn-sm cy-btn-ghost"
                                            onClick={() =>
                                              void handleCopyText(toolKey, schemaText)
                                            }
                                          >
                                            {isCopied ? (
                                              <IconCheck size={12} />
                                            ) : (
                                              <IconCopy size={12} />
                                            )}
                                            <span>
                                              {isCopied
                                                ? t("app.copied")
                                                : t("mcp.copySchema")}
                                            </span>
                                          </button>
                                        </div>
                                        <pre className="cy-mcp-schema-pre">
                                          <code>
                                            {renderHighlightedJson(schemaText)}
                                          </code>
                                        </pre>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}

                {/* RESOURCES SUB-TAB */}
                {subTab === "resources" && (
                  <>
                    {selectedResources.length === 0 && selectedTemplates.length === 0 ? (
                      <div className="cy-eco-empty">
                        <div className="cy-eco-empty-icon">
                          <IconDatabase size={20} />
                        </div>
                        <p className="cy-eco-empty-text">{t("mcp.noResources")}</p>
                      </div>
                    ) : (
                      <div className="cy-mcp-resource-list">
                        {selectedResources.map((res) => {
                          const resKey = `res::${selectedServer.name}::${res.uri}`;
                          const isCopied = copiedKey === resKey;
                          const sizeLabel = formatBytes(res.size);

                          return (
                            <article key={resKey} className="cy-mcp-resource-card">
                              <div className="cy-mcp-resource-head">
                                <div className="cy-mcp-resource-name-wrap">
                                  <IconDatabase size={14} />
                                  <span className="cy-mcp-resource-name">
                                    {res.title || res.name}
                                  </span>
                                  {res.title && res.title !== res.name && (
                                    <span className="cy-eco-chip cy-eco-chip-mono">
                                      {res.name}
                                    </span>
                                  )}
                                </div>
                                <div
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: 6,
                                    flexShrink: 0,
                                  }}
                                >
                                  {res.mimeType && (
                                    <span className="cy-eco-chip cy-eco-chip-mono">
                                      {res.mimeType}
                                    </span>
                                  )}
                                  {sizeLabel && (
                                    <span className="cy-eco-chip">{sizeLabel}</span>
                                  )}
                                </div>
                              </div>

                              <div className="cy-mcp-resource-uri-row">
                                <span
                                  className="cy-mcp-resource-uri"
                                  title={res.uri}
                                >
                                  {res.uri}
                                </span>
                                <button
                                  type="button"
                                  className="cy-icon-btn"
                                  title={isCopied ? t("app.copied") : t("app.copy")}
                                  aria-label={isCopied ? t("app.copied") : t("app.copy")}
                                  onClick={() => void handleCopyText(resKey, res.uri)}
                                >
                                  {isCopied ? (
                                    <IconCheck size={13} />
                                  ) : (
                                    <IconCopy size={13} />
                                  )}
                                </button>
                              </div>

                              {res.description && (
                                <p className="cy-mcp-resource-desc">{res.description}</p>
                              )}
                            </article>
                          );
                        })}

                        {selectedTemplates.map((tpl) => {
                          const tplKey = `tpl::${selectedServer.name}::${tpl.uriTemplate}`;
                          const isCopied = copiedKey === tplKey;

                          return (
                            <article key={tplKey} className="cy-mcp-resource-card">
                              <div className="cy-mcp-resource-head">
                                <div className="cy-mcp-resource-name-wrap">
                                  <IconFileCode size={14} />
                                  <span className="cy-mcp-resource-name">
                                    {tpl.name}
                                  </span>
                                </div>
                                {tpl.mimeType && (
                                  <span className="cy-eco-chip cy-eco-chip-mono">
                                    {tpl.mimeType}
                                  </span>
                                )}
                              </div>

                              <div className="cy-mcp-resource-uri-row">
                                <span
                                  className="cy-mcp-resource-uri"
                                  title={tpl.uriTemplate}
                                >
                                  {tpl.uriTemplate}
                                </span>
                                <button
                                  type="button"
                                  className="cy-icon-btn"
                                  title={isCopied ? t("app.copied") : t("app.copy")}
                                  aria-label={isCopied ? t("app.copied") : t("app.copy")}
                                  onClick={() =>
                                    void handleCopyText(tplKey, tpl.uriTemplate)
                                  }
                                >
                                  {isCopied ? (
                                    <IconCheck size={13} />
                                  ) : (
                                    <IconCopy size={13} />
                                  )}
                                </button>
                              </div>

                              {tpl.description && (
                                <p className="cy-mcp-resource-desc">{tpl.description}</p>
                              )}
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
