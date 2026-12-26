import { translate as translateUi } from "../../i18n";
import { PageSearch } from "./PageSearch";
import { useDeleteConfirmation } from "./useDeleteConfirmation";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  LocalProject,
  StatusTone,
  V1ExtensionsCatalog,
  V1McpEntry,
  V1Model,
  V1Plugin,
  V1PluginPreviewResponse,
  V1PluginReportEntry,
  V1Skill,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import type { ShowReferences } from "../ExtensionUsageDialog";
import { ComputerUseSession } from "./ComputerUseSession";
import { QqBridgePanel } from "./QqBridgePanel";
import {
  STEALTH_PLUGIN_ID,
  StealthPluginPanel,
  readStealthPluginConfig,
  type DesktopPluginDescriptor,
  type StealthPluginState,
} from "../Stealth";
import { desktopBridge, hasDesktopBridge } from "../../lib/ipc";
import { v1Api } from "../../lib/v1Client";
import { cn } from "../../lib/format";
import {
  IconAlert,
  IconBook,
  IconCheck,
  IconEyeOff,
  IconFolderPlus,
  IconGlobe,
  IconPlug,
  IconPuzzle,
  IconRefresh,
  IconShield,
  IconSparkles,
  IconTerminal,
  IconTrash,
  IconX,
} from "../Icons";
import "../../styles/ecosystem.css";

export interface PluginsPageProps {
  developerMode?: boolean;
  active?: boolean;
  projects: LocalProject[];
  activeWorkspace: string;
  models?: V1Model[];
  onShowReferences?: ShowReferences;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
  v1RefreshNonce?: number;
  focusPluginRequest?: { id: string; nonce: number } | null;
}

interface PendingPluginPreview {
  directory: string;
  data: V1PluginPreviewResponse;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return String(err ?? "");
}

function getMonogram(label: string): string {
  const clean = label.trim();
  if (!clean) return "?";
  const words = clean.split(/[\s\-_/@]+/).filter(Boolean);
  if (
    words.length >= 2 &&
    /^[A-Za-z0-9]/.test(words[0]) &&
    /^[A-Za-z0-9]/.test(words[1])
  ) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return Array.from(clean).slice(0, 2).join("").toUpperCase();
}

function normalizePluginReport(
  raw: V1Plugin["report"]
): V1PluginReportEntry[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.filter(
      (item): item is V1PluginReportEntry =>
        Boolean(item && typeof item === "object")
    );
  }
  if (typeof raw === "object") {
    const out: V1PluginReportEntry[] = [];
    for (const [key, val] of Object.entries(raw)) {
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        out.push({
          kind: typeof rec.kind === "string" ? rec.kind : key,
          name: typeof rec.name === "string" ? rec.name : key,
          status: typeof rec.status === "string" ? rec.status : "requires_adapter",
          detail: typeof rec.detail === "string" ? rec.detail : JSON.stringify(rec),
        });
      } else if (Array.isArray(val)) {
        for (const entry of val) {
          if (entry && typeof entry === "object") {
            const rec = entry as Record<string, unknown>;
            out.push({
              kind: typeof rec.kind === "string" ? rec.kind : key,
              name: typeof rec.name === "string" ? rec.name : key,
              status: typeof rec.status === "string" ? rec.status : "requires_adapter",
              detail: typeof rec.detail === "string" ? rec.detail : "",
            });
          } else if (typeof entry === "string") {
            out.push({
              kind: key,
              name: entry,
              status: "requires_adapter",
              detail: entry,
            });
          }
        }
      } else if (typeof val === "string") {
        out.push({
          kind: key,
          name: key,
          status: "requires_adapter",
          detail: val,
        });
      }
    }
    return out;
  }
  return [];
}

function reportStatusTone(status: string): StatusTone {
  switch (status) {
    case "available":
      return "done";
    case "authorization_required":
    case "requires_configuration":
      return "warn";
    case "requires_adapter":
    default:
      return "idle";
  }
}

