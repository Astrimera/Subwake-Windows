import { useSmoothPresence } from "../lib/useRoomDisclosure";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  LocalProject,
  StatusTone,
  V1Capabilities,
  V1ChatImportFormat,
  V1ChatImportResponse,
  V1McpImportFormat,
  V1McpImportResponse,
  V1SkillImportResponse,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { basename, cn, formatBytes } from "../lib/format";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import { hasV1Feature, v1Api } from "../lib/v1Client";
import {
  IconAlert,
  IconBook,
  IconCheck,
  IconDownload,
  IconFile,
  IconFolderOpen,
  IconPlug,
  IconTrash,
  IconX,
  IconZap,
} from "./Icons";
import { CustomSelect } from "./CustomSelect";
import "../styles/quick-import.css";

export type HarnessImportTab = "chats" | "skills" | "mcp";

export interface HarnessImportModalProps {
  open: boolean;
  initialTab?: HarnessImportTab;
  projects: LocalProject[];
  v1Capabilities?: V1Capabilities | null;
  onClose: () => void;
  onImportedChats?: (chatIds: string[]) => void;
  onOpenImportedChat?: (chatId: string) => void;
  onExtensionsImported?: (skillId?: string) => void;
  onOpenMcpPage?: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

const TRANSCRIPTS_PER_BATCH = 16;
const DEFAULT_CHAT_FORMATS: V1ChatImportFormat[] = [
  "codex_jsonl",
  "claude_jsonl",
  "opencode_json",
  "gemini_session",
  "portable_json",
];

const DEFAULT_MCP_FORMATS: V1McpImportFormat[] = [
  "mcp_json",
  "codex_toml",
  "opencode_jsonc",
  "gemini_settings",
];

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err || "");
}

function importCounts(entries: { status?: string }[]) {
  const added = entries.filter(e => e.status === "imported").length;
  const existing = entries.filter(e => e.status === "already_imported").length;
  return { added, existing, skipped: entries.length - added - existing };
}

function importStatusTone(status: string | undefined): StatusTone {
  switch (status) {
    case "imported":
    case "available":
    case "ready":
      return "done";
    case "already_imported":
      return "active";
    case "authorization_required":
    case "changed":
      return "warn";
    case "requires_configuration":
    case "requires_adapter":
    default:
      return "error";
  }
}

