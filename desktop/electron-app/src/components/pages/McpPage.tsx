import { PageSearch } from "./PageSearch";
import { useDeleteConfirmation } from "./useDeleteConfirmation";
import { parseMcpMapping, validEnvName } from "../../lib/mcpMapping";
import { formatCommandArgs, parseCommandArgs } from "../../lib/commandArgs";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  StatusTone,
  V1Capabilities,
  V1McpEntry,
  V1McpImportFormat,
  V1McpImportResponse,
  V1McpOAuthStatus,
  V1McpProbeResult,
  V1McpTransport,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import type { ShowReferences } from "../ExtensionUsageDialog";
import { desktopBridge, hasDesktopBridge } from "../../lib/ipc";
import { hasV1Feature, v1Api } from "../../lib/v1Client";
import { cn } from "../../lib/format";
import { CustomSelect } from "../CustomSelect";
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDownload,
  IconGlobe,
  IconKey,
  IconLogOut,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconShield,
  IconTerminal,
  IconTrash,
  IconWrench,
  IconX,
  IconZap,
} from "../Icons";
import "../../styles/ecosystem.css";

export interface McpPageProps {
  onShowReferences?: ShowReferences;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
  v1Capabilities?: V1Capabilities | null;
  v1RefreshNonce?: number;
  v1OAuthEvent?: { serverId: string; status: string; nonce: number } | null;
}

interface PendingMcpImportPreview {
  file: string;
  format: V1McpImportFormat | "";
  data: V1McpImportResponse;
}

const JSON_TOKEN_RE =
  /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return String(err ?? "");
}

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


function formatTimestampMs(ts: number | null | undefined, locale: string): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const ms = ts > 1e12 ? ts : ts * 1000;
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

function oauthStatusTone(status: string | undefined): StatusTone {
  switch (status) {
    case "connected":
      return "done";
    case "expired":
      return "warn";
    case "unavailable":
      return "error";
    case "disconnected":
    case "not_applicable":
    default:
      return "idle";
  }
}

function transportSummary(transport: V1McpTransport): string {
  if (transport.type === "stdio") {
    return formatCommandArgs([transport.command, ...(transport.args || [])]);
  }
  return transport.url;
}

function serverMatchesQuery(
  entry: V1McpEntry,
  probe: V1McpProbeResult | undefined,
  q: string
): boolean {
  if (!q) return true;
  const tr = entry.spec.transport;
  const baseParts: string[] = [entry.id, entry.spec.name, tr.type];
  if (tr.type === "stdio") {
    baseParts.push(tr.command, ...(tr.args || []), tr.cwd || "");
    for (const [k, v] of Object.entries(tr.env || {})) {
      baseParts.push(k, v);
    }
  } else {
    baseParts.push(tr.url, tr.bearer_env || "");
    for (const [k, v] of Object.entries(tr.headers_env || {})) {
      baseParts.push(k, v);
    }
  }
  if (probe) {
    baseParts.push(probe.connection.version, probe.connection.dialect);
    for (const tool of probe.tools || []) {
      baseParts.push(tool.name, tool.description || "");
    }
  }
  return baseParts.join(" ").toLowerCase().includes(q);
}

