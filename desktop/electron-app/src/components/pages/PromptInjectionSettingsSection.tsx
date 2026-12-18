import React, { useCallback, useEffect, useMemo, useState } from "react";
import { isSettingsConflict, useSectionDraft, type DraftListener } from "./settingsDraft";
import { useI18n } from "../../i18n";
import { cn } from "../../lib/format";
import {
  DEFAULT_PROMPT_INJECTION_SETTINGS,
  MAX_PROMPT_INJECTION_BYTES,
  MAX_PROMPT_INJECTION_PRESETS,
  PROMPT_INJECTION_LAYERS,
  estimatePromptMetrics,
  normalizePromptInjectionSettings,
} from "../../lib/promptInjection";
import { v1Api } from "../../lib/v1Client";
import type {
  V1CodexAgentsMdImport,
  V1CodexAgentsMdStatus,
  V1PromptInjectionLayer,
  V1PromptInjectionPreset,
  V1PromptInjectionSettings,
} from "../../types/protocol";
import {
  IconCheck,
  IconCode,
  IconCompose,
  IconDownload,
  IconLayers,
  IconPlus,
  IconRefresh,
  IconSave,
  IconSparkles,
  IconTrash,
  IconX,
} from "../Icons";

export interface PromptInjectionSettingsSectionProps {
  onDraft?: DraftListener;
  promptInjectionSettings?: V1PromptInjectionSettings | null;
  onPromptInjectionSettingsSaved?: (settings: V1PromptInjectionSettings) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

interface PresetDraft {
  id: string;
  name: string;
  description: string;
  layer: V1PromptInjectionLayer;
  content: string;
  enabled_globally: boolean;
}

const EMPTY_PRESET_DRAFT: PresetDraft = {
  id: "",
  name: "",
  description: "",
  layer: "developer",
  content: "",
  enabled_globally: false,
};

function layerLabelKey(layer: V1PromptInjectionLayer): string {
  switch (layer) {
    case "developer":
      return "promptInjection.layerDeveloper";
    case "agents_md":
      return "promptInjection.layerAgentsMd";
    case "user_prefix":
      return "promptInjection.layerUserPrefix";
  }
}

function layerHintKey(layer: V1PromptInjectionLayer): string {
  switch (layer) {
    case "developer":
      return "promptInjection.layerDeveloperHint";
    case "agents_md":
      return "promptInjection.layerAgentsMdHint";
    case "user_prefix":
      return "promptInjection.layerUserPrefixHint";
  }
}

function layerShortLabel(layer: V1PromptInjectionLayer): string {
  switch (layer) {
    case "developer":
      return "Developer";
    case "agents_md":
      return "AGENTS.md";
    case "user_prefix":
      return "User Prefix";
  }
}

export function PromptInjectionSettingsSection({
  onDraft,
  promptInjectionSettings = null,
  onPromptInjectionSettingsSaved,
  onNotify,
}: PromptInjectionSettingsSectionProps) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<V1PromptInjectionSettings>(() =>
    promptInjectionSettings
      ? normalizePromptInjectionSettings(promptInjectionSettings)
      : { ...DEFAULT_PROMPT_INJECTION_SETTINGS, presets: [] }
  );
  const [draft, setDraft] = useState<V1PromptInjectionSettings>(() =>
    promptInjectionSettings
      ? normalizePromptInjectionSettings(promptInjectionSettings)
      : { ...DEFAULT_PROMPT_INJECTION_SETTINGS, presets: [] }
  );
  const [codexStatus, setCodexStatus] = useState<V1CodexAgentsMdStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  // A refresh replaces both drafts and a successful preset save closes its
  // editor. Don't accept edits that the pending response would then erase.
  const busy = loading || saving;
  const [preview, setPreview] = useState<V1CodexAgentsMdImport | null>(null);
  const [undoImport, setUndoImport] = useState<Pick<V1PromptInjectionSettings, "content" | "enabled" | "layer"> | null>(null);
  const [error, setError] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  // Preset editor state
  const [editingPreset, setEditingPreset] = useState<PresetDraft | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [presetError, setPresetError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    v1Api
      .getPromptInjection(controller.signal)
      .then((view) => {
        if (controller.signal.aborted) return;
        const norm = normalizePromptInjectionSettings(view.settings);
        setSaved(norm);
        setDraft(norm);
        setDeleting(null);
        setEditingPreset(null);
        setPreview(null);
        setUndoImport(null);
        setCodexStatus(view.codex_agents_md);
        onPromptInjectionSettingsSaved?.(norm);
        setError("");
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadNonce]);

  const globalDirty = useMemo(
    () =>
      draft.enabled !== saved.enabled ||
      draft.layer !== saved.layer ||
      draft.content !== saved.content,
    [draft.content, draft.enabled, draft.layer, saved.content, saved.enabled, saved.layer]
  );

  const dirty = globalDirty || editingPreset !== null;
  useSectionDraft("prompts", dirty, onDraft);
  const stale = (promptInjectionSettings?.revision ?? 0) > saved.revision;
  useEffect(() => {
    if (!dirty && !saving && !loading && promptInjectionSettings && stale) {
      const norm = normalizePromptInjectionSettings(promptInjectionSettings);
      setSaved(norm);
      setDraft(norm);
      setUndoImport(null);
      setDeleting(null);
    }
  }, [dirty, saving, loading, promptInjectionSettings, stale]);

  const globalMetrics = useMemo(() => estimatePromptMetrics(draft.content), [draft.content]);
  const globalTooLarge = globalMetrics.bytes > MAX_PROMPT_INJECTION_BYTES;
  const appended = preview ? [draft.content, preview.content].filter(Boolean).join("\n\n") : "";
  const cannotAppend = !!preview && estimatePromptMetrics(appended).bytes > MAX_PROMPT_INJECTION_BYTES;

  const applyPreview = (append: boolean) => {
    if (!preview || saving || (append && cannotAppend)) return;
    const { enabled, content, layer } = draft;
    setUndoImport({ enabled, content, layer });
    setDraft(append ? { ...draft, content: appended }
      : { ...draft, enabled: true, layer: "agents_md", content: preview.content });
    setPreview(null);
    onNotify?.(t("promptInjection.importedGlobalNotice"), "info");
  };

  const persistSettings = useCallback(
    async (nextSettings: V1PromptInjectionSettings, successMessage?: string, saveGlobal = false) => {
      if (stale) return null;
      setSaving(true);
      setError("");
      try {
        const view = await v1Api.updatePromptInjection({
          ...nextSettings,
          developer_mode:
            promptInjectionSettings?.developer_mode ?? nextSettings.developer_mode,
        });
        const norm = normalizePromptInjectionSettings(view.settings);
        setSaved(norm);
        if (saveGlobal) setUndoImport(null);
        // Editing presets and saving the global prompt are independent actions.
        setDraft((current) => saveGlobal ? norm : {
          ...norm, enabled: current.enabled, content: current.content, layer: current.layer,
        });
        setDeleting(null);
        setCodexStatus(view.codex_agents_md);
        onPromptInjectionSettingsSaved?.(norm);
        if (successMessage) {
          onNotify?.(successMessage, "success");
        }
        return norm;
      } catch (failure) {
        const msg = isSettingsConflict(failure) ? t("settings.conflictHint")
          : failure instanceof Error ? failure.message : String(failure);
        setError(msg);
        onNotify?.(msg, "error");
        return null;
      } finally {
        setSaving(false);
      }
    },
    [onNotify, onPromptInjectionSettingsSaved, promptInjectionSettings?.developer_mode, stale, t]
  );

  const handleSaveGlobal = useCallback(async () => {
    if (saving || globalTooLarge) return;
    await persistSettings(
      {
        ...saved,
        enabled: draft.enabled,
        layer: draft.layer,
        content: draft.content,
      },
      t("promptInjection.savedToast"),
      true
    );
  }, [draft.content, draft.enabled, draft.layer, globalTooLarge, persistSettings, saved, saving, t]);

  const handleResetGlobal = useCallback(() => {
    setUndoImport(null);
    setPreview(null);
    setDraft((prev) => ({
      ...prev,
      enabled: saved.enabled,
      layer: saved.layer,
      content: saved.content,
    }));
    setError("");
  }, [saved.content, saved.enabled, saved.layer]);

  const handleImportCodexAgents = useCallback(
    async (target: "global" | "preset") => {
      if (importing || saving) return;
      setImporting(true);
      setError("");
      try {
        const imported = await v1Api.importCodexAgentsMd();
        if (!imported.content.trim()) throw new Error(t("promptInjection.importEmpty"));
        if (target === "global") {
          setPreview(imported);
        } else {
          setPresetError("");
          setEditingPreset({
            id: "",
            name: "Codex AGENTS.md",
            description: Array.from(imported.path).length > 240 ? "…" + Array.from(imported.path).slice(-239).join("") : imported.path,
            layer: "agents_md",
            content: imported.content,
            enabled_globally: false,
          });
          onNotify?.(
            imported.truncated
              ? t("promptInjection.importedTruncated")
              : t("promptInjection.importedPresetNotice"),
            "info"
          );
        }
      } catch (failure) {
        const msg = failure instanceof Error ? failure.message : String(failure);
        setError(msg);
        onNotify?.(msg, "error");
      } finally {
        setImporting(false);
      }
    },
    [importing, onNotify, saving, t]
  );

  const handleTogglePresetGlobal = useCallback(
    async (preset: V1PromptInjectionPreset) => {
      if (saving) return;
      const nextPresets = saved.presets.map((p) =>
        p.id === preset.id ? { ...p, enabled_globally: !p.enabled_globally } : p
      );
      await persistSettings({
        ...saved,
        presets: nextPresets,
      });
    },
    [persistSettings, saved, saving]
  );

  const handleDeletePreset = useCallback(
    async (preset: V1PromptInjectionPreset) => {
      if (saving) return;
      const nextPresets = saved.presets.filter((p) => p.id !== preset.id);
      const ok = await persistSettings(
        {
          ...saved,
          presets: nextPresets,
        },
        t("promptInjection.presetDeleted")
      );
      if (ok && editingPreset?.id === preset.id) {
        setEditingPreset(null);
      }
    },
    [editingPreset?.id, persistSettings, saved, saving, t]
  );

  const handleSavePreset = useCallback(async () => {
    if (!editingPreset || saving) return;
    const trimmedName = editingPreset.name.trim();
    if (!trimmedName) {
      setPresetError(t("promptInjection.presetNameRequired"));
      return;
    }
    const metrics = estimatePromptMetrics(editingPreset.content);
    if (metrics.bytes > MAX_PROMPT_INJECTION_BYTES) {
      setPresetError(t("promptInjection.contentTooLarge"));
      return;
    }
    setPresetError("");
    const existingIdx = editingPreset.id
      ? saved.presets.findIndex((p) => p.id === editingPreset.id)
      : -1;
    const nextItem: V1PromptInjectionPreset = {
      id: editingPreset.id,
      name: trimmedName,
      description: editingPreset.description.trim(),
      layer: editingPreset.layer,
      content: editingPreset.content,
      enabled_globally: editingPreset.enabled_globally,
      updated_at: Date.now(),
    };
    const nextPresets =
      existingIdx >= 0
        ? saved.presets.map((p, idx) => (idx === existingIdx ? nextItem : p))
        : [...saved.presets, nextItem];
    const ok = await persistSettings(
      {
        ...saved,
        presets: nextPresets,
      },
      t("promptInjection.presetSaved")
    );
    if (ok) {
      setEditingPreset(null);
    }
  }, [editingPreset, persistSettings, saved, saving, t]);

  const presetMetrics = useMemo(
    () => (editingPreset ? estimatePromptMetrics(editingPreset.content) : null),
    [editingPreset]
  );

  return (
    <>
      <div className="cy-settings-section-head">
        <div>
          <h1 className="cy-settings-section-title">{t("promptInjection.title")}</h1>
          <p className="cy-settings-section-desc">{t("promptInjection.subtitle")}</p>
        </div>
        <button
          type="button"
          className="cy-btn cy-btn-ghost cy-btn-sm"
          disabled={busy || importing}
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          <IconRefresh size={13} className={cn(loading && "cy-spin")} />
          <span>{t(dirty ? "settings.reloadDraft" : "common.refresh")}</span>
        </button>
      </div>

      {stale || error ? (
        <div className="cy-settings-offline-banner" role="alert">
          <span>{stale ? t("settings.conflictHint") : error}</span>
        </div>
      ) : null}

      {/* Card 1: Global Prompt Injection */}
      <section className="cy-page-card cy-pi-card">
        <div className="cy-page-card-head">
          <div className="cy-page-card-title-row">
            <span className="cy-page-card-icon is-violet" aria-hidden="true">
              <IconSparkles size={15} />
            </span>
            <div>
              <h2 className="cy-page-card-title">{t("promptInjection.globalTitle")}</h2>
              <p className="cy-page-card-desc">{t("promptInjection.globalDesc")}</p>
            </div>
          </div>
          <div className="cy-page-card-actions">
            <span className={cn("cy-pi-status-pill", draft.enabled && "is-on")}>
              {draft.enabled
                ? `${t("promptInjection.enabled")} · ${layerShortLabel(draft.layer)}`
                : t("promptInjection.disabled")}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={draft.enabled}
              aria-label={t("promptInjection.enableGlobal")}
              className="cy-switch"
              disabled={busy}
              onClick={() => { setUndoImport(null); setDraft((prev) => ({ ...prev, enabled: !prev.enabled })); }}
            >
              <span className="cy-switch-thumb" />
            </button>
          </div>
        </div>

        <div className="cy-pi-body">
          {/* Layer selector */}
          <div className="cy-pi-field">
            <div className="cy-pi-field-head">
              <label className="cy-pi-label">{t("promptInjection.layerLabel")}</label>
              <span className="cy-pi-hint">{t(layerHintKey(draft.layer))}</span>
            </div>
            <div className="cy-pi-seg" role="radiogroup" aria-label={t("promptInjection.layerLabel")}>
              {PROMPT_INJECTION_LAYERS.map((layer) => {
                const active = draft.layer === layer;
                return (
                  <button
                    key={layer}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={cn("cy-pi-seg-btn", active && "is-active")}
                    disabled={busy}
                    onClick={() => { setUndoImport(null); setDraft((prev) => ({ ...prev, layer })); }}
                  >
                    {t(layerLabelKey(layer))}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Prompt textarea */}
          <div className="cy-pi-field">
            <div className="cy-pi-field-head">
              <label className="cy-pi-label" htmlFor="cy-pi-global-textarea">
                {t("promptInjection.contentLabel")}
              </label>
              <span className={cn("cy-pi-metrics cy-tabular", globalTooLarge && "is-error")}>
                {t("promptInjection.metrics", {
                  chars: globalMetrics.chars,
                  tokens: globalMetrics.approxTokens,
                })}
              </span>
            </div>
            <textarea
              id="cy-pi-global-textarea"
              className="cy-pi-textarea"
              rows={7}
              disabled={busy}
              placeholder={t("promptInjection.contentPlaceholder")}
              value={draft.content}
              onChange={(e) => { setUndoImport(null); setDraft({ ...draft, content: e.currentTarget.value }); }}
            />
            {globalTooLarge ? (
              <p className="cy-pi-field-error" role="alert">
                {t("promptInjection.contentTooLarge")}
              </p>
            ) : null}
          </div>

          {/* Codex AGENTS.md quick import bar */}
          {preview ? (
            <div className="cy-pi-import-preview" role="group" aria-label={t("promptInjection.importPreview")}>
              <strong>{t("promptInjection.importPreview")}</strong>
              <div className="cy-mono">{preview.path}</div>
              <pre className="cy-mono" tabIndex={0}>{preview.content}</pre>
              {preview.truncated && <span role="alert">{t("promptInjection.importedTruncated")}</span>}
              {draft.content && <span role="status">{t(cannotAppend ? "promptInjection.appendTooLarge" : "promptInjection.appendHint")}</span>}
              <div className="cy-pi-import-actions">
                {draft.content && <button type="button" className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={busy || cannotAppend} onClick={() => applyPreview(true)}>{t("promptInjection.appendImport")}</button>}
                <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
                  onClick={() => applyPreview(false)}>{t(draft.content ? "promptInjection.replaceImport" : "promptInjection.useImport")}</button>
                <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm"
                  onClick={() => setPreview(null)}>{t("common.cancel")}</button>
              </div>
            </div>
          ) : codexStatus?.available ? (
            <div className="cy-pi-import-bar">
              <div className="cy-pi-import-info">
                <IconDownload size={14} />
                <div>
                  <div className="cy-pi-import-title">{t("promptInjection.codexImportTitle")}</div>
                  <div className="cy-pi-import-path cy-mono" title={codexStatus.path}>
                    {codexStatus.path}
                  </div>
                </div>
              </div>
              <div className="cy-pi-import-actions">
                <button
                  type="button"
                  className="cy-btn cy-btn-ghost cy-btn-sm"
                  disabled={importing || busy}
                  onClick={() => void handleImportCodexAgents("global")}
                >
                  <span>{t("promptInjection.importToGlobal")}</span>
                </button>
                <button
                  type="button"
                  className="cy-btn cy-btn-ghost cy-btn-sm"
                  disabled={
                    importing ||
                    !!editingPreset ||
                    busy ||
                    saved.presets.length >= MAX_PROMPT_INJECTION_PRESETS
                  }
                  onClick={() => void handleImportCodexAgents("preset")}
                >
                  <span>{t("promptInjection.importAsPreset")}</span>
                </button>
              </div>
            </div>
          ) : null}

          <div className="cy-pi-footer">
            <div className="cy-pi-footer-meta">
              {globalDirty ? (
                <span className="cy-pi-dirty-dot">{t("promptInjection.unsavedChanges")}</span>
              ) : (
                <span className="cy-pi-saved-note">
                  <IconCheck size={12} />
                  <span>{t("promptInjection.inSync")}</span>
                </span>
              )}
            </div>
            <div className="cy-pi-footer-actions">
              {undoImport && (
                <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={busy}
                  onClick={() => { setDraft({ ...draft, ...undoImport }); setUndoImport(null); }}>
                  {t("promptInjection.undoImport")}
                </button>
              )}
              {globalDirty ? (
                <button
                  type="button"
                  className="cy-btn cy-btn-ghost cy-btn-sm"
                  disabled={busy}
                  onClick={handleResetGlobal}
                >
                  {t("common.reset")}
                </button>
              ) : null}
              <button
                type="button"
                className="cy-btn cy-btn-primary cy-btn-sm"
                disabled={!globalDirty || busy || stale || globalTooLarge}
                onClick={() => void handleSaveGlobal()}
              >
                <IconSave size={13} />
                <span>{saving ? t("common.saving") : t("common.save")}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Card 2: Reusable Prompt Presets */}
      <section className="cy-page-card cy-pi-card">
        <div className="cy-page-card-head">
          <div className="cy-page-card-title-row">
            <span className="cy-page-card-icon is-indigo" aria-hidden="true">
              <IconLayers size={15} />
            </span>
            <div>
              <h2 className="cy-page-card-title">
                {t("promptInjection.presetsTitle")}
                <span className="cy-pi-count cy-tabular">
                  {saved.presets.length}/{MAX_PROMPT_INJECTION_PRESETS}
                </span>
              </h2>
              <p className="cy-page-card-desc">{t("promptInjection.presetsDesc")}</p>
            </div>
          </div>
          <div className="cy-page-card-actions">
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              disabled={busy || importing || !!editingPreset || stale || saved.presets.length >= MAX_PROMPT_INJECTION_PRESETS}
              onClick={() => {
                setPresetError("");
                setEditingPreset({ ...EMPTY_PRESET_DRAFT });
              }}
            >
              <IconPlus size={13} />
              <span>{t("promptInjection.newPreset")}</span>
            </button>
          </div>
        </div>

        <div className="cy-pi-body">
          {editingPreset ? (
            <div className="cy-pi-editor-card">
              <div className="cy-pi-editor-head">
                <strong className="cy-pi-editor-title">
                  {editingPreset.id
                    ? t("promptInjection.editPreset")
                    : t("promptInjection.newPreset")}
                </strong>
                <button
                  type="button"
                  className="cy-icon-btn"
                  aria-label={t("common.cancel")}
                  disabled={busy}
                  onClick={() => {
                    setEditingPreset(null);
                    setPresetError("");
                  }}
                >
                  <IconX size={14} />
                </button>
              </div>

              <div className="cy-pi-editor-grid">
                <div className="cy-pi-field">
                  <label className="cy-pi-label" htmlFor="cy-pi-preset-name">
                    {t("promptInjection.presetNameLabel")}
                  </label>
                  <input
                    id="cy-pi-preset-name"
                    type="text"
                    className="cy-input"
                    maxLength={80}
                    placeholder={t("promptInjection.presetNamePlaceholder")}
                    disabled={busy}
                    value={editingPreset.name}
                    onChange={(e) =>
                      setEditingPreset((prev) => prev && { ...prev, name: e.target.value })
                    }
                  />
                </div>
                <div className="cy-pi-field">
                  <label className="cy-pi-label" htmlFor="cy-pi-preset-desc">
                    {t("promptInjection.presetDescLabel")}
                  </label>
                  <input
                    id="cy-pi-preset-desc"
                    type="text"
                    className="cy-input"
                    maxLength={240}
                    placeholder={t("promptInjection.presetDescPlaceholder")}
                    disabled={busy}
                    value={editingPreset.description}
                    onChange={(e) =>
                      setEditingPreset((prev) => prev && { ...prev, description: e.target.value })
                    }
                  />
                </div>
              </div>

              <div className="cy-pi-field">
                <div className="cy-pi-field-head">
                  <label className="cy-pi-label">{t("promptInjection.layerLabel")}</label>
                  <span className="cy-pi-hint">{t(layerHintKey(editingPreset.layer))}</span>
                </div>
                <div className="cy-pi-seg" role="radiogroup">
                  {PROMPT_INJECTION_LAYERS.map((layer) => {
                    const active = editingPreset.layer === layer;
                    return (
                      <button
                        key={layer}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={busy}
                        className={cn("cy-pi-seg-btn", active && "is-active")}
                        onClick={() =>
                          setEditingPreset((prev) => prev && { ...prev, layer })
                        }
                      >
                        {t(layerLabelKey(layer))}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="cy-pi-field">
                <div className="cy-pi-field-head">
                  <label className="cy-pi-label" htmlFor="cy-pi-preset-content">
                    {t("promptInjection.contentLabel")}
                  </label>
                  {presetMetrics ? (
                    <span
                      className={cn(
                        "cy-pi-metrics cy-tabular",
                        presetMetrics.bytes > MAX_PROMPT_INJECTION_BYTES && "is-error"
                      )}
                    >
                      {t("promptInjection.metrics", {
                        chars: presetMetrics.chars,
                        tokens: presetMetrics.approxTokens,
                      })}
                    </span>
                  ) : null}
                </div>
                <textarea
                  id="cy-pi-preset-content"
                  className="cy-pi-textarea"
                  rows={5}
                  placeholder={t("promptInjection.contentPlaceholder")}
                  disabled={busy}
                  value={editingPreset.content}
                  onChange={(e) =>
                    setEditingPreset((prev) => prev && { ...prev, content: e.target.value })
                  }
                />
              </div>

              <div className="cy-pi-editor-toggle-row">
                <div>
                  <div className="cy-pi-label">{t("promptInjection.enableGlobally")}</div>
                  <div className="cy-pi-hint">{t("promptInjection.enableGloballyHint")}</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={editingPreset.enabled_globally}
                  disabled={busy}
                  className="cy-switch cy-switch-sm"
                  onClick={() =>
                    setEditingPreset(
                      (prev) => prev && { ...prev, enabled_globally: !prev.enabled_globally }
                    )
                  }
                >
                  <span className="cy-switch-thumb" />
                </button>
              </div>

              {presetError ? (
                <p className="cy-pi-field-error" role="alert">
                  {presetError}
                </p>
              ) : null}

              <div className="cy-pi-footer">
                <span />
                <div className="cy-pi-footer-actions">
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost cy-btn-sm"
                    disabled={busy}
                    onClick={() => {
                      setEditingPreset(null);
                      setPresetError("");
                    }}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-primary cy-btn-sm"
                    disabled={busy || stale}
                    onClick={() => void handleSavePreset()}
                  >
                    <IconSave size={13} />
                    <span>{saving ? t("common.saving") : t("common.save")}</span>
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {saved.presets.length === 0 ? (
            <div className="cy-pi-empty">
              <IconCode size={18} />
              <span>{t("promptInjection.noPresets")}</span>
            </div>
          ) : (
            <div className="cy-pi-preset-list">
              {saved.presets.map((preset) => {
                const metrics = estimatePromptMetrics(preset.content);
                return (
                  <div
                    key={preset.id}
                    className={cn(
                      "cy-pi-preset-item",
                      preset.enabled_globally && "is-global-on"
                    )}
                  >
                    <div className="cy-pi-preset-main">
                      <div className="cy-pi-preset-head">
                        <strong className="cy-pi-preset-name">{preset.name}</strong>
                        <span className={cn("cy-pi-layer-tag", `is-${preset.layer}`)}>
                          {layerShortLabel(preset.layer)}
                        </span>
                        <span className="cy-pi-preset-size cy-tabular">
                          ~{metrics.approxTokens} tok
                        </span>
                      </div>
                      {preset.description ? (
                        <p className="cy-pi-preset-desc">{preset.description}</p>
                      ) : null}
                      {preset.content.trim() ? (
                        <pre className="cy-pi-preset-preview cy-mono">
                          {preset.content.trim().slice(0, 220)}
                          {preset.content.trim().length > 220 ? "…" : ""}
                        </pre>
                      ) : null}
                    </div>
                    <div className="cy-pi-preset-actions">
                      <label className="cy-pi-preset-global-toggle">
                        <span>{t("promptInjection.globalDefault")}</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={preset.enabled_globally}
                          aria-label={preset.name}
                          className="cy-switch cy-switch-sm"
                          disabled={busy || stale || editingPreset?.id === preset.id}
                          onClick={() => void handleTogglePresetGlobal(preset)}
                        >
                          <span className="cy-switch-thumb" />
                        </button>
                      </label>
                      <button
                        type="button"
                        className="cy-icon-btn"
                        disabled={busy || importing || !!editingPreset || stale}
                        title={t("promptInjection.editPreset")}
                        aria-label={t("promptInjection.editPreset")}
                        onClick={() => {
                          setPresetError("");
                          setEditingPreset({
                            id: preset.id,
                            name: preset.name,
                            description: preset.description,
                            layer: preset.layer,
                            content: preset.content,
                            enabled_globally: preset.enabled_globally,
                          });
                        }}
                      >
                        <IconCompose size={13} />
                      </button>
                      {deleting === preset.id ? (
                        <>
                          <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={busy}
                            onClick={() => setDeleting(null)}>{t("common.cancel")}</button>
                          <button type="button" className="cy-btn cy-btn-sm cy-model-del-btn"
                            disabled={busy || stale || editingPreset?.id === preset.id}
                            onClick={() => void handleDeletePreset(preset)}>{t("models.confirmDelete")}</button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="cy-icon-btn is-danger"
                          disabled={busy || stale || editingPreset?.id === preset.id}
                          title={t("app.delete")}
                          aria-label={t("app.delete") + " " + preset.name}
                          onClick={() => setDeleting(preset.id)}
                        >
                          <IconTrash size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