export function HarnessImportModal({
  open,
  initialTab = "chats",
  projects,
  v1Capabilities,
  onClose,
  onImportedChats,
  onOpenImportedChat,
  onExtensionsImported,
  onOpenMcpPage,
  onNotify,
}: HarnessImportModalProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<HarnessImportTab>(initialTab);

  // Chat import state
  const [pendingFiles, setPendingFiles] = useState<string[]>([]);
  const [chatFiles, setChatFiles] = useState<string[]>([]);
  const [chatFormat, setChatFormat] = useState<V1ChatImportFormat | "">("");
  const [chatProjectId, setChatProjectId] = useState<string>("");
  const [chatBusy, setChatBusy] = useState<"preview" | "commit" | null>(null);
  const [chatError, setChatError] = useState<string>("");
  const [chatResult, setChatResult] = useState<V1ChatImportResponse | null>(null);

  // Skill import state
  const [skillPath, setSkillPath] = useState<string>("");
  const [skillBusy, setSkillBusy] = useState<"preview" | "commit" | null>(null);
  const [skillError, setSkillError] = useState<string>("");
  const [skillResult, setSkillResult] = useState<V1SkillImportResponse | null>(null);

  // MCP import state
  const [mcpFile, setMcpFile] = useState<string>("");
  const [mcpFormat, setMcpFormat] = useState<V1McpImportFormat | "">("");
  const [mcpBusy, setMcpBusy] = useState<"preview" | "commit" | null>(null);
  const [mcpError, setMcpError] = useState<string>("");
  const [mcpResult, setMcpResult] = useState<V1McpImportResponse | null>(null);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
    }
  }, [initialTab, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open]);

  const supportsChatImport =
    !v1Capabilities || hasV1Feature(v1Capabilities, "harness_chat_import");
  const supportsSkillImport =
    !v1Capabilities || hasV1Feature(v1Capabilities, "skill_package_import");
  const supportsMcpImport =
    !v1Capabilities || hasV1Feature(v1Capabilities, "mcp_config_import");

  const supportedChatFormats = useMemo(() => {
    const reported = v1Capabilities?.import_formats?.chats;
    if (Array.isArray(reported) && reported.length > 0) {
      return reported as V1ChatImportFormat[];
    }
    return DEFAULT_CHAT_FORMATS;
  }, [v1Capabilities]);

  const supportedMcpFormats = useMemo(() => {
    const reported = v1Capabilities?.import_formats?.mcp;
    if (Array.isArray(reported) && reported.length > 0) {
      return reported as V1McpImportFormat[];
    }
    return DEFAULT_MCP_FORMATS;
  }, [v1Capabilities]);

  const statusLabel = useCallback(
    (status: string | undefined) => {
      switch (status) {
        case "ready":
          return t("v1.harnessStatusReady");
        case "imported":
          return t("v1.harnessStatusImported");
        case "already_imported":
          return t("v1.harnessStatusAlreadyImported");
        case "available":
          return t("v1.harnessStatusAvailable");
        case "changed":
          return t("v1.harnessChanged");
        case "authorization_required":
          return t("v1.harnessStatusAuthRequired");
        case "requires_configuration":
        default:
          return t("v1.harnessStatusNeedsConfig");
      }
    },
    [t]
  );

  const chatFormatLabel = useCallback(
    (fmt: string) => {
      switch (fmt) {
        case "codex_jsonl":
          return t("v1.harnessFormatCodexJsonl");
        case "claude_jsonl":
          return t("v1.harnessFormatClaudeJsonl");
        case "opencode_json":
          return t("v1.harnessFormatOpencodeJson");
        case "gemini_session":
          return t("v1.harnessFormatGeminiSession");
        case "portable_json":
          return t("v1.harnessFormatPortableJson");
        default:
          return fmt;
      }
    },
    [t]
  );

  const mcpFormatLabel = useCallback(
    (fmt: string) => {
      switch (fmt) {
        case "mcp_json":
          return t("v1.harnessMcpFormatMcpJson");
        case "codex_toml":
          return t("v1.harnessMcpFormatCodexToml");
        case "opencode_jsonc":
          return t("v1.harnessMcpFormatOpencode");
        case "gemini_settings":
          return t("v1.harnessMcpFormatGemini");
        default:
          return fmt;
      }
    },
    [t]
  );

  /* ---- Chat Import Actions ---- */
  const handleRunChatImport = useCallback(
    async (preview: boolean, files = chatFiles) => {
      if (!files.length || !supportsChatImport) return;
      setChatError("");
      setChatBusy(preview ? "preview" : "commit");
      try {
        const reviewed = chatResult?.entries.flatMap(entry => entry.source_digest ? [entry.source_digest] : []);
        const res = await v1Api.importChats({
          files,
          expected_digests: !preview && reviewed?.length ? reviewed : undefined,
          format: chatFormat || undefined,
          project_id: chatProjectId || undefined,
          preview,
        });
        setChatResult(res);
        if (!preview) {
          const entries = res.entries || [];
          const ids = entries.filter(e => e.status === "imported")
            .map(e => e.chat_id).filter((id): id is string => !!id);
          const counts = importCounts(entries);
          if (ids.length) onImportedChats?.(ids);
          onNotify?.(t("v1.importChatCounts", counts), counts.skipped ? "info" : "success");
        }
      } catch (err) {
        const msg = errMsg(err);
        setChatError(msg);
        onNotify?.(msg, "error");
      } finally {
        setChatBusy(null);
      }
    },
    [chatFiles, chatFormat, chatProjectId, chatResult, onImportedChats, onNotify, supportsChatImport, t]
  );

  // Keep the remaining selections in memory. Every batch needs a fresh
  // preview before its digests may be submitted to the backend.
  const previewBatch = async (paths: string[]) => {
    const batch = paths.slice(0, TRANSCRIPTS_PER_BATCH);
    setChatFiles(batch);
    setPendingFiles(paths.slice(TRANSCRIPTS_PER_BATCH));
    setChatResult(null);
    await handleRunChatImport(true, batch);
  };

  const handlePickChatFiles = async (append: boolean) => {
    if (!hasDesktopBridge()) return;
    setChatError("");
    try {
      const picked = await desktopBridge.pickFiles({
        title: t("v1.harnessPickChatFiles"),
        filters: [
          { name: "Transcript Files (JSONL / JSON)", extensions: ["jsonl", "json"] },
          { name: "All Files", extensions: ["*"] },
        ],
      });
      if (picked.canceled || !picked.files || picked.files.length === 0) return;
      const incoming = picked.files.map((f) => f.path).filter(Boolean);
      await previewBatch([...new Set(append ? [...chatFiles, ...pendingFiles, ...incoming] : incoming)]);
    } catch (err) {
      setChatError(errMsg(err));
    }
  };

  /* ---- Skill Import Actions ---- */
  const runSkillImport = useCallback(
    async (targetPath: string, preview: boolean) => {
      if (!targetPath) return;
      setSkillError("");
      setSkillBusy(preview ? "preview" : "commit");
      try {
        const reviewed = !preview && skillResult?.checks_ids
          ? skillResult.entries.flatMap(entry => entry.id ? [entry.id] : []) : undefined;
        const res = await v1Api.importSkills(targetPath, preview, reviewed);
        setSkillResult(res);
        if (!preview) {
          const entries = res.entries || [];
          const target = entries.find((entry) => entry.status === "imported" && entry.id)
            ?? entries.find((entry) => entry.status === "already_imported" && entry.id);
          onExtensionsImported?.(target?.id ?? undefined);
          const counts = importCounts(entries);
          onNotify?.(t("v1.importSkillCounts", counts), counts.skipped ? "info" : "success");
        }
      } catch (err) {
        const msg = errMsg(err);
        setSkillError(msg);
        onNotify?.(msg, "error");
      } finally {
        setSkillBusy(null);
      }
    },
    [skillResult, onExtensionsImported, onNotify, t]
  );

  const handlePickSkillFolder = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    setSkillError("");
    try {
      const picked = await desktopBridge.pickFolder();
      if (picked.canceled || !picked.path) return;
      setSkillPath(picked.path);
      setSkillResult(null);
      if (supportsSkillImport) {
        await runSkillImport(picked.path, true);
      }
    } catch (err) {
      setSkillError(errMsg(err));
    }
  }, [runSkillImport, supportsSkillImport]);

  const handlePickSkillFile = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    setSkillError("");
    try {
      const picked = await desktopBridge.pickSingleFile({
        title: t("v1.harnessPickSkillFile"),
        filters: [
          { name: "SKILL.md", extensions: ["md"] },
          { name: "All Files", extensions: ["*"] },
        ],
      });
      if (picked.canceled || !picked.path) return;
      setSkillPath(picked.path);
      setSkillResult(null);
      if (supportsSkillImport) {
        await runSkillImport(picked.path, true);
      }
    } catch (err) {
      setSkillError(errMsg(err));
    }
  }, [runSkillImport, supportsSkillImport, t]);

  /* ---- MCP Import Actions ---- */
  const runMcpImport = useCallback(
    async (filePath: string, format: V1McpImportFormat | "", preview: boolean) => {
      if (!filePath) return;
      setMcpError("");
      setMcpBusy(preview ? "preview" : "commit");
      try {
        const res = await v1Api.importMcpServers(filePath, preview, format || undefined, mcpResult?.preview_digest);
        setMcpResult(res);
        if (!preview && res.preview) {
          setMcpError(t("v1.configImportChanged"));
        } else if (!preview) {
          onExtensionsImported?.();
          onNotify?.(
            `${t("v1.harnessStatusImported")}: ${res.mcp_servers?.length ?? 0}`,
            "success"
          );
        }
      } catch (err) {
        const msg = errMsg(err);
        setMcpError(msg);
        onNotify?.(msg, "error");
      } finally {
        setMcpBusy(null);
      }
    },
    [mcpResult?.preview_digest, onExtensionsImported, onNotify, t]
  );

  const handlePickMcpFile = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    setMcpError("");
    try {
      const picked = await desktopBridge.pickSingleFile({
        title: t("v1.harnessPickMcpFile"),
        filters: [
          { name: "MCP Config (JSON / JSONC / TOML)", extensions: ["json", "jsonc", "toml"] },
          { name: "All Files", extensions: ["*"] },
        ],
      });
      if (picked.canceled || !picked.path) return;
      setMcpFile(picked.path);
      setMcpResult(null);
      if (supportsMcpImport) {
        await runMcpImport(picked.path, mcpFormat, true);
      }
    } catch (err) {
      setMcpError(errMsg(err));
    }
  }, [mcpFormat, runMcpImport, supportsMcpImport, t]);

  const { shown, closingProps } = useSmoothPresence(open || null);
  if (!shown) return null;

  const canCommitChats =
    supportsChatImport &&
    chatFiles.length > 0 &&
    chatResult?.preview === true &&
    (chatResult.entries || []).some(e => e.status === "ready");
  const existingChats = chatResult?.preview && !canCommitChats
    ? new Set(chatResult.entries.flatMap(e => e.status === "already_imported" && e.chat_id ? [e.chat_id] : []))
    : null;
  const existingChat = existingChats?.size === 1 ? [...existingChats][0] : undefined;
  const countsLabel = chatResult && (!chatResult.preview || !canCommitChats)
    ? t("v1.importChatCounts", importCounts(chatResult.entries || []))
    : null;

  const canCommitSkills =
    supportsSkillImport &&
    Boolean(skillPath) &&
    skillResult?.preview === true &&
    (skillResult.entries || []).some(
      (e) => e.status === "ready" || e.status === "already_imported"
    );

  const canCommitMcp =
    supportsMcpImport &&
    Boolean(mcpFile) &&
    mcpResult?.preview === true &&
    (mcpResult.mcp_servers?.length ?? 0) > 0;

  return (
    <div
      className="cy-modal-backdrop"
      {...closingProps}
      role="dialog"
      aria-modal="true"
      aria-label={t("v1.harnessImportTitle")}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="cy-modal cy-hi-modal">
        <div className="cy-modal-header">
          <div className="cy-modal-title-group">
            <h2 className="cy-modal-title">{t("v1.harnessImportTitle")}</h2>
            <p className="cy-modal-subtitle">{t("v1.harnessImportSubtitle")}</p>
          </div>
          <button
            type="button"
            className="cy-icon-btn"
            onClick={onClose}
            aria-label={t("common.close")}
          >
            <IconX size={16} />
          </button>
        </div>

        <div className="cy-hi-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "chats"}
            className={cn("cy-hi-tab", tab === "chats" && "is-active")}
            onClick={() => setTab("chats")}
          >
            <IconZap size={13} />
            <span>{t("v1.harnessTabChats")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "skills"}
            className={cn("cy-hi-tab", tab === "skills" && "is-active")}
            onClick={() => setTab("skills")}
          >
            <IconBook size={13} />
            <span>{t("v1.harnessTabSkills")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "mcp"}
            className={cn("cy-hi-tab", tab === "mcp" && "is-active")}
            onClick={() => setTab("mcp")}
          >
            <IconPlug size={13} />
            <span>{t("v1.harnessTabMcp")}</span>
          </button>
        </div>

        <div className="cy-hi-body">
          {/* ---- TAB 1: CHATS ---- */}
          {tab === "chats" ? (
            <>
              {!supportsChatImport ? (
                <div className="cy-alert" role="alert">
                  <IconAlert size={14} />
                  <span>{t("v1.harnessFeatureUnavailable")}</span>
                </div>
              ) : null}

              <div className="cy-hi-controls">
                <label className="cy-hi-field">
                  <span className="cy-hi-label">{t("v1.harnessFormatLabel")}</span>
                  <CustomSelect
                    className="cy-hi-select"
                    ariaLabel={t("v1.harnessFormatLabel")}
                    value={chatFormat}
                    disabled={chatBusy !== null}
                    options={[
                      { value: "", label: t("v1.harnessFormatAuto") },
                      ...supportedChatFormats.map((fmt) => ({
                        value: fmt,
                        label: chatFormatLabel(fmt),
                      })),
                    ]}
                    onChange={(val) => {
                      setChatFormat(val as V1ChatImportFormat | "");
                      setChatResult(null);
                    }}
                  />
                </label>

                <label className="cy-hi-field">
                  <span className="cy-hi-label">{t("v1.harnessTargetProject")}</span>
                  <CustomSelect
                    className="cy-hi-select"
                    ariaLabel={t("v1.harnessTargetProject")}
                    value={chatProjectId}
                    disabled={chatBusy !== null}
                    options={[
                      { value: "", label: t("v1.harnessTargetStandalone") },
                      ...projects.map((p) => ({
                        value: p.id,
                        label: `${p.label || basename(p.cwd)} — ${p.cwd}`,
                      })),
                    ]}
                    onChange={(val) => {
                      setChatProjectId(val);
                      setChatResult(null);
                    }}
                  />
                </label>
              </div>

              <div className="cy-hi-picker-row">
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={!supportsChatImport || chatBusy !== null}
                  onClick={() => void handlePickChatFiles(false)}
                >
                  <IconFile size={13} />
                  <span>{t("v1.harnessPickChatFiles")}</span>
                </button>
                {chatFiles.length > 0 && chatFiles.length < TRANSCRIPTS_PER_BATCH ? (
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={!supportsChatImport || chatBusy !== null}
                    onClick={() => void handlePickChatFiles(true)}
                  >
                    <span>{t("v1.harnessAddMoreFiles")}</span>
                  </button>
                ) : null}
                {chatFiles.length > 0 || pendingFiles.length > 0 ? (
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={chatBusy !== null}
                    onClick={() => {
                      setChatFiles([]);
                      setPendingFiles([]);
                      setChatResult(null);
                      setChatError("");
                    }}
                  >
                    <IconTrash size={12} />
                    <span>{t("v1.harnessClearFiles")}</span>
                  </button>
                ) : null}
                <span className="cy-pill cy-tabular" data-tone="idle">
                  {chatFiles.length} / {TRANSCRIPTS_PER_BATCH}
                </span>
              </div>

              {pendingFiles.length ? (
                <div className="cy-hi-picker-row">
                  <span className="cy-hi-hint" role="status">{t("v1.harnessPendingFiles", { count: pendingFiles.length })}</span>
                  {(!chatFiles.length || (chatResult && !canCommitChats)) && (
                    <NextBatchButton disabled={chatBusy !== null} onNext={() => void previewBatch(pendingFiles)} />
                  )}
                </div>
              ) : <p className="cy-hi-hint">{t("v1.harnessFileLimitHint")}</p>}

              {chatFiles.length > 0 ? (
                <div className="cy-hi-selected-box">
                  {chatFiles.map((filePath) => (
                    <div key={filePath} className="cy-hi-file-chip-row">
                      <span className="cy-hi-file-chip-name cy-mono" title={filePath}>
                        {basename(filePath)}
                      </span>
                      <button
                        type="button"
                        className="cy-icon-btn"
                        disabled={chatBusy !== null}
                        aria-label={t("common.delete")}
                        onClick={() => {
                          setChatFiles((prev) => prev.filter((p) => p !== filePath));
                          setChatError("");
                          setChatResult(null);
                        }}
                      >
                        <IconX size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}

              {chatError ? (
                <div className="cy-alert" role="alert">
                  <IconAlert size={14} />
                  <span>{chatError}</span>
                </div>
              ) : null}

              {countsLabel && <p className="cy-hi-hint" role="status">{countsLabel}</p>}
              {chatResult?.entries?.length ? (
                <div className="cy-hi-results">
                  {chatResult.entries.map((entry, idx) => {
                    const tone = importStatusTone(entry.status);
                    return (
                      <div
                        key={`${entry.file}-${idx}`}
                        className={cn(
                          "cy-hi-entry",
                          tone === "error" && "is-error",
                          tone === "done" && "is-ok"
                        )}
                      >
                        <div className="cy-hi-entry-top">
                          <div className="cy-hi-entry-title">
                            <span>{entry.title || entry.file}</span>
                            <span className="cy-pill" data-tone={tone}>
                              {statusLabel(entry.status)}
                            </span>
                          </div>
                          {entry.chat_id ? (
                            <button
                              type="button"
                              className="cy-btn cy-btn-primary cy-btn-sm"
                              onClick={() => {
                                onOpenImportedChat?.(entry.chat_id!);
                                onClose();
                              }}
                            >
                              <IconCheck size={12} />
                              <span>{t("v1.harnessOpenChat")}</span>
                            </button>
                          ) : null}
                        </div>
                        <div className="cy-hi-entry-meta">
                          <span className="cy-mono">{entry.file}</span>
                          {entry.format ? (
                            <span className="cy-tag cy-mono">{entry.format}</span>
                          ) : null}
                          <span>
                            {t("v1.harnessMessagesCount", {
                              count: entry.message_count,
                            })}
                          </span>
                          {entry.skipped_records > 0 ? (
                            <span>
                              {t("v1.harnessSkippedCount", {
                                count: entry.skipped_records,
                              })}
                            </span>
                          ) : null}
                        </div>
                        {entry.detail ? (
                          <div className="cy-hi-entry-detail">{entry.detail}</div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </>
          ) : null}

          {/* ---- TAB 2: SKILLS ---- */}
          {tab === "skills" ? (
            <>
              {!supportsSkillImport ? (
                <div className="cy-alert" role="alert">
                  <IconAlert size={14} />
                  <span>{t("v1.harnessFeatureUnavailable")}</span>
                </div>
              ) : null}

              <div className="cy-hi-picker-row">
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={!supportsSkillImport || skillBusy !== null}
                  onClick={() => void handlePickSkillFolder()}
                >
                  <IconFolderOpen size={13} />
                  <span>{t("v1.harnessPickSkillFolder")}</span>
                </button>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={!supportsSkillImport || skillBusy !== null}
                  onClick={() => void handlePickSkillFile()}
                >
                  <IconFile size={13} />
                  <span>{t("v1.harnessPickSkillFile")}</span>
                </button>
              </div>

              <p className="cy-hi-hint">{t("v1.harnessSkillHint")}</p>

              {skillPath ? (
                <div className="cy-hi-selected-box">
                  <div className="cy-hi-file-chip-row">
                    <span className="cy-hi-file-chip-name cy-mono" title={skillPath}>
                      {skillPath}
                    </span>
                    <button
                      type="button"
                      className="cy-icon-btn"
                      disabled={skillBusy !== null}
                      aria-label={t("common.clear")}
                      onClick={() => {
                        setSkillPath("");
                        setSkillResult(null);
                        setSkillError("");
                      }}
                    >
                      <IconX size={12} />
                    </button>
                  </div>
                </div>
              ) : null}

              {skillError ? (
                <div className="cy-alert" role="alert">
                  <IconAlert size={14} />
                  <span>{skillError}</span>
                </div>
              ) : null}

              {skillResult?.entries?.length ? (
                <div className="cy-hi-results">
                  {skillResult.entries.map((entry, idx) => {
                    const tone = importStatusTone(entry.status);
                    return (
                      <div
                        key={`${entry.name}-${idx}`}
                        className={cn(
                          "cy-hi-entry",
                          tone === "error" && "is-error",
                          tone === "done" && "is-ok"
                        )}
                      >
                        <div className="cy-hi-entry-top">
                          <div className="cy-hi-entry-title">
                            <span>{entry.name}</span>
                            <span className="cy-pill" data-tone={tone}>
                              {statusLabel(entry.status)}
                            </span>
                          </div>
                          <span className="cy-hi-entry-meta cy-tabular">
                            {t("v1.harnessSkillFilesBytes", {
                              files: entry.files,
                              size: formatBytes(entry.bytes),
                            })}
                          </span>
                        </div>
                        {entry.id ? (
                          <div className="cy-hi-entry-meta cy-mono">{entry.id}</div>
                        ) : null}
                        {entry.detail ? (
                          <div className="cy-hi-entry-detail">{entry.detail}</div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </>
          ) : null}

          {/* ---- TAB 3: MCP ---- */}
          {tab === "mcp" ? (
            <>
              {!supportsMcpImport ? (
                <div className="cy-alert" role="alert">
                  <IconAlert size={14} />
                  <span>{t("v1.harnessFeatureUnavailable")}</span>
                </div>
              ) : null}

              <div className="cy-hi-controls">
                <label className="cy-hi-field">
                  <span className="cy-hi-label">{t("v1.harnessFormatLabel")}</span>
                  <CustomSelect
                    className="cy-hi-select"
                    ariaLabel={t("v1.harnessFormatLabel")}
                    value={mcpFormat}
                    disabled={mcpBusy !== null}
                    options={[
                      { value: "", label: t("v1.harnessMcpFormatAuto") },
                      ...supportedMcpFormats.map((fmt) => ({
                        value: fmt,
                        label: mcpFormatLabel(fmt),
                      })),
                    ]}
                    onChange={(val) => {
                      const nextFmt = val as V1McpImportFormat | "";
                      setMcpFormat(nextFmt);
                      setMcpResult(null);
                    }}
                  />
                </label>
              </div>

              <div className="cy-hi-picker-row">
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={!supportsMcpImport || mcpBusy !== null}
                  onClick={() => void handlePickMcpFile()}
                >
                  <IconDownload size={13} />
                  <span>{t("v1.harnessPickMcpFile")}</span>
                </button>
                {mcpResult?.format ? (
                  <span className="cy-pill cy-mono" data-tone="active">
                    {t("v1.harnessMcpDetectedFormat", { format: mcpResult.format })}
                  </span>
                ) : null}
              </div>

              {mcpFile ? (
                <div className="cy-hi-selected-box">
                  <div className="cy-hi-file-chip-row">
                    <span className="cy-hi-file-chip-name cy-mono" title={mcpFile}>
                      {mcpFile}
                    </span>
                    <button
                      type="button"
                      className="cy-icon-btn"
                      disabled={mcpBusy !== null}
                      aria-label={t("common.clear")}
                      onClick={() => {
                        setMcpFile("");
                        setMcpResult(null);
                        setMcpError("");
                      }}
                    >
                      <IconX size={12} />
                    </button>
                  </div>
                </div>
              ) : null}

              {mcpError ? (
                <div className="cy-alert" role="alert">
                  <IconAlert size={14} />
                  <span>{mcpError}</span>
                </div>
              ) : null}

              {mcpResult ? (
                <div className="cy-hi-results">
                  {(mcpResult.mcp_servers || []).map((srv) => (
                    <div key={srv.id} className="cy-hi-entry is-ok">
                      <div className="cy-hi-entry-top">
                        <div className="cy-hi-entry-title">
                          <span>{srv.spec.name}</span>
                          <span className="cy-tag cy-mono">{srv.spec.transport.type}</span>
                          <span className="cy-pill" data-tone="done">
                            {mcpResult.preview
                              ? t("v1.harnessStatusReady")
                              : t("v1.harnessStatusImported")}
                          </span>
                        </div>
                      </div>
                      <div className="cy-hi-entry-meta cy-mono">
                        {srv.spec.transport.type === "stdio"
                          ? [srv.spec.transport.command, ...(srv.spec.transport.args || [])].join(" ")
                          : srv.spec.transport.url}
                      </div>
                    </div>
                  ))}

                  {(mcpResult.report || []).map((item, idx) => {
                    const obj =
                      typeof item === "string"
                        ? { name: `#${idx + 1}`, status: "requires_configuration", detail: item }
                        : item;
                    const tone = importStatusTone(obj.status);
                    return (
                      <div
                        key={`rep-${idx}`}
                        className={cn(
                          "cy-hi-entry",
                          tone === "error" && "is-error",
                          tone === "done" && "is-ok"
                        )}
                      >
                        <div className="cy-hi-entry-top">
                          <div className="cy-hi-entry-title">
                            <span>{obj.name || "MCP"}</span>
                            <span className="cy-pill" data-tone={tone}>
                              {statusLabel(obj.status)}
                            </span>
                          </div>
                        </div>
                        {obj.detail ? (
                          <div className="cy-hi-entry-detail">{obj.detail}</div>
                        ) : null}
                      </div>
                    );
                  })}

                  {!mcpResult.preview && onOpenMcpPage ? (
                    <div>
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        onClick={() => {
                          onOpenMcpPage();
                          onClose();
                        }}
                      >
                        <IconPlug size={12} />
                        <span>{t("v1.harnessMcpGoPage")}</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="cy-hi-footer">
          <button type="button" className="cy-btn cy-btn-sm" onClick={onClose}>
            {t("common.close")}
          </button>

          <div className="cy-hi-footer-right">
            {tab === "chats" ? (
              <>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={!supportsChatImport || chatFiles.length === 0 || chatBusy !== null}
                  onClick={() => void handleRunChatImport(true)}
                >
                  {chatBusy === "preview"
                    ? t("v1.harnessPreviewing")
                    : t("v1.harnessPreviewBtn")}
                </button>
                {existingChat && onOpenImportedChat ? (
                  <button type="button" className="cy-btn cy-btn-primary cy-btn-sm"
                    disabled={chatBusy !== null}
                    onClick={() => {
                      onOpenImportedChat(existingChat);
                      onClose();
                      if (countsLabel) onNotify?.(countsLabel, "info");
                    }}>
                    <IconCheck size={13} />
                    {t("v1.harnessOpenExisting")}
                  </button>
                ) : (
                  <button type="button" className="cy-btn cy-btn-primary cy-btn-sm"
                    disabled={!canCommitChats || chatBusy !== null}
                    onClick={() => void handleRunChatImport(false)}>
                    <IconDownload size={13} />
                    {chatBusy === "commit" ? t("v1.harnessCommitting") : t("v1.harnessCommitBtn")}
                  </button>
                )}
              </>
            ) : null}

            {tab === "skills" ? (
              <>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={!supportsSkillImport || !skillPath || skillBusy !== null}
                  onClick={() => void runSkillImport(skillPath, true)}
                >
                  {skillBusy === "preview"
                    ? t("v1.harnessPreviewing")
                    : t("v1.harnessPreviewBtn")}
                </button>
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={!canCommitSkills || skillBusy !== null}
                  onClick={() => void runSkillImport(skillPath, false)}
                >
                  <IconDownload size={13} />
                  <span>
                    {skillBusy === "commit"
                      ? t("v1.harnessCommitting")
                      : t("v1.harnessCommitBtn")}
                  </span>
                </button>
              </>
            ) : null}

            {tab === "mcp" ? (
              <>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={!supportsMcpImport || !mcpFile || mcpBusy !== null}
                  onClick={() => void runMcpImport(mcpFile, mcpFormat, true)}
                >
                  {mcpBusy === "preview"
                    ? t("v1.harnessPreviewing")
                    : t("v1.harnessPreviewBtn")}
                </button>
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={!canCommitMcp || mcpBusy !== null}
                  onClick={() => void runMcpImport(mcpFile, mcpFormat, false)}
                >
                  <IconDownload size={13} />
                  <span>
                    {mcpBusy === "commit"
                      ? t("v1.harnessCommitting")
                      : t("v1.harnessCommitBtn")}
                  </span>
                </button>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function NextBatchButton({ disabled, onNext }: { disabled: boolean; onNext: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="cy-btn cy-btn-sm" onClick={onNext} disabled={disabled}>
      {t("v1.harnessPreviewNext")}
    </button>
  );
}