function renderTransportPreview(entry: V1McpEntry): React.ReactNode {
  const tr = entry.spec.transport;
  if (tr.type === "stdio") {
    const envEntries = Object.entries(tr.env || {});
    return (
      <div className="cy-v1-mcp-inspect-body">
        <div className="cy-v1-mcp-cmd-box cy-mono">
          <IconTerminal size={12} />
          <span>{formatCommandArgs([tr.command, ...(tr.args || [])])}</span>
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
      <div className="cy-v1-mcp-cmd-box cy-mono">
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
            OAuth{tr.oauth.client_id ? ` · ${tr.oauth.client_id}` : ""}
            {tr.oauth.scopes?.length ? ` (${tr.oauth.scopes.join(", ")})` : ""}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function McpPage({
  onShowReferences,
  onNotify,
  v1Capabilities,
  v1RefreshNonce,
  v1OAuthEvent,
}: McpPageProps) {
  const { t, locale } = useI18n();

  const [fetchedCaps, setFetchedCaps] = useState<V1Capabilities | null>(null);
  const effectiveCaps = v1Capabilities ?? fetchedCaps;
  const supportsOAuth = hasV1Feature(effectiveCaps, "mcp_oauth");

  const [servers, setServers] = useState<V1McpEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Add MCP Server inline form state
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [addTransportType, setAddTransportType] = useState<"stdio" | "http">("stdio");
  const [addName, setAddName] = useState("");
  const [addCommand, setAddCommand] = useState("");
  const [addArgs, setAddArgs] = useState("");
  const [addCwd, setAddCwd] = useState("");
  const [addEnvText, setAddEnvText] = useState("");
  const [addUrl, setAddUrl] = useState("");
  const [addBearerEnv, setAddBearerEnv] = useState("");
  const [addHeadersEnvText, setAddHeadersEnvText] = useState("");
  const [addEnableOAuth, setAddEnableOAuth] = useState(false);
  const [addOAuthClientId, setAddOAuthClientId] = useState("");
  const [addOAuthScopes, setAddOAuthScopes] = useState("");
  const [addingServer, setAddingServer] = useState(false);

  // Import MCP JSON Preview -> Commit state
  const [importingPreview, setImportingPreview] = useState(false);
  const [committingImport, setCommittingImport] = useState(false);
  const [pendingImport, setPendingImport] = useState<PendingMcpImportPreview | null>(
    null
  );

  // Probe results & errors keyed by serverId
  const [toolFilter, setToolFilter] = useState("");
  const [probeMap, setProbeMap] = useState<Record<string, V1McpProbeResult>>({});
  const [probeErrorMap, setProbeErrorMap] = useState<Record<string, string>>({});
  const [probingMap, setProbingMap] = useState<Record<string, boolean>>({});
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  // OAuth status keyed by serverId
  const [oauthMap, setOauthMap] = useState<Record<string, V1McpOAuthStatus>>({});
  const [oauthBusyId, setOauthBusyId] = useState<string | null>(null);

  // 2-step delete confirmation
  const { pending: confirmDeleteId, confirm: confirmDelete, clear: clearDelete } = useDeleteConfirmation();
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const lastOAuthNonceRef = useRef<number | null>(v1OAuthEvent?.nonce ?? null);
  const authSeq = useRef(new Map<string, number>());
  const probeSeq = useRef(new Map<string, number>());
  const lastAuth = useRef(new Map<string, string>());

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Load capabilities if not supplied by parent
  useEffect(() => {
    if (v1Capabilities !== undefined && v1Capabilities !== null) return;
    if (!hasDesktopBridge()) return;
    void v1Api
      .capabilities()
      .then((caps) => setFetchedCaps(caps))
      .catch(() => {});
  }, [v1Capabilities]);

  const invalidateProbe = useCallback((serverId: string) => {
    probeSeq.current.set(serverId, (probeSeq.current.get(serverId) ?? 0) + 1);
    setProbingMap(previous => ({ ...previous, [serverId]: false }));
    setProbeMap(previous => {
      const next = { ...previous };
      delete next[serverId];
      return next;
    });
    setProbeErrorMap(previous => {
      const next = { ...previous };
      delete next[serverId];
      return next;
    });
  }, []);

  const applyOAuthStatus = useCallback((serverId: string, value: V1McpOAuthStatus) => {
    const previous = lastAuth.current.get(serverId);
    lastAuth.current.set(serverId, value.status);
    if (previous === "connected" && value.status !== previous) invalidateProbe(serverId);
    setOauthMap(prev => ({ ...prev, [serverId]: value }));
  }, [invalidateProbe]);

  const loadOAuthStatus = useCallback(async (serverId: string) => {
    const seq = (authSeq.current.get(serverId) ?? 0) + 1;
    authSeq.current.set(serverId, seq);
    try {
      const status = await v1Api.getMcpOAuthStatus(serverId);
      if (authSeq.current.get(serverId) !== seq) return null;
      applyOAuthStatus(serverId, status);
      return status;
    } catch {
      return null;
    }
  }, [applyOAuthStatus]);

  const handleProbeServer = useCallback(
    async (serverId: string) => {
      const seq = (probeSeq.current.get(serverId) ?? 0) + 1;
      probeSeq.current.set(serverId, seq);
      setProbingMap((prev) => ({ ...prev, [serverId]: true }));
      setProbeErrorMap((prev) => {
        const next = { ...prev };
        delete next[serverId];
        return next;
      });
      try {
        const result = await v1Api.probeMcpServer(serverId);
        if (probeSeq.current.get(serverId) !== seq) return;
        setProbeMap((prev) => ({ ...prev, [serverId]: result }));
      } catch (err) {
        if (probeSeq.current.get(serverId) !== seq) return;
        const msg = errorMessage(err);
        // Keep the previous names searchable so the failed server stays
        // selected, but never render obsolete results as a successful probe.
        setProbeErrorMap((prev) => ({ ...prev, [serverId]: msg }));
        onNotify?.(msg, "error");
      } finally {
        setProbingMap((prev) => {
          if (probeSeq.current.get(serverId) !== seq) return prev;
          const next = { ...prev };
          delete next[serverId];
          return next;
        });
      }
    },
    [onNotify]
  );

  const loadServers = useCallback(
    async (manual = false) => {
      if (!hasDesktopBridge()) {
        setLoading(false);
        return;
      }
      const seq = ++loadSeqRef.current;
      if (manual) {
        setRefreshing(true);
      } else {
        setLoading((prev) => prev || servers.length === 0);
      }
      setFetchError("");

      try {
        const ext = await v1Api.getExtensions();
        if (seq !== loadSeqRef.current) return;
        const list = Array.isArray(ext?.mcp_servers)
          ? [...ext.mcp_servers].sort((a, b) =>
              (a.spec?.name || a.id).localeCompare(b.spec?.name || b.id)
            )
          : [];
        setServers(list);
        setSelectedId((prev) => {
          if (prev && list.some((s) => s.id === prev)) return prev;
          return list[0]?.id ?? null;
        });

        if (supportsOAuth) {
          const httpServers = list.filter((s) => s.spec?.transport?.type === "http");
          void Promise.allSettled(httpServers.map((s) => loadOAuthStatus(s.id)));
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setFetchError(errorMessage(err));
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [supportsOAuth, loadOAuthStatus]
  );

  useEffect(() => {
    void loadServers(false);
  }, [loadServers, v1RefreshNonce]);

  // React to SSE extensions.authenticated / extensions.disconnected events
  useEffect(() => {
    if (!v1OAuthEvent || !v1OAuthEvent.serverId) return;
    if (lastOAuthNonceRef.current === v1OAuthEvent.nonce) return;
    lastOAuthNonceRef.current = v1OAuthEvent.nonce;

    const { serverId, status } = v1OAuthEvent;
    invalidateProbe(serverId);
    const generation = probeSeq.current.get(serverId);
    void (async () => {
      if (supportsOAuth) await loadOAuthStatus(serverId);
      const normalized = status.toLowerCase();
      // A parallel catalog refresh can supersede this status read. The SSE
      // event is authoritative unless a later probe or revocation took over.
      if (probeSeq.current.get(serverId) === generation && (
        normalized === "authenticated" ||
        normalized === "connected" ||
        normalized === "extensions.authenticated"
      )) {
        onNotify?.(t("v1.mcpOAuthConnected"), "success");
        await handleProbeServer(serverId);
      }
    })();
  }, [v1OAuthEvent, supportsOAuth, loadOAuthStatus, handleProbeServer, invalidateProbe, onNotify, t]);

  const queryLower = searchQuery.trim().toLowerCase();

  const filteredServers = useMemo(() => {
    if (!queryLower) return servers;
    return servers.filter((entry) =>
      serverMatchesQuery(entry, probeMap[entry.id], queryLower)
    );
  }, [servers, probeMap, queryLower]);

  const selectedServer = useMemo(() => {
    if (filteredServers.length === 0) return null;
    if (selectedId) {
      const exact = filteredServers.find((s) => s.id === selectedId);
      if (exact) return exact;
    }
    return filteredServers[0] ?? null;
  }, [filteredServers, selectedId]);

  // Ensure OAuth status is fetched when selecting an HTTP server
  useEffect(() => {
    if (!selectedServer || !supportsOAuth) return;
    if (selectedServer.spec.transport.type !== "http") return;
    if (!oauthMap[selectedServer.id]) {
      void loadOAuthStatus(selectedServer.id);
    }
  }, [selectedServer, supportsOAuth, oauthMap, loadOAuthStatus]);

  useEffect(() => {
    clearDelete();
  }, [selectedServer?.id, clearDelete]);

  const resetAddForm = useCallback(() => {
    setAddName("");
    setAddCommand("");
    setAddArgs("");
    setAddCwd("");
    setAddEnvText("");
    setAddUrl("");
    setAddBearerEnv("");
    setAddHeadersEnvText("");
    setAddEnableOAuth(false);
    setAddOAuthClientId("");
    setAddOAuthScopes("");
  }, []);

  const mapping = useMemo(() => parseMcpMapping(addTransportType === "stdio" ? addEnvText : addHeadersEnvText,
    addTransportType), [addEnvText, addHeadersEnvText, addTransportType]);
  const bearerIssue = addTransportType === "http" && addBearerEnv.trim()
    ? addEnableOAuth ? t("mcp.authConflict") : validEnvName(addBearerEnv.trim()) ? "" : t("mcp.invalidBearer")
    : "";
  const formIssue = mapping.issue ? t(
    mapping.issue.reason === "limit" ? "mcp.mappingLimit"
      : mapping.issue.reason === "duplicate" ? "mcp.mappingDuplicate"
      : mapping.issue.reason === "reserved" ? "mcp.mappingReserved" : "mcp.mappingInvalid",
    { line: mapping.issue.line, limit: addTransportType === "stdio" ? 32 : 16 }
  ) : bearerIssue;

  const handleAddServerSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const name = addName.trim();
      if (!name || addingServer || mapping.issue || formIssue) return;

      let transport: V1McpTransport;
      if (addTransportType === "stdio") {
        const command = addCommand.trim();
        if (!command) return;
        const args = parseCommandArgs(addArgs);
        if (!args) {
          onNotify?.(t("v1.mcpUnclosedQuote"), "error");
          return;
        }
        const env = mapping.values;
        const cwd = addCwd.trim();
        transport = {
          type: "stdio",
          command,
          args,
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(cwd ? { cwd } : {}),
        };
      } else {
        const url = addUrl.trim();
        if (!url) return;
        const bearer_env = addBearerEnv.trim();
        const headers_env = mapping.values;
        const scopes = addOAuthScopes
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const clientId = addOAuthClientId.trim();
        transport = {
          type: "http",
          url,
          ...(bearer_env ? { bearer_env } : {}),
          ...(Object.keys(headers_env).length > 0 ? { headers_env } : {}),
          ...(addEnableOAuth
            ? {
                oauth: {
                  ...(clientId ? { client_id: clientId } : {}),
                  ...(scopes.length > 0 ? { scopes } : {}),
                },
              }
            : {}),
        };
      }

      setAddingServer(true);
      try {
        const created = await v1Api.addMcpServer(name, transport);
        resetAddForm();
        setAddFormOpen(false);
        await loadServers(true);
        if (created?.id) {
          setSearchQuery("");
          setSelectedId(created.id);
        }
        onNotify?.(`${t("v1.extAddMcp")}: ${name}`, "success");
      } catch (err) {
        onNotify?.(errorMessage(err), "error");
      } finally {
        setAddingServer(false);
      }
    },
    [
      addArgs,
      addBearerEnv,
      addCommand,
      addCwd,
      addEnableOAuth,
      mapping,
      formIssue,
      addName,
      addOAuthClientId,
      addOAuthScopes,
      addTransportType,
      addUrl,
      addingServer,
      loadServers,
      onNotify,
      resetAddForm,
      t,
    ]
  );

  const handleStartMcpJsonImport = useCallback(async () => {
    if (importingPreview || committingImport) return;
    try {
      const picked = await desktopBridge.pickSingleFile({
        title: t("v1.harnessPickMcpFile"),
        filters: [
          {
            name: "MCP Config (JSON / JSONC / TOML)",
            extensions: ["json", "jsonc", "toml"],
          },
          { name: "All Files", extensions: ["*"] },
        ],
      });
      if (picked.canceled || !picked.path) return;
      const file = picked.path.trim();
      setImportingPreview(true);
      const preview = await v1Api.importMcpServers(file, true);
      setPendingImport({ file, format: "", data: preview });
    } catch (err) {
      onNotify?.(errorMessage(err), "error");
    } finally {
      setImportingPreview(false);
    }
  }, [committingImport, importingPreview, onNotify, t]);

  const handleChangeImportFormat = useCallback(
    async (nextFormat: V1McpImportFormat | "") => {
      if (!pendingImport || importingPreview || committingImport) return;
      setImportingPreview(true);
      try {
        const preview = await v1Api.importMcpServers(
          pendingImport.file,
          true,
          nextFormat || undefined
        );
        setPendingImport({
          file: pendingImport.file,
          format: nextFormat,
          data: preview,
        });
      } catch (err) {
        onNotify?.(errorMessage(err), "error");
      } finally {
        setImportingPreview(false);
      }
    },
    [committingImport, importingPreview, onNotify, pendingImport]
  );

  const handleConfirmMcpJsonImport = useCallback(async () => {
    if (!pendingImport || committingImport || importingPreview) return;
    setCommittingImport(true);
    try {
      const res = await v1Api.importMcpServers(
        pendingImport.file,
        false,
        pendingImport.format || undefined,
        pendingImport.data.preview_digest,
      );
      if (res.preview) {
        setPendingImport({ ...pendingImport, data: res });
        onNotify?.(t("v1.configImportChanged"), "info");
        return;
      }
      setPendingImport(null);
      await loadServers(true);
      if (res?.mcp_servers?.[0]?.id) {
        setSearchQuery("");
        setSelectedId(res.mcp_servers[0].id);
      }
      onNotify?.(
        `${t("v1.extImportMcp")} (${res?.mcp_servers?.length || 0})`,
        "success"
      );
    } catch (err) {
      onNotify?.(errorMessage(err), "error");
    } finally {
      setCommittingImport(false);
    }
  }, [committingImport, importingPreview, loadServers, onNotify, pendingImport, t]);

  const handleStartOAuth = useCallback(
    async (serverId: string) => {
      if (oauthBusyId) return;
      setOauthBusyId(serverId);
      try {
        await v1Api.startMcpOAuth(serverId);
        onNotify?.(t("mcp.oauthOpened"), "info");
        await loadOAuthStatus(serverId);
      } catch (err) {
        onNotify?.(errorMessage(err), "error");
      } finally {
        setOauthBusyId(null);
      }
    },
    [loadOAuthStatus, oauthBusyId, onNotify, t]
  );

  const handleDisconnectOAuth = useCallback(
    async (serverId: string, pendingUntil?: number) => {
      if (oauthBusyId) return;
      setOauthBusyId(serverId);
      try {
        const nextStatus = pendingUntil
          ? await v1Api.cancelPendingMcpOAuth(serverId, pendingUntil)
          : await v1Api.disconnectMcpOAuth(serverId);
        authSeq.current.set(serverId, (authSeq.current.get(serverId) ?? 0) + 1);
        if (!pendingUntil) invalidateProbe(serverId);
        applyOAuthStatus(serverId, nextStatus);
        onNotify?.(t(pendingUntil ? "v1.mcpOAuthCanceled" : "v1.mcpOAuthDisconnected"), "info");
      } catch (err) {
        void loadOAuthStatus(serverId);
        onNotify?.(errorMessage(err), "error");
      } finally {
        setOauthBusyId(null);
      }
    },
    [applyOAuthStatus, invalidateProbe, loadOAuthStatus, oauthBusyId, onNotify, t]
  );

  const handleDeleteServer = useCallback(
    async (entry: V1McpEntry) => {
      if (deletingId) return;

      setDeletingId(entry.id);
      try {
        await v1Api.removeExtension("mcp_servers", entry.id);
        invalidateProbe(entry.id);
        await loadServers(true);
        onNotify?.(`${t("app.delete")}: ${entry.spec.name}`, "success");
      } catch (err) {
        if (await onShowReferences?.("mcp_servers", entry.id, entry.spec.name)) return;
        onNotify?.(errorMessage(err), "error");
      } finally {
        setDeletingId(null);
      }
    },
    [deletingId, invalidateProbe, loadServers, onNotify, onShowReferences, t]
  );

  const handleCopyText = useCallback(
    async (key: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        setCopiedKey(key);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1600);
      } catch (err) {
        onNotify?.(errorMessage(err), "error");
      }
    },
    [onNotify]
  );

  const oauthStatusLabel = useCallback(
    (status: string | undefined): string => {
      switch (status) {
        case "connected":
          return t("v1.mcpOAuthConnected");
        case "expired":
          return t("v1.mcpOAuthExpired");
        case "unavailable":
          return t("v1.mcpOAuthUnavailable");
        case "disconnected":
          return t("v1.mcpOAuthDisconnected");
        case "not_applicable":
          return t("mcp.authUnsupported");
        default:
          return t("v1.mcpOAuthDisconnected");
      }
    },
    [t]
  );

  const selectedProbe = selectedServer && !probeErrorMap[selectedServer.id]
    ? probeMap[selectedServer.id] : undefined;
  useEffect(() => setToolFilter(""), [selectedServer?.id, selectedProbe]);
  const toolQuery = toolFilter.trim().toLowerCase();
  const shownTools = (selectedProbe?.tools || []).filter((tool) =>
    !toolQuery || [tool.name, tool.description].join(" ").toLowerCase().includes(toolQuery)
  );
  const toolCountLabel = (count: number) => count === 1 ? t("mcp.oneTool") : t("mcp.toolsCount", { count });
  const selectedProbeError = selectedServer ? probeErrorMap[selectedServer.id] : undefined;
  const selectedProbing = selectedServer ? Boolean(probingMap[selectedServer.id]) : false;
  const selectedOAuth = selectedServer ? oauthMap[selectedServer.id] : undefined;
  const pendingUntil = selectedOAuth?.pending_until;
  const selectedServerId = selectedServer?.id;
  useEffect(() => {
    if (!selectedServerId || !pendingUntil) return;
    // Login failures and abandoned browser tabs do not emit a success event.
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const next = await loadOAuthStatus(selectedServerId);
      if (active && Date.now() < pendingUntil && (!next || next.pending_until)) {
        timer = setTimeout(check, Math.min(3500, pendingUntil - Date.now() + 50));
      }
    };
    timer = setTimeout(check, Math.min(2500, Math.max(0, pendingUntil - Date.now() + 50)));
    return () => { active = false; clearTimeout(timer); };
  }, [selectedServerId, pendingUntil, loadOAuthStatus]);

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
              className="cy-btn cy-btn-mint cy-btn-sm"
              onClick={() => setAddFormOpen((v) => !v)}
            >
              <IconPlus size={13} />
              <span>{t("v1.extAddMcp")}</span>
            </button>

            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={importingPreview || committingImport}
              onClick={() => void handleStartMcpJsonImport()}
            >
              {importingPreview ? (
                <IconRefresh size={13} className="cy-spin" />
              ) : (
                <IconDownload size={13} />
              )}
              <span>{t("v1.extImportMcp")}</span>
            </button>

            <button
              type="button"
              className="cy-btn cy-btn-sm cy-btn-icon"
              disabled={refreshing || loading}
              onClick={() => void loadServers(true)}
              title={t("skills.refresh")}
              aria-label={t("skills.refresh")}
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
          <PageSearch value={searchQuery} onChange={setSearchQuery} placeholder={t("mcp.searchPlaceholder")} />

          <div className="cy-mcp-inspector-meta">
            <span className="cy-eco-chip cy-eco-chip-mint">
              <IconPlug size={11} />
              {servers.length} MCP
            </span>
            {effectiveCaps?.mcp_versions?.length ? (
              <span className="cy-eco-chip cy-eco-chip-mono">
                {effectiveCaps.mcp_versions[0]}
              </span>
            ) : null}
          </div>
        </div>
      </header>

      {/* Inline Collapsible Add MCP Server Form */}
      {addFormOpen ? (
        <div className="cy-v1-inline-drawer">
          <form className="cy-card cy-v1-form-card" onSubmit={(e) => void handleAddServerSubmit(e)}>
            <div className="cy-card-head">
              <div className="cy-card-title-row">
                <IconPlus size={15} />
                <h2 className="cy-card-title">{t("v1.extAddMcp")}</h2>
              </div>
              <button
                type="button"
                className="cy-icon-btn"
                aria-label={t("app.close")}
                onClick={() => setAddFormOpen(false)}
              >
                <IconX size={14} />
              </button>
            </div>

            <div className="cy-v1-form-grid">
              <div className="cy-field">
                <label className="cy-field-label" htmlFor="cy-mcp-add-name">
                  {t("v1.servicesName")}
                </label>
                <input
                  id="cy-mcp-add-name"
                  type="text"
                  className="cy-input"
                  value={addName}
                  onChange={(e) => setAddName(e.target.value)}
                  placeholder="filesystem / github / linear"
                  required
                />
              </div>

              <div className="cy-field">
                <span className="cy-field-label">{t("mcp.transportLabel")}</span>
                <div className="cy-scope-segment">
                  <button
                    type="button"
                    className={cn(
                      "cy-scope-seg-btn",
                      addTransportType === "stdio" && "is-active"
                    )}
                    onClick={() => setAddTransportType("stdio")}
                  >
                    stdio
                  </button>
                  <button
                    type="button"
                    className={cn(
                      "cy-scope-seg-btn",
                      addTransportType === "http" && "is-active"
                    )}
                    onClick={() => setAddTransportType("http")}
                  >
                    http (Streamable)
                  </button>
                </div>
              </div>

              {addTransportType === "stdio" ? (
                <>
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-mcp-add-cmd">
                      {t("mcp.commandLabel")}
                    </label>
                    <input
                      id="cy-mcp-add-cmd"
                      type="text"
                      className="cy-input cy-mono"
                      value={addCommand}
                      onChange={(e) => setAddCommand(e.target.value)}
                      placeholder="npx / uvx / node"
                      required
                    />
                  </div>
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-mcp-add-args">
                      {t("mcp.argumentsLabel")}
                    </label>
                    <input
                      id="cy-mcp-add-args"
                      type="text"
                      className="cy-input cy-mono"
                      value={addArgs}
                      onChange={(e) => setAddArgs(e.target.value)}
                      placeholder="-y @modelcontextprotocol/server-filesystem ."
                    />
                  </div>
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-mcp-add-cwd">
                      {t("mcp.workingDirectory")}
                    </label>
                    <input
                      id="cy-mcp-add-cwd"
                      type="text"
                      className="cy-input cy-mono"
                      value={addCwd}
                      onChange={(e) => setAddCwd(e.target.value)}
                      placeholder="C:\workspace"
                    />
                  </div>
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-mcp-add-env">
                      {t("mcp.environmentMapping")}
                    </label>
                    <textarea
                      id="cy-mcp-add-env"
                      className="cy-input cy-mono cy-v1-textarea"
                      rows={2}
                      value={addEnvText}
                      aria-invalid={Boolean(mapping.issue)}
                      aria-describedby={mapping.issue ? "cy-mcp-mapping-issue" : undefined}
                      onChange={(e) => setAddEnvText(e.target.value)}
                      placeholder={"GITHUB_TOKEN=GITHUB_TOKEN\nAPI_KEY=MY_BACKEND_KEY"}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="cy-field cy-v1-field-full">
                    <label className="cy-field-label" htmlFor="cy-mcp-add-url">
                      {t("mcp.endpointUrl")}
                    </label>
                    <input
                      id="cy-mcp-add-url"
                      type="url"
                      className="cy-input cy-mono"
                      value={addUrl}
                      onChange={(e) => setAddUrl(e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                      required
                    />
                  </div>
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-mcp-add-bearer">
                      {t("mcp.bearerEnv")}
                    </label>
                    <input
                      id="cy-mcp-add-bearer"
                      type="text"
                      className="cy-input cy-mono"
                      value={addBearerEnv}
                      aria-invalid={Boolean(bearerIssue)}
                      aria-describedby={bearerIssue ? "cy-mcp-mapping-issue" : undefined}
                      onChange={(e) => setAddBearerEnv(e.target.value)}
                      placeholder="MCP_BEARER_TOKEN"
                    />
                  </div>
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-mcp-add-headers">
                      {t("mcp.headerMapping")}
                    </label>
                    <textarea
                      id="cy-mcp-add-headers"
                      className="cy-input cy-mono cy-v1-textarea"
                      rows={2}
                      value={addHeadersEnvText}
                      aria-invalid={Boolean(mapping.issue)}
                      aria-describedby={mapping.issue ? "cy-mcp-mapping-issue" : undefined}
                      onChange={(e) => setAddHeadersEnvText(e.target.value)}
                      placeholder="X-Api-Key=SERVICE_API_KEY"
                    />
                  </div>
                  <div className="cy-field cy-v1-field-full">
                    <label className="cy-v1-checkbox-row">
                      <input
                        type="checkbox"
                        className="cy-migration-checkbox"
                        checked={addEnableOAuth}
                        onChange={(e) => setAddEnableOAuth(e.target.checked)}
                      />
                      <span>{t("mcp.authOauth")}</span>
                    </label>
                  </div>
                  {addEnableOAuth ? (
                    <>
                      <div className="cy-field">
                        <label className="cy-field-label" htmlFor="cy-mcp-add-cid">
                          {t("mcp.clientId")}
                        </label>
                        <input
                          id="cy-mcp-add-cid"
                          type="text"
                          className="cy-input cy-mono"
                          value={addOAuthClientId}
                          onChange={(e) => setAddOAuthClientId(e.target.value)}
                          placeholder="client_id"
                        />
                      </div>
                      <div className="cy-field">
                        <label className="cy-field-label" htmlFor="cy-mcp-add-scopes">
                          {t("mcp.oauthScopes")}
                        </label>
                        <input
                          id="cy-mcp-add-scopes"
                          type="text"
                          className="cy-input cy-mono"
                          value={addOAuthScopes}
                          onChange={(e) => setAddOAuthScopes(e.target.value)}
                          placeholder="read write"
                        />
                      </div>
                    </>
                  ) : null}
                </>
              )}
            </div>

            {formIssue && (
              <div id="cy-mcp-mapping-issue" className="cy-alert cy-alert-error" role="alert">{formIssue}</div>
            )}
            <div className="cy-v1-form-footer">
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                onClick={() => setAddFormOpen(false)}
              >
                {t("app.cancel")}
              </button>
              <button
                type="submit"
                className="cy-btn cy-btn-mint cy-btn-sm"
                disabled={
                  addingServer || !!formIssue ||
                  !addName.trim() ||
                  (addTransportType === "stdio" ? !addCommand.trim() : !addUrl.trim())
                }
              >
                <IconCheck size={13} />
                <span>{addingServer ? t("app.saving") : t("app.save")}</span>
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MCP JSON Config Import Preview Card */}
      {pendingImport ? (
        <div className="cy-v1-inline-drawer">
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
                  <h2 className="cy-card-title">
                    {t("v1.extImportMcp")} ({pendingImport.data.mcp_servers.length})
                  </h2>
                  {pendingImport.data.format ? (
                    <span className="cy-tag cy-mono" data-tone="active">
                      {pendingImport.data.format}
                    </span>
                  ) : null}
                </div>
                <div className="cy-v1-preview-path cy-mono" title={pendingImport.file}>
                  {pendingImport.file}
                </div>
                <div style={{ marginTop: 6 }}>
                  <CustomSelect
                    value={pendingImport.format}
                    disabled={importingPreview || committingImport}
                    ariaLabel={t("v1.harnessFormatLabel")}
                    options={[
                      { value: "", label: t("v1.harnessMcpFormatAuto") },
                      { value: "mcp_json", label: t("v1.harnessMcpFormatMcpJson") },
                      { value: "codex_toml", label: t("v1.harnessMcpFormatCodexToml") },
                      { value: "opencode_jsonc", label: t("v1.harnessMcpFormatOpencode") },
                      { value: "gemini_settings", label: t("v1.harnessMcpFormatGemini") },
                    ]}
                    onChange={(val) =>
                      void handleChangeImportFormat(val as V1McpImportFormat | "")
                    }
                  />
                </div>
              </div>

              <div className="cy-v1-preview-actions">
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={committingImport || importingPreview}
                  onClick={() => setPendingImport(null)}
                >
                  {t("v1.extPreviewCancel")}
                </button>
                <button
                  type="button"
                  className="cy-btn cy-btn-mint cy-btn-sm"
                  disabled={committingImport || importingPreview || pendingImport.data.mcp_servers.length === 0}
                  onClick={() => void handleConfirmMcpJsonImport()}
                >
                  {committingImport ? (
                    <IconRefresh size={12} className="cy-spin" />
                  ) : (
                    <IconCheck size={12} />
                  )}
                  <span>{t("v1.extPreviewConfirm")}</span>
                </button>
              </div>
            </div>

            {pendingImport.data.mcp_servers.length > 0 ? (
              <div className="cy-v1-preview-list">
                {pendingImport.data.mcp_servers.map((entry, idx) => (
                  <div
                    key={`${entry.id || entry.spec.name}-${idx}`}
                    className="cy-v1-preview-item"
                  >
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
                    {renderTransportPreview(entry)}
                  </div>
                ))}
              </div>
            ) : null}

            {pendingImport.data.report && pendingImport.data.report.length > 0 ? (
              <div className="cy-alert cy-alert-warn" role="status">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <span className="cy-alert-inline">
                    <IconAlert size={14} />
                    <span>
                      {t("skills.errorsTitle", { count: pendingImport.data.report.length })}
                    </span>
                  </span>
                  <div className="cy-errors-list">
                    {pendingImport.data.report.map((item, idx) => {
                      const obj =
                        typeof item === "string"
                          ? { name: "", status: "", detail: item }
                          : item;
                      const text = [obj.name, obj.status, obj.detail]
                        .filter(Boolean)
                        .join(" · ");
                      const needsConfig = obj.status === "requires_configuration";
                      return (
                        <div
                          key={idx}
                          className="cy-errors-row"
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <span>{text}</span>
                          {needsConfig && obj.name ? (
                            <button
                              type="button"
                              className="cy-btn cy-btn-sm"
                              onClick={() => {
                                setAddName(obj.name || "");
                                setAddFormOpen(true);
                              }}
                            >
                              {t("v1.harnessMcpFillForm")}
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* Fetch Error Banner */}
      {fetchError ? (
        <div style={{ padding: "12px 24px 0", flexShrink: 0 }}>
          <div className="cy-alert" role="alert">
            <div className="cy-eco-alert-content">
              <IconAlert size={15} />
              <span>{fetchError}</span>
            </div>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => void loadServers(true)}
            >
              {t("app.retry")}
            </button>
          </div>
        </div>
      ) : null}

      {/* Master-Detail Workspace */}
      <div className="cy-mcp-workspace" data-empty={!filteredServers.length || undefined}>
        {/* Left Server Rail */}
        <aside className="cy-mcp-list-pane" aria-label={t("mcp.title")}>
          {loading && servers.length === 0 ? (
            <>
              {Array.from({ length: 3 }).map((_, idx) => (
                <div key={idx} className="cy-eco-skeleton-card">
                  <div className="cy-skeleton" style={{ height: 18, width: "62%" }} />
                  <div className="cy-skeleton" style={{ height: 22, width: "78%" }} />
                </div>
              ))}
            </>
          ) : filteredServers.length === 0 ? (
            <div className="cy-eco-empty">
              <div className="cy-eco-empty-icon">
                <IconPlug size={22} />
              </div>
              <p className="cy-eco-empty-text">{t(searchQuery.trim() ? "mcp.noMatches" : "mcp.emptyTitle")}</p>
              {searchQuery.trim() ? (
                <button type="button" className="cy-btn cy-btn-sm" onClick={() => setSearchQuery("")}>
                  {t("common.clear")}
                </button>
              ) : !addFormOpen && !pendingImport ? (
                <>
                  <p className="cy-library-tip">{t("mcp.getStarted")}</p>
                  <div className="cy-library-buttons">
                    <button type="button" className="cy-btn cy-btn-mint cy-btn-sm" onClick={() => setAddFormOpen(true)}>
                      <IconPlus size={14} />{t("v1.extAddMcp")}
                    </button>
                    <button type="button" className="cy-btn cy-btn-sm" disabled={importingPreview || committingImport}
                      onClick={() => void handleStartMcpJsonImport()}>
                      <IconDownload size={14} />{t("v1.extImportMcp")}
                    </button>
                  </div>
                </>
              ) : null}
            </div>
          ) : (
            filteredServers.map((entry) => {
              const isSelected = selectedServer?.id === entry.id;
              const tr = entry.spec.transport;
              const probe = probeErrorMap[entry.id] ? undefined : probeMap[entry.id];
              const oauth = oauthMap[entry.id];
              const summary = transportSummary(tr);

              return (
                <div
                  key={entry.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  className={cn("cy-mcp-server-card", isSelected && "is-selected")}
                  onClick={() => setSelectedId(entry.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedId(entry.id);
                    }
                  }}
                >
                  <div className="cy-mcp-server-top">
                    <div className="cy-mcp-server-title-row">
                      <span
                        className="cy-status-dot"
                        data-tone={probe ? "done" : probeErrorMap[entry.id] ? "error" : "idle"}
                        aria-hidden="true"
                      />
                      <span className="cy-mcp-server-name" title={entry.spec.name}>
                        {entry.spec.name}
                      </span>
                    </div>
                    <span
                      className="cy-tag cy-mono"
                      data-tone={tr.type === "http" ? "active" : "mint"}
                    >
                      {tr.type}
                    </span>
                  </div>

                  <div className="cy-v1-mcp-rail-sub cy-mono" title={summary}>
                    {summary}
                  </div>

                  <div className="cy-mcp-server-badges">
                    {probe ? (
                      <span className="cy-eco-chip cy-eco-chip-mint">
                        <IconWrench size={10} />
                        {toolCountLabel(probe.tools.length)}
                      </span>
                    ) : null}
                    {probe?.connection?.version ? (
                      <span className="cy-eco-chip cy-eco-chip-mono">
                        {probe.connection.version}
                      </span>
                    ) : null}
                    {supportsOAuth && tr.type === "http" && oauth && oauth.status !== "not_applicable" ? (
                      <span className="cy-pill" data-tone={oauthStatusTone(oauth.status)}>
                        {oauthStatusLabel(oauth.status)}
                      </span>
                    ) : null}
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
                        <span>{selectedServer.spec.name}</span>
                        <span
                          className="cy-tag cy-mono"
                          data-tone={
                            selectedServer.spec.transport.type === "http"
                              ? "active"
                              : "mint"
                          }
                        >
                          {selectedServer.spec.transport.type}
                        </span>
                        <span className="cy-eco-chip cy-eco-chip-mono">
                          {selectedServer.id}
                        </span>
                      </h2>
                    </div>
                  </div>

                  <div className="cy-v1-preview-actions">
                    <button
                      type="button"
                      className="cy-btn cy-btn-mint cy-btn-sm"
                      disabled={selectedProbing}
                      onClick={() => void handleProbeServer(selectedServer.id)}
                    >
                      {selectedProbing ? (
                        <IconRefresh size={13} className="cy-spin" />
                      ) : (
                        <IconZap size={13} />
                      )}
                      <span>
                        {selectedProbing ? t("v1.mcpProbing") : t("v1.mcpProbeBtn")}
                      </span>
                    </button>

                    <button
                      type="button"
                      className={cn(
                        "cy-btn cy-btn-sm",
                        confirmDeleteId === selectedServer.id ? "cy-btn-danger" : ""
                      )}
                      disabled={deletingId === selectedServer.id}
                      onClick={e => { if (confirmDelete(e, selectedServer.id)) void handleDeleteServer(selectedServer); }}
                    >
                      <IconTrash size={13} />
                      <span>
                        {confirmDeleteId === selectedServer.id
                          ? t("models.confirmDelete")
                          : t("app.delete")}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Scrollable Inspector Body */}
              <div className="cy-page-detail-col">
                {/* Transport Configuration Card */}
                <div className="cy-card">
                  <div className="cy-card-head">
                    <h3 className="cy-card-section-label">
                      {selectedServer.spec.transport.type === "stdio" ? (
                        <IconTerminal size={14} />
                      ) : (
                        <IconGlobe size={14} />
                      )}
                      <span>{selectedServer.spec.transport.type.toUpperCase()}</span>
                    </h3>
                  </div>
                  {renderTransportPreview(selectedServer)}
                </div>

                {/* Browser OAuth Section (HTTP servers when mcp_oauth capability is enabled) */}
                {supportsOAuth && selectedServer.spec.transport.type === "http" ? (
                  <div className="cy-card cy-v1-oauth-card">
                    <div className="cy-card-head">
                      <div className="cy-card-title-row">
                        <IconKey size={14} />
                        <h3 className="cy-card-section-label">{t("mcp.authOauth")}</h3>
                        <span
                          className="cy-pill"
                          data-tone={oauthStatusTone(selectedOAuth?.status)}
                        >
                          <span
                            className="cy-status-dot"
                            data-tone={oauthStatusTone(selectedOAuth?.status)}
                          />
                          <span>{pendingUntil ? t("v1.mcpOAuthPending") : oauthStatusLabel(selectedOAuth?.status)}</span>
                        </span>
                      </div>

                      <div className="cy-v1-preview-actions">
                        <button
                          type="button"
                          className="cy-btn cy-btn-primary cy-btn-sm"
                          disabled={
                            Boolean(oauthBusyId) || Boolean(pendingUntil) ||
                            selectedOAuth?.status === "unavailable"
                          }
                          onClick={() => void handleStartOAuth(selectedServer.id)}
                        >
                          {oauthBusyId === selectedServer.id ? (
                            <IconRefresh size={12} className="cy-spin" />
                          ) : (
                            <IconKey size={12} />
                          )}
                          <span>
                            {selectedOAuth?.status === "connected" ||
                            selectedOAuth?.status === "expired"
                              ? t("v1.mcpOAuthReauth")
                              : t("v1.mcpOAuthConnect")}
                          </span>
                        </button>

                        {pendingUntil ? (
                          <button type="button" className="cy-btn cy-btn-sm" disabled={Boolean(oauthBusyId)}
                            onClick={() => void handleDisconnectOAuth(selectedServer.id, pendingUntil)}>
                            {t("v1.mcpOAuthCancel")}
                          </button>
                        ) : selectedOAuth?.status === "connected" ||
                        selectedOAuth?.status === "expired" ? (
                          <button
                            type="button"
                            className="cy-btn cy-btn-sm"
                            disabled={oauthBusyId === selectedServer.id}
                            onClick={() => void handleDisconnectOAuth(selectedServer.id)}
                          >
                            <IconLogOut size={12} />
                            <span>{t("v1.mcpOAuthDisconnect")}</span>
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {(selectedOAuth?.scope || selectedOAuth?.expires_at) ? (
                      <div className="cy-v1-env-list">
                        {selectedOAuth.scope ? (
                          <span className="cy-tag cy-mono">
                            scope: {selectedOAuth.scope}
                          </span>
                        ) : null}
                        {selectedOAuth.expires_at ? (
                          <span className="cy-tag cy-tabular">
                            exp: {formatTimestampMs(selectedOAuth.expires_at, locale)}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Probe Error */}
                {selectedProbeError ? (
                  <div className="cy-alert" role="alert">
                    <span className="cy-alert-inline">
                      <IconAlert size={14} />
                      <span>{selectedProbeError}</span>
                    </span>
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      disabled={selectedProbing}
                      onClick={() => void handleProbeServer(selectedServer.id)}
                    >
                      {t("app.retry")}
                    </button>
                  </div>
                ) : null}

                {/* Negotiated Protocol & Discovered Tools */}
                {selectedProbe ? (
                  <div className="cy-card">
                    <div className="cy-card-head">
                      <div className="cy-card-title-row">
                        <h3 className="cy-card-section-label">
                          <IconWrench size={14} />
                          <span>
                            {toolCountLabel(selectedProbe.tools.length)}
                          </span>
                        </h3>
                        <span className="cy-tag cy-mono" data-tone="mint">
                          {selectedProbe.connection.version}
                        </span>
                        <span className="cy-tag" data-tone="accent">
                          {selectedProbe.connection.dialect === "per_request"
                            ? t("v1.mcpDialectPerRequest")
                            : selectedProbe.connection.dialect === "initialize"
                              ? t("v1.mcpDialectInitialize")
                              : selectedProbe.connection.dialect}
                        </span>
                      </div>
                    </div>

                    {selectedProbe.tools.length === 0 ? (
                      <p className="cy-card-subtitle">{t("mcp.noTools")}</p>
                    ) : (
                      <div className="cy-v1-probe-tools">
                        {selectedProbe.tools.length >= 5 && (
                          <input
                            type="search"
                            className="cy-input"
                            aria-label={t("mcp.findTool")}
                            placeholder={t("mcp.findTool")}
                            value={toolFilter}
                            onChange={(e) => setToolFilter(e.target.value)}
                          />
                        )}
                        {!shownTools.length && <p className="cy-card-subtitle" role="status">{t("mcp.noMatchingTools")}</p>}
                        {shownTools.map((tool) => {
                          const toolKey = `${selectedServer.id}::${tool.name}`;
                          const isOpen = Boolean(expandedTools[toolKey]);
                          const schemaText = isOpen && tool.inputSchema != null ? formatSchemaJson(tool.inputSchema) : "";
                          const isCopied = copiedKey === toolKey;

                          return (
                            <div
                              key={toolKey}
                              className={cn(
                                "cy-v1-probe-tool-card",
                                isOpen && "is-open"
                              )}
                            >
                              <button
                                type="button"
                                className="cy-v1-probe-tool-head"
                                aria-expanded={isOpen}
                                onClick={() =>
                                  setExpandedTools((prev) => ({
                                    ...prev,
                                    [toolKey]: !prev[toolKey],
                                  }))
                                }
                              >
                                <IconChevronDown
                                  size={13}
                                  className={cn(
                                    "cy-v1-probe-chevron",
                                    isOpen && "is-rotated"
                                  )}
                                />
                                <span className="cy-mono cy-v1-probe-tool-name">
                                  {tool.name}
                                </span>
                                {tool.description ? (
                                  <span className="cy-v1-probe-tool-desc">
                                    {tool.description}
                                  </span>
                                ) : null}
                              </button>

                              <div
                                className="cy-accordion-body"
                                data-open={isOpen ? "true" : "false"}
                              >
                                <div className="cy-accordion-inner">
                                  {isOpen && (schemaText ? (
                                    <div className="cy-v1-probe-schema-wrap">
                                      <div className="cy-v1-probe-schema-bar">
                                        <span>{t("mcp.schemaLabel")}</span>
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
                                      <pre className="cy-v1-schema-pre cy-mono">
                                        {renderHighlightedJson(schemaText)}
                                      </pre>
                                    </div>
                                  ) : (
                                    <p className="cy-card-subtitle">{t("mcp.schemaUnavailable")}</p>
                                  ))}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