function renderMcpTransportDetails(
  entry: V1McpEntry,
  t: (key: string) => string
): React.ReactNode {
  const tr = entry.spec.transport;
  if (tr.type === "stdio") {
    const envEntries = Object.entries(tr.env || {});
    const fullCmd = [tr.command, ...(tr.args || [])].join(" ");
    return (
      <div className="cy-v1-mcp-inspect-body">
        <div className="cy-v1-mcp-cmd-box cy-mono" title={fullCmd}>
          <IconTerminal size={12} />
          <span>{fullCmd}</span>
        </div>
        {tr.cwd ? (
          <div className="cy-v1-kv-row">
            <span className="cy-v1-kv-key">cwd</span>
            <code className="cy-v1-kv-val cy-mono">{tr.cwd}</code>
          </div>
        ) : null}
        {envEntries.length > 0 ? (
          <div className="cy-v1-env-list">
            {envEntries.map(([k, v]) => (
              <span key={k} className="cy-tag cy-mono">
                {k} = ${`{${v}}`}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  const headerEntries = Object.entries(tr.headers_env || {});
  return (
    <div className="cy-v1-mcp-inspect-body">
      <div className="cy-v1-mcp-cmd-box cy-mono" title={tr.url}>
        <IconGlobe size={12} />
        <span>{tr.url}</span>
      </div>
      <div className="cy-v1-env-list">
        {tr.bearer_env ? (
          <span className="cy-tag cy-mono" data-tone="active">
            Bearer: ${`{${tr.bearer_env}}`}
          </span>
        ) : null}
        {headerEntries.map(([k, v]) => (
          <span key={k} className="cy-tag cy-mono">
            {k}: ${`{${v}}`}
          </span>
        ))}
        {tr.oauth ? (
          <span className="cy-tag" data-tone="warn">
            {t("mcp.authOauth")}
            {tr.oauth.client_id ? ` · ${tr.oauth.client_id}` : ""}
            {tr.oauth.scopes && tr.oauth.scopes.length > 0
              ? ` (${tr.oauth.scopes.join(", ")})`
              : ""}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function PluginsPage({
  developerMode = false,
  active = true,
  models = [],
  onShowReferences,
  onNotify,
  v1RefreshNonce,
  focusPluginRequest,
}: PluginsPageProps) {
  const { t, locale } = useI18n();

  const [catalog, setCatalog] = useState<V1ExtensionsCatalog>({
    skills: [],
    mcp_servers: [],
    plugins: [],
  });
  const [desktopPlugins, setDesktopPlugins] = useState<DesktopPluginDescriptor[]>([]);
  const [connectingPluginId, setConnectingPluginId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  // Import Preview -> Commit workflow
  const [previewing, setPreviewing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [pendingPreview, setPendingPreview] = useState<PendingPluginPreview | null>(
    null
  );

  // Selected plugin detail drawer
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(
    () => focusPluginRequest?.id ?? null
  );

  useEffect(() => {
    if (focusPluginRequest?.id) {
      setSearchQuery("");
      setSelectedPluginId(focusPluginRequest.id);
    }
  }, [focusPluginRequest]);

  // 2-step delete confirmation
  const { pending: confirmDeleteId, confirm: confirmDelete, clear: clearDelete } = useDeleteConfirmation();
  useEffect(() => { clearDelete(); }, [selectedPluginId, clearDelete]);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const reqIdRef = useRef(0);

  const loadCatalog = useCallback(async (manual = false) => {
    if (!hasDesktopBridge()) {
      setLoading(false);
      return;
    }
    const seq = ++reqIdRef.current;
    if (manual) {
      setRefreshing(true);
    } else {
      setLoading((prev) => prev || catalog.plugins.length === 0);
    }
    setFetchError("");

    try {
      const [res, desktopList] = await Promise.all([
        v1Api.getExtensions(),
        window.desktopPlugins?.list().catch(() => []) ?? Promise.resolve([]),
      ]);
      if (seq !== reqIdRef.current) return;
      setCatalog({
        skills: Array.isArray(res?.skills) ? res.skills : [],
        mcp_servers: Array.isArray(res?.mcp_servers) ? res.mcp_servers : [],
        plugins: Array.isArray(res?.plugins)
          ? [...res.plugins].sort((a, b) => a.name.localeCompare(b.name))
          : [],
      });
      setDesktopPlugins(Array.isArray(desktopList) ? desktopList : []);
    } catch (err) {
      if (seq !== reqIdRef.current) return;
      setFetchError(errorMessage(err));
    } finally {
      if (seq === reqIdRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void loadCatalog(false);
  }, [loadCatalog, v1RefreshNonce]);

  useEffect(() => {
    return window.desktopPlugins?.onEvent(STEALTH_PLUGIN_ID, (event, payload) => {
      if (event !== "state" || !payload || typeof payload !== "object") return;
      const nextState = payload as StealthPluginState;
      setDesktopPlugins((prev) =>
        prev.map((item) =>
          item.id === STEALTH_PLUGIN_ID
            ? { ...item, connected: Boolean(nextState.connected), state: nextState }
            : item
        )
      );
    });
  }, []);

  const syncDesktopPlugin = useCallback((updated: DesktopPluginDescriptor) => {
    setDesktopPlugins((prev) =>
      prev.map((item) => (item.id === updated.id ? updated : item))
    );
  }, []);

  const handleToggleDesktopPlugin = useCallback(
    async (plugin: DesktopPluginDescriptor, e?: React.MouseEvent) => {
      e?.stopPropagation();
      if (connectingPluginId || !window.desktopPlugins) return;
      setConnectingPluginId(plugin.id);
      try {
        const updated = plugin.connected
          ? await window.desktopPlugins.disconnect(plugin.id)
          : await window.desktopPlugins.connect(
              plugin.id,
              plugin.id === STEALTH_PLUGIN_ID ? readStealthPluginConfig() : undefined
            );
        syncDesktopPlugin(updated);
        onNotify?.(
          updated.connected
            ? `${plugin.name}已连接，现可直接使用`
            : `${plugin.name}已断开连接`,
          "success"
        );
      } catch (err) {
        onNotify?.(errorMessage(err), "error");
      } finally {
        setConnectingPluginId(null);
      }
    },
    [connectingPluginId, onNotify, syncDesktopPlugin]
  );

  // Close drawer on Escape
  useEffect(() => {
    if (!selectedPluginId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedPluginId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedPluginId]);

  const skillById = useMemo(() => {
    const map = new Map<string, V1Skill>();
    for (const s of catalog.skills) {
      map.set(s.id, s);
      if (s.name && !map.has(s.name)) map.set(s.name, s);
    }
    return map;
  }, [catalog.skills]);

  const mcpById = useMemo(() => {
    const map = new Map<string, V1McpEntry>();
    for (const m of catalog.mcp_servers) {
      map.set(m.id, m);
      if (m.spec?.name && !map.has(m.spec.name)) map.set(m.spec.name, m);
    }
    return map;
  }, [catalog.mcp_servers]);

  const plugins = catalog.plugins;

  const filteredPlugins = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return plugins;
    return plugins.filter((p) => {
      const linkedSkillNames = (p.skills || [])
        .map((id) => skillById.get(id)?.name || id)
        .join(" ");
      const linkedMcpNames = (p.mcp_servers || [])
        .map((id) => mcpById.get(id)?.spec?.name || id)
        .join(" ");
      const hay = [
        p.id,
        p.name,
        p.description,
        p.format || "",
        linkedSkillNames,
        linkedMcpNames,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [plugins, searchQuery, skillById, mcpById]);

  const filteredDesktopPlugins = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return desktopPlugins;
    return desktopPlugins.filter((p) =>
      [p.id, p.name, p.description, p.category, ...(p.capabilities || [])]
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }, [desktopPlugins, searchQuery]);

  const selectedPlugin = useMemo(() => {
    if (!selectedPluginId) return null;
    return plugins.find((p) => p.id === selectedPluginId) ?? null;
  }, [plugins, selectedPluginId]);

  const selectedDesktopPlugin = useMemo(() => {
    if (!selectedPluginId) return null;
    return desktopPlugins.find((p) => p.id === selectedPluginId) ?? null;
  }, [desktopPlugins, selectedPluginId]);

  const reportStatusLabel = useCallback(
    (status: string): string => {
      switch (status) {
        case "available":
          return t("plugins.accessible");
        case "authorization_required":
          return t("plugins.notAccessible");
        case "requires_configuration":
          return t("v1.legacyStatusNeedsConfig");
        case "requires_adapter":
          return "requires_adapter";
        default:
          return status;
      }
    },
    [t]
  );

  const handleStartPluginImport = useCallback(async () => {
    if (previewing || committing) return;
    try {
      const picked = await desktopBridge.pickFolder();
      if (picked.canceled || !picked.path) return;
      const directory = picked.path.trim();
      setPreviewing(true);
      const preview = await v1Api.previewPlugin(directory);
      if (!preview.preview_digest) throw new Error(t("v1.pluginPreviewDigestMissing"));
      setPendingPreview({ directory, data: preview });
    } catch (err) {
      onNotify?.(errorMessage(err), "error");
    } finally {
      setPreviewing(false);
    }
  }, [committing, onNotify, previewing, t]);

  const handleConfirmPluginImport = useCallback(async () => {
    if (!pendingPreview || committing) return;
    setCommitting(true);
    try {
      const created = await v1Api.installPlugin(
        pendingPreview.directory,
        pendingPreview.data.preview_digest
      );
      setPendingPreview(null);
      await loadCatalog(true);
      if (created?.id) {
        setSearchQuery("");
        setSelectedPluginId(created.id);
      }
      onNotify?.(
        t("plugins.pluginInstalled", { name: created?.name || pendingPreview.data.plugin.name }),
        "success"
      );
    } catch (err) {
      setPendingPreview(null);
      onNotify?.(errorMessage(err), "error");
    } finally {
      setCommitting(false);
    }
  }, [committing, loadCatalog, onNotify, pendingPreview, t]);

  const handleDeletePlugin = useCallback(
    async (plugin: V1Plugin) => {
      if (deletingId) return;

      setDeletingId(plugin.id);
      try {
        await v1Api.removeExtension("plugins", plugin.id);
        if (selectedPluginId === plugin.id) {
          setSelectedPluginId(null);
        }
        await loadCatalog(true);
        onNotify?.(t("plugins.pluginUninstalled"), "success");
      } catch (err) {
        if (await onShowReferences?.("plugins", plugin.id, plugin.name)) return;
        onNotify?.(errorMessage(err), "error");
      } finally {
        setDeletingId(null);
      }
    },
    [deletingId, loadCatalog, onNotify, onShowReferences, selectedPluginId, t]
  );

  const previewReport = useMemo(
    () => (pendingPreview ? normalizePluginReport(pendingPreview.data.plugin.report) : []),
    [pendingPreview]
  );

  const selectedReport = useMemo(
    () => (selectedPlugin ? normalizePluginReport(selectedPlugin.report) : []),
    [selectedPlugin]
  );

  return (
    <div className="cy-eco-page">
      {/* Page Header */}
      <header className="cy-eco-header">
        <div className="cy-eco-header-top">
          <div className="cy-eco-title-group">
            <div className="cy-eco-icon-badge" aria-hidden="true">
              <IconPuzzle size={20} />
            </div>
            <div className="cy-eco-title-copy">
              <h1 className="cy-eco-title">{t("plugins.title")}</h1>
              <p className="cy-eco-subtitle">{t("plugins.subtitle")}</p>
            </div>
          </div>

          <div className="cy-eco-header-actions">
            <button
              type="button"
              className="cy-btn cy-btn-mint cy-btn-sm"
              disabled={previewing || committing}
              onClick={() => void handleStartPluginImport()}
            >
              {previewing ? (
                <IconRefresh size={13} className="cy-spin" />
              ) : (
                <IconFolderPlus size={13} />
              )}
              <span>{t("v1.extInstallPlugin")}</span>
            </button>

            <button
              type="button"
              className="cy-btn cy-btn-sm cy-btn-icon"
              disabled={refreshing || loading}
              onClick={() => void loadCatalog(true)}
              title={t("plugins.refresh")}
              aria-label={t("plugins.refresh")}
            >
              <IconRefresh
                size={13}
                className={cn((refreshing || loading) && "cy-spin")}
              />
            </button>
          </div>
        </div>

        {/* Search & Summary Strip */}
        <div className="cy-eco-toolbar">
          <PageSearch value={searchQuery} onChange={setSearchQuery} placeholder={t("plugins.searchPlaceholder")} />

          <div className="cy-mcp-inspector-meta">
            <span className="cy-eco-chip cy-eco-chip-mint">
              <IconPuzzle size={11} />
              {t("plugins.tabInstalled")} · {catalog.plugins.length + desktopPlugins.length}
            </span>
            <span className="cy-eco-chip">
              <IconBook size={11} />
              {t("plugins.skillsIncluded", { count: catalog.skills.length })}
            </span>
            <span className="cy-eco-chip">
              <IconPlug size={11} />
              {t("plugins.mcpIncluded", { count: catalog.mcp_servers.length })}
            </span>
          </div>
        </div>
      </header>

      {/* Main Workspace */}
      <div className="cy-plugin-workspace">
        <div className="cy-plugin-catalog">
          {/* Fetch Error Banner */}
          {fetchError ? (
            <div className="cy-eco-banner-stack">
              <div className="cy-alert" role="alert">
                <div className="cy-eco-alert-content">
                  <IconAlert size={15} />
                  <span>{fetchError}</span>
                </div>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  onClick={() => void loadCatalog(true)}
                >
                  {t("app.retry")}
                </button>
              </div>
            </div>
          ) : null}

          {/* Step 1 -> Step 2 Plugin Import Preview & Security Inspection Card */}
          {pendingPreview ? (
            <section
              className="cy-card cy-v1-preview-card"
              aria-label={t("v1.extPreviewTitle")}
            >
              <div className="cy-card-head">
                <div className="cy-v1-preview-head-copy">
                  <div className="cy-card-title-row">
                    <span className="cy-tag" data-tone="mint">
                      <IconShield size={11} />
                      <span>{t("v1.extPreviewTitle")}</span>
                    </span>
                    <h2 className="cy-card-title">{pendingPreview.data.plugin.name}</h2>
                    {pendingPreview.data.plugin.format ? (
                      <span className="cy-tag cy-mono" data-tone="accent">
                        {pendingPreview.data.plugin.format}
                      </span>
                    ) : null}
                  </div>
                  {pendingPreview.data.plugin.description ? (
                    <p className="cy-card-subtitle">
                      {pendingPreview.data.plugin.description}
                    </p>
                  ) : null}
                  <div className="cy-v1-preview-path cy-mono" title={pendingPreview.directory}>
                    {pendingPreview.directory}
                  </div>
                </div>

                <div className="cy-v1-preview-actions">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={committing}
                    onClick={() => setPendingPreview(null)}
                  >
                    {t("v1.extPreviewCancel")}
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-mint cy-btn-sm"
                    disabled={committing}
                    onClick={() => void handleConfirmPluginImport()}
                  >
                    {committing ? (
                      <IconRefresh size={12} className="cy-spin" />
                    ) : (
                      <IconCheck size={12} />
                    )}
                    <span>{t("v1.extPreviewConfirm")}</span>
                  </button>
                </div>
              </div>

              {/* Discovered Skills */}
              {pendingPreview.data.skills.length > 0 ? (
                <div className="cy-v1-preview-section">
                  <h3 className="cy-card-section-label">
                    <IconBook size={13} />
                    <span>
                      {t("plugins.skillsIncluded", {
                        count: pendingPreview.data.skills.length,
                      })}
                    </span>
                  </h3>
                  <div className="cy-v1-preview-list">
                    {pendingPreview.data.skills.map((sk) => (
                      <div key={sk.id || sk.name} className="cy-v1-preview-item">
                        <div className="cy-v1-preview-item-head">
                          <strong>{sk.name}</strong>
                          {sk.directory || sk.path ? (
                            <span className="cy-mono cy-v1-muted-path">
                              {sk.directory || sk.path}
                            </span>
                          ) : null}
                        </div>
                        {sk.description ? (
                          <p className="cy-v1-preview-item-desc">{sk.description}</p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Discovered MCP Servers (explicit command, args, env, url inspection) */}
              {pendingPreview.data.mcp_servers.length > 0 ? (
                <div className="cy-v1-preview-section">
                  <h3 className="cy-card-section-label">
                    <IconPlug size={13} />
                    <span>
                      {t("plugins.mcpIncluded", {
                        count: pendingPreview.data.mcp_servers.length,
                      })}
                    </span>
                  </h3>
                  <div className="cy-v1-preview-list">
                    {pendingPreview.data.mcp_servers.map((entry) => (
                      <div key={entry.id || entry.spec.name} className="cy-v1-preview-item">
                        <div className="cy-v1-preview-item-head">
                          <strong>{entry.spec.name}</strong>
                          <span
                            className="cy-tag cy-mono"
                            data-tone={
                              entry.spec.transport.type === "http" ? "active" : "mint"
                            }
                          >
                            {entry.spec.transport.type}
                          </span>
                        </div>
                        {renderMcpTransportDetails(entry, t)}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Component Compatibility Report */}
              {previewReport.length > 0 ? (
                <div className="cy-v1-preview-section">
                  <h3 className="cy-card-section-label">
                    <IconAlert size={13} />
                    <span>{t("v1.extPreviewTitle")}</span>
                    <span className="cy-tag cy-tabular">{previewReport.length}</span>
                  </h3>
                  <div className="cy-v1-report-list">
                    {previewReport.map((item, idx) => (
                      <div
                        key={`${item.kind}-${item.name}-${idx}`}
                        className="cy-v1-report-row"
                      >
                        <div className="cy-v1-report-row-top">
                          <span className="cy-tag cy-mono">{item.kind}</span>
                          <strong className="cy-v1-report-name">{item.name}</strong>
                          <span
                            className="cy-tag"
                            data-tone={reportStatusTone(item.status)}
                            title={item.status}
                          >
                            {reportStatusLabel(item.status)}
                          </span>
                        </div>
                        {item.detail ? (
                          <p className="cy-v1-report-detail">{item.detail}</p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}

          {/* Installed Plugins Catalog Grid */}
          {loading && catalog.plugins.length === 0 && desktopPlugins.length === 0 ? (
            <div className="cy-eco-skeleton-grid">
              {Array.from({ length: 4 }).map((_, idx) => (
                <div key={idx} className="cy-eco-skeleton-card">
                  <div className="cy-skeleton" style={{ height: 22, width: "58%" }} />
                  <div className="cy-skeleton" style={{ height: 34, width: "92%" }} />
                  <div className="cy-skeleton" style={{ height: 18, width: "44%" }} />
                </div>
              ))}
            </div>
          ) : filteredPlugins.length === 0 && filteredDesktopPlugins.length === 0 ? (
            <div className="cy-eco-empty">
              <div className="cy-eco-empty-icon">
                <IconPuzzle size={24} />
              </div>
              <p className="cy-eco-empty-text">{t("plugins.noPlugins")}</p>
              {searchQuery.trim() && <button className="cy-btn cy-btn-sm" type="button"
                onClick={() => setSearchQuery("")}>{t("common.clear")}</button>}
              <button
                type="button"
                className="cy-btn cy-btn-mint cy-btn-sm"
                disabled={previewing || committing}
                onClick={() => void handleStartPluginImport()}
              >
                <IconFolderPlus size={13} />
                <span>{t("v1.extInstallPlugin")}</span>
              </button>
            </div>
          ) : (
            <div className="cy-plugin-grid">
              {filteredDesktopPlugins.map((dp) => {
                const isSelected = selectedDesktopPlugin?.id === dp.id;
                const isConnecting = connectingPluginId === dp.id;
                const isHidden = Boolean(dp.connected && dp.state?.hidden);
                return (
                  <div
                    key={dp.id}
                    role="button"
                    tabIndex={0}
                    className={cn(
                      "cy-plugin-card",
                      "is-builtin",
                      isSelected && "is-selected"
                    )}
                    onClick={() => setSelectedPluginId(dp.id)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedPluginId(dp.id);
                      }
                    }}
                  >
                    <div className="cy-plugin-card-head">
                      <span className="cy-plugin-avatar is-builtin" aria-hidden="true">
                        {dp.id === STEALTH_PLUGIN_ID ? (
                          <IconEyeOff size={18} />
                        ) : (
                          getMonogram(dp.name)
                        )}
                      </span>
                      <div className="cy-plugin-card-identity">
                        <div className="cy-plugin-card-name-row">
                          <h3 className="cy-plugin-card-name" title={dp.name}>
                            {dp.name}
                          </h3>
                        </div>
                        <span className="cy-plugin-card-meta cy-mono">{dp.id}</span>
                      </div>
                    </div>

                    <p className="cy-plugin-card-desc">{dp.description}</p>

                    <div className="cy-plugin-card-badges">
                      <span className="cy-tag" data-tone="accent">
                        <IconSparkles size={10} />
                        <span>桌面插件</span>
                      </span>
                      <span
                        className="cy-tag"
                        data-tone={dp.connected ? (isHidden ? "warn" : "mint") : "idle"}
                      >
                        <span>
                          {dp.connected ? (isHidden ? "已连接 · 已隐藏" : "已连接 · 使用中") : "未连接"}
                        </span>
                      </span>
                    </div>

                    <div className="cy-plugin-card-footer">
                      <span className="cy-plugin-card-source">
                        {dp.shortcut ? `快捷键 ${dp.shortcut}` : "连接即用"}
                      </span>
                      <div className="cy-plugin-card-actions">
                        <button
                          type="button"
                          className={cn(
                            "cy-btn cy-btn-sm",
                            dp.connected ? "" : "cy-btn-mint"
                          )}
                          disabled={isConnecting}
                          onClick={(e) => void handleToggleDesktopPlugin(dp, e)}
                        >
                          <IconPlug size={12} />
                          <span>
                            {isConnecting
                              ? "处理中…"
                              : dp.connected
                                ? "断开连接"
                                : "一键连接"}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
              {filteredPlugins.map((plugin) => {
                const isSelected = selectedPlugin?.id === plugin.id;
                const reportEntries = normalizePluginReport(plugin.report);
                const warnCount = reportEntries.filter(
                  (r) =>
                    r.status === "authorization_required" ||
                    r.status === "requires_configuration"
                ).length;
                const adapterCount = reportEntries.filter(
                  (r) => r.status === "requires_adapter"
                ).length;
                const isConfirming = confirmDeleteId === plugin.id;

                return (
                  <div
                    key={plugin.id}
                    role="button"
                    tabIndex={0}
                    className={cn(
                      "cy-plugin-card",
                      plugin.format === "builtin" && "is-builtin",
                      isSelected && "is-selected"
                    )}
                    onClick={() => setSelectedPluginId(plugin.id)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedPluginId(plugin.id);
                      }
                    }}
                  >
                    <div className="cy-plugin-card-head">
                      <span
                        className={cn(
                          "cy-plugin-avatar",
                          plugin.format === "builtin" && "is-builtin"
                        )}
                        aria-hidden="true"
                      >
                        {getMonogram(plugin.name)}
                      </span>
                      <div className="cy-plugin-card-identity">
                        <div className="cy-plugin-card-name-row">
                          <h3 className="cy-plugin-card-name" title={plugin.name}>
                            {plugin.name}
                          </h3>
                        </div>
                        <span className="cy-plugin-card-meta cy-mono">{plugin.id}</span>
                      </div>
                    </div>

                    <p className="cy-plugin-card-desc">
                      {plugin.description || t("plugins.detailsTitle")}
                    </p>

                    <div className="cy-plugin-card-badges">
                      {plugin.format === "builtin" ? (
                        <span className="cy-tag" data-tone="mint">
                          <IconSparkles size={10} />
                          <span>{t("plugins.builtinBadge")}</span>
                        </span>
                      ) : plugin.format ? (
                        <span className="cy-tag cy-mono" data-tone="accent">
                          {plugin.format}
                        </span>
                      ) : null}
                      {plugin.enabled_by_default === "coordinator" ? (
                        <span className="cy-tag" data-tone="accent">
                          <IconCheck size={10} />
                          <span>
                            {translateUi(locale, "ui.AutoInGlobal")}
                          </span>
                        </span>
                      ) : null}
                      {plugin.format !== "builtin" && <span className="cy-tag cy-tabular" data-tone="mint">
                        <IconBook size={10} />
                        <span>{plugin.skills?.length || 0}</span>
                      </span>}
                      {plugin.format !== "builtin" && <span className="cy-tag cy-tabular" data-tone="active">
                        <IconPlug size={10} />
                        <span>{plugin.mcp_servers?.length || 0}</span>
                      </span>}
                      {warnCount > 0 ? (
                        <span className="cy-tag cy-tabular" data-tone="warn">
                          <IconAlert size={10} />
                          <span>{warnCount}</span>
                        </span>
                      ) : null}
                      {adapterCount > 0 ? (
                        <span className="cy-tag cy-tabular" data-tone="idle">
                          {adapterCount}
                        </span>
                      ) : null}
                    </div>

                    {plugin.format !== "builtin" ? (
                      <div className="cy-plugin-card-footer">
                        <span className="cy-plugin-card-source">
                          {t("plugins.installedBadge")}
                        </span>
                        <div className="cy-plugin-card-actions">
                          <button
                            type="button"
                            className={cn(
                              "cy-btn cy-btn-sm",
                              isConfirming ? "cy-btn-danger" : ""
                            )}
                            disabled={deletingId === plugin.id}
                            onClick={e => { if (confirmDelete(e, plugin.id)) void handleDeletePlugin(plugin); }}
                          >
                            <IconTrash size={12} />
                            <span>
                              {isConfirming
                                ? t("models.confirmDelete")
                                : t("app.delete")}
                            </span>
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Detail Drawer for Selected Plugin */}
        {selectedPlugin ? (
          <aside
            className="cy-plugin-detail"
            aria-label={t("plugins.detailsTitle")}
          >
            <div className="cy-plugin-detail-head">
              <div className="cy-plugin-detail-top">
                <div className="cy-plugin-detail-brand">
                  <span
                    className="cy-plugin-avatar cy-plugin-avatar-lg"
                    aria-hidden="true"
                  >
                    {getMonogram(selectedPlugin.name)}
                  </span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <h2 className="cy-plugin-detail-title">{selectedPlugin.name}</h2>
                    {selectedPlugin.format !== "builtin" && !selectedPlugin.snapshot ? (
                      <p className="cy-plugin-card-desc">{t("plugins.legacySource")}</p>
                    ) : null}
                    <div className="cy-plugin-detail-sub">
                      <span className="cy-mono">{selectedPlugin.id}</span>
                      {selectedPlugin.format === "builtin" ? (
                        <span className="cy-tag" data-tone="mint">
                          <IconSparkles size={10} />
                          <span>{t("plugins.builtinBadge")}</span>
                        </span>
                      ) : selectedPlugin.format ? (
                        <span className="cy-tag cy-mono" data-tone="accent">
                          {selectedPlugin.format}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  className="cy-icon-btn"
                  aria-label={t("app.close")}
                  onClick={() => setSelectedPluginId(null)}
                >
                  <IconX size={15} />
                </button>
              </div>

              {selectedPlugin.format !== "builtin" && <div className="cy-plugin-detail-actions">
                <button
                  type="button"
                  className={cn(
                    "cy-btn cy-btn-sm",
                    confirmDeleteId === "detail:" + selectedPlugin.id ? "cy-btn-danger" : ""
                  )}
                  disabled={deletingId === selectedPlugin.id}
                  onClick={e => { if (confirmDelete(e, "detail:" + selectedPlugin.id)) void handleDeletePlugin(selectedPlugin); }}
                >
                  <IconTrash size={12} />
                  <span>
                    {confirmDeleteId === "detail:" + selectedPlugin.id
                      ? t("models.confirmDelete")
                      : t("plugins.uninstall")}
                  </span>
                </button>
              </div>}
            </div>

            <div className="cy-plugin-detail-body">
              {selectedPlugin.id === "computer-use-ultra" ? (
                <ComputerUseSession active={active} />
              ) : selectedPlugin.id === "qq-bridge" ? (
                <QqBridgePanel active={active} developerMode={developerMode} onNotify={onNotify} />
              ) : <>
              {selectedPlugin.description ? (
                <p className="cy-plugin-detail-desc">{selectedPlugin.description}</p>
              ) : null}

              {/* Linked Skills */}
              <div className="cy-plugin-detail-section">
                <h3 className="cy-plugin-detail-sec-title">
                  <IconBook size={13} />
                  <span>
                    {t("plugins.skillsIncluded", {
                      count: selectedPlugin.skills?.length || 0,
                    })}
                  </span>
                </h3>
                {(selectedPlugin.skills?.length || 0) === 0 ? (
                  <p className="cy-roots-hint">{t("skills.noSkills")}</p>
                ) : (
                  <div className="cy-plugin-detail-list">
                    {selectedPlugin.skills.map((skillRef) => {
                      const resolved = skillById.get(skillRef);
                      return (
                        <div key={skillRef} className="cy-v1-preview-item">
                          <div className="cy-v1-preview-item-head">
                            <strong>{resolved?.name || skillRef}</strong>
                            {resolved?.id ? (
                              <span className="cy-tag cy-mono">{resolved.id}</span>
                            ) : null}
                          </div>
                          {resolved?.description ? (
                            <p className="cy-v1-preview-item-desc">
                              {resolved.description}
                            </p>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Linked MCP Servers */}
              <div className="cy-plugin-detail-section">
                <h3 className="cy-plugin-detail-sec-title">
                  <IconPlug size={13} />
                  <span>
                    {t("plugins.mcpIncluded", {
                      count: selectedPlugin.mcp_servers?.length || 0,
                    })}
                  </span>
                </h3>
                {(selectedPlugin.mcp_servers?.length || 0) === 0 ? (
                  <p className="cy-roots-hint">{t("mcp.noServers")}</p>
                ) : (
                  <div className="cy-plugin-detail-list">
                    {selectedPlugin.mcp_servers.map((mcpRef) => {
                      const resolved = mcpById.get(mcpRef);
                      return (
                        <div key={mcpRef} className="cy-v1-preview-item">
                          <div className="cy-v1-preview-item-head">
                            <strong>{resolved?.spec?.name || mcpRef}</strong>
                            {resolved?.spec?.transport ? (
                              <span
                                className="cy-tag cy-mono"
                                data-tone={
                                  resolved.spec.transport.type === "http"
                                    ? "active"
                                    : "mint"
                                }
                              >
                                {resolved.spec.transport.type}
                              </span>
                            ) : null}
                          </div>
                          {resolved ? renderMcpTransportDetails(resolved, t) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Component Report */}
              {selectedReport.length > 0 ? (
                <div className="cy-plugin-detail-section">
                  <h3 className="cy-plugin-detail-sec-title">
                    <IconShield size={13} />
                    <span>{t("v1.extPreviewTitle")}</span>
                  </h3>
                  <div className="cy-v1-report-list">
                    {selectedReport.map((entry, idx) => (
                      <div
                        key={`${entry.kind}-${entry.name}-${idx}`}
                        className="cy-v1-report-row"
                      >
                        <div className="cy-v1-report-row-top">
                          <span className="cy-tag cy-mono">{entry.kind}</span>
                          <strong className="cy-v1-report-name">{entry.name}</strong>
                          <span
                            className="cy-tag"
                            data-tone={reportStatusTone(entry.status)}
                            title={entry.status}
                          >
                            {reportStatusLabel(entry.status)}
                          </span>
                        </div>
                        {entry.detail ? (
                          <p className="cy-v1-report-detail">{entry.detail}</p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              </>}
            </div>
          </aside>
        ) : selectedDesktopPlugin ? (
          <aside
            className="cy-plugin-detail"
            aria-label={t("plugins.detailsTitle")}
          >
            <div className="cy-plugin-detail-head">
              <div className="cy-plugin-detail-top">
                <div className="cy-plugin-detail-brand">
                  <span
                    className="cy-plugin-avatar cy-plugin-avatar-lg is-builtin"
                    aria-hidden="true"
                  >
                    {selectedDesktopPlugin.id === STEALTH_PLUGIN_ID ? (
                      <IconEyeOff size={20} />
                    ) : (
                      getMonogram(selectedDesktopPlugin.name)
                    )}
                  </span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <h2 className="cy-plugin-detail-title">{selectedDesktopPlugin.name}</h2>
                    <div className="cy-plugin-detail-sub">
                      <span className="cy-mono">{selectedDesktopPlugin.id}</span>
                      <span className="cy-tag" data-tone="accent">
                        <IconSparkles size={10} />
                        <span>桌面插件</span>
                      </span>
                      <span className="cy-tag cy-mono" data-tone="idle">
                        v{selectedDesktopPlugin.version}
                      </span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  className="cy-icon-btn"
                  aria-label={t("app.close")}
                  onClick={() => setSelectedPluginId(null)}
                >
                  <IconX size={15} />
                </button>
              </div>
            </div>

            <div className="cy-plugin-detail-body">
              {selectedDesktopPlugin.id === STEALTH_PLUGIN_ID ? (
                <StealthPluginPanel
                  models={models}
                  plugin={selectedDesktopPlugin}
                  onSyncPlugin={syncDesktopPlugin}
                  onNotify={onNotify}
                />
              ) : (
                <p className="cy-plugin-detail-desc">
                  {selectedDesktopPlugin.description}
                </p>
              )}
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
