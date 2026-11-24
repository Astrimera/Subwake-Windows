import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CustomModelDetails,
  CustomModelPublic,
  ModelConnections,
  ReasoningEffort,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { apiRequest } from "../lib/ipc";
import { cn } from "../lib/format";
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconCpu,
  IconEdit,
  IconEye,
  IconEyeOff,
  IconImage,
  IconLayers,
  IconPlus,
  IconRefresh,
  IconSparkles,
  IconTrash,
  IconX,
} from "./Icons";

export interface ModelsModalProps {
  open: boolean;
  initialAdding?: boolean;
  initialEditModelId?: string | null;
  connections: ModelConnections | null;
  onRefreshConnections: () => Promise<void>;
  onClose: () => void;
  onToast: (msg: string, tone?: "info" | "done" | "error") => void;
}

interface CustomModelDraft {
  name: string;
  model: string;
  url: string;
  protocol: "" | "responses" | "chat_completions";
  api_key: string;
  context_window: string;
  input_price: string;
  output_price: string;
  efforts: string[];
  vision: boolean;
}

const BLANK_DRAFT: CustomModelDraft = {
  name: "",
  model: "",
  url: "",
  protocol: "",
  api_key: "",
  context_window: "32768",
  input_price: "",
  output_price: "",
  efforts: [],
  vision: false,
};

const PROVIDER_PRESETS: ReadonlyArray<
  readonly [name: string, url: string, protocol: "responses" | "chat_completions"]
> = [
  ["OpenAI", "https://api.openai.com/v1", "responses"],
  ["Anthropic", "https://api.anthropic.com/v1", "chat_completions"],
  ["Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "chat_completions"],
  ["DeepSeek", "https://api.deepseek.com/v1", "chat_completions"],
  ["xAI", "https://api.x.ai/v1", "chat_completions"],
  ["Mistral", "https://api.mistral.ai/v1", "chat_completions"],
  ["Kimi", "https://api.moonshot.ai/v1", "chat_completions"],
  ["Kimi Code", "https://api.kimi.ai/coding/v1", "responses"],
  ["MiniMax", "https://api.minimax.io/v1", "chat_completions"],
  ["Z.ai", "https://api.z.ai/api/paas/v4", "chat_completions"],
  ["Alibaba Cloud / Qwen", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "chat_completions"],
  ["Groq", "https://api.groq.com/openai/v1", "chat_completions"],
  ["OpenRouter", "https://openrouter.ai/api/v1", "chat_completions"],
  ["Together AI", "https://api.together.xyz/v1", "chat_completions"],
];

const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown error");
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${Number.isInteger(val) ? val : val.toFixed(1)}M`;
  }
  if (tokens >= 1024 && tokens % 1024 === 0) {
    return `${tokens / 1024}K`;
  }
  if (tokens >= 1000) {
    const val = tokens / 1000;
    return `${Number.isInteger(val) ? val : val.toFixed(1)}K`;
  }
  return String(tokens);
}

function formatPriceTag(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (value === 0) return "0";
  if (value >= 10) return value.toFixed(2).replace(/\.?0+$/, "");
  if (value >= 0.01) return value.toFixed(3).replace(/\.?0+$/, "");
  return value.toFixed(4).replace(/\.?0+$/, "");
}

export function ModelsModal({
  open,
  initialAdding = false,
  initialEditModelId = null,
  connections,
  onRefreshConnections,
  onClose,
  onToast,
}: ModelsModalProps) {
  const { t } = useI18n();

  const [provider, setProvider] = useState("");
  const [draft, setDraft] = useState<CustomModelDraft>(BLANK_DRAFT);
  const [adding, setAdding] = useState(Boolean(initialAdding) && !initialEditModelId);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showApiKey, setShowApiKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [savedModelId, setSavedModelId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [localLoginPending, setLocalLoginPending] = useState(false);
  const [summarySaved, setSummarySaved] = useState(false);
  const [preferenceDraft, setPreferenceDraft] = useState<(string | null)[] | null>(null);
  const [preferenceSaved, setPreferenceSaved] = useState(false);

  const addFormRef = useRef<HTMLFormElement | null>(null);
  const editItemRef = useRef<HTMLDivElement | null>(null);
  const editReqSeqRef = useRef(0);
  const refreshConnectionsRef = useRef(onRefreshConnections);
  refreshConnectionsRef.current = onRefreshConnections;

  const trimmedEditId = initialEditModelId?.trim() || "";
  const isFocusedAdd = Boolean(initialAdding) && !trimmedEditId;
  const isFocusedEdit = Boolean(trimmedEditId);
  const isFocusedMode = isFocusedAdd || isFocusedEdit;

  const customModels = connections?.models || [];
  const isLoginPending = Boolean(
    !connections?.chatgpt && (connections?.loginPending || localLoginPending)
  );

  const savedPreferences = useMemo<(string | null)[]>(
    () => Array.from({ length: 5 }, (_, index) => connections?.modelPreferences?.[index] ?? null),
    [connections?.modelPreferences]
  );

  const preferenceSlots = preferenceDraft ?? savedPreferences;

  const preferenceModels = useMemo(() => {
    const available = connections?.preferenceModels || [];
    return available.filter(
      (entry) =>
        entry.source !== "api" || customModels.some((model) => model.id === entry.id)
    );
  }, [connections?.preferenceModels, customModels]);

  const preferencesChanged = useMemo(
    () => preferenceSlots.some((id, index) => id !== savedPreferences[index]),
    [preferenceSlots, savedPreferences]
  );

  const summaryModel = connections?.promptSummaryModel || "";

  const openEditorById = useCallback(
    async (modelId: string) => {
      const reqSeq = ++editReqSeqRef.current;
      setBusy(true);
      setError("");
      setSavedModelId(null);
      try {
        const details = await apiRequest<CustomModelDetails>(
          "/api/custom-models/details",
          { id: modelId }
        );
        if (reqSeq !== editReqSeqRef.current) return;
        const suffix =
          details.protocol === "chat_completions"
            ? "/chat/completions"
            : "/responses";
        const url = details.url.endsWith(suffix)
          ? details.url.slice(0, -suffix.length)
          : details.url;
        setDraft({
          ...BLANK_DRAFT,
          name: details.name || "",
          model: details.model || "",
          api_key: details.api_key || "",
          protocol: details.protocol || "responses",
          url,
          context_window: String(
            details.context_window || BLANK_DRAFT.context_window
          ),
          input_price:
            details.input_price == null ? "" : String(details.input_price),
          output_price:
            details.output_price == null ? "" : String(details.output_price),
          efforts: Array.isArray(details.efforts) ? details.efforts : [],
          vision: details.vision === true,
        });
        setShowApiKey(false);
        setAdvancedOpen(true);
        setAdding(false);
        setProvider("");
        setRemovingId(null);
        setEditingId(details.id);
      } catch (err) {
        if (reqSeq !== editReqSeqRef.current) return;
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        if (reqSeq === editReqSeqRef.current) {
          setBusy(false);
        }
      }
    },
    [onToast]
  );

  const openEditorByIdRef = useRef(openEditorById);
  openEditorByIdRef.current = openEditorById;

  // Reset modal transient UI state whenever opened (and jump directly into edit flow when initialEditModelId is provided)
  useEffect(() => {
    if (!open) {
      editReqSeqRef.current += 1;
      setBusy(false);
      setLocalLoginPending(false);
      return;
    }
    const targetEditId = initialEditModelId?.trim() || null;
    editReqSeqRef.current += 1;
    setAdding(Boolean(initialAdding) && !targetEditId);
    setEditingId(null);
    setProvider("");
    setDraft(BLANK_DRAFT);
    setShowApiKey(false);
    setAdvancedOpen(false);
    setRemovingId(null);
    setSavedModelId(null);
    setError("");
    setPreferenceDraft(null);
    setPreferenceSaved(false);
    setSummarySaved(false);
    setLocalLoginPending(Boolean(connections?.loginPending));
    void refreshConnectionsRef.current().catch(() => {});
    if (targetEditId) {
      void openEditorByIdRef.current(targetEditId);
    }
  }, [open, initialAdding, initialEditModelId]);

  // Smoothly scroll the inline edit form into view when opened in full modal mode
  useEffect(() => {
    if (!open || !editingId || isFocusedMode) return;
    const raf = window.requestAnimationFrame(() => {
      editItemRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, editingId, isFocusedMode, customModels.length]);

  // Clear local optimistic pending flag once ChatGPT becomes connected
  useEffect(() => {
    if (connections?.chatgpt) {
      setLocalLoginPending(false);
    }
  }, [connections?.chatgpt]);

  // Poll onRefreshConnections() every 1500ms while loginPending is active
  useEffect(() => {
    if (!open || !isLoginPending || isFocusedMode) return;
    let active = true;
    let timer: number | undefined;

    const poll = async () => {
      if (!active) return;
      try {
        await refreshConnectionsRef.current();
      } catch {
        // Keep polling gracefully while OAuth completes
      }
      if (active) {
        timer = window.setTimeout(() => {
          void poll();
        }, 1500);
      }
    };

    timer = window.setTimeout(() => {
      void poll();
    }, 1500);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, isLoginPending, isFocusedMode]);

  // Escape key closes modal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const updateDraft = useCallback(
    <K extends keyof CustomModelDraft>(key: K, value: CustomModelDraft[K]) => {
      setDraft((previous) => ({ ...previous, [key]: value }));
    },
    []
  );

  const selectProvider = useCallback((value: string) => {
    setProvider(value);
    const preset = PROVIDER_PRESETS.find(([name]) => name === value);
    setDraft({
      ...BLANK_DRAFT,
      url: preset ? preset[1] : "",
      protocol: preset ? preset[2] : "",
    });
    setShowApiKey(false);
    setError("");
  }, []);

  const closeForm = useCallback(() => {
    editReqSeqRef.current += 1;
    setAdding(false);
    setEditingId(null);
    setProvider("");
    setDraft(BLANK_DRAFT);
    setShowApiKey(false);
    setAdvancedOpen(false);
    setError("");
    if (isFocusedMode) {
      onClose();
    }
  }, [isFocusedMode, onClose]);

  const startAdding = useCallback(() => {
    editReqSeqRef.current += 1;
    setSavedModelId(null);
    setEditingId(null);
    setRemovingId(null);
    setProvider("");
    setDraft(BLANK_DRAFT);
    setShowApiKey(false);
    setAdvancedOpen(false);
    setError("");
    setAdding(true);
    window.requestAnimationFrame(() => {
      addFormRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, []);

  const handleChatGptAction = useCallback(
    async (action: "start" | "cancel") => {
      setBusy(true);
      setError("");
      try {
        await apiRequest("/api/model-connections/chatgpt", { action });
        setLocalLoginPending(action === "start");
        await onRefreshConnections();
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
        if (action === "start") {
          setLocalLoginPending(false);
        }
      } finally {
        setBusy(false);
      }
    },
    [onRefreshConnections, onToast]
  );

  const handleSummaryModelChange = useCallback(
    async (value: string) => {
      setBusy(true);
      setError("");
      setSummarySaved(false);
      try {
        await apiRequest("/api/prompt-summary-settings", {
          model_id: value || null,
        });
        await onRefreshConnections();
        setSummarySaved(true);
        onToast(t("models.savedBadge"), "done");
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setBusy(false);
      }
    },
    [onRefreshConnections, onToast, t]
  );

  const updatePreferenceSlot = useCallback(
    (slotIndex: number, value: string | null) => {
      setPreferenceSaved(false);
      setPreferenceDraft((previous) =>
        (previous ?? savedPreferences).map((id, index) =>
          index === slotIndex ? value : id
        )
      );
    },
    [savedPreferences]
  );

  const handleSavePreferences = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      await apiRequest("/api/model-preferences", {
        preferences: preferenceSlots,
      });
      await onRefreshConnections();
      setPreferenceDraft(null);
      setPreferenceSaved(true);
      onToast(t("models.savedBadge"), "done");
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      onToast(msg, "error");
    } finally {
      setBusy(false);
    }
  }, [preferenceSlots, onRefreshConnections, onToast, t]);

  const handleOpenEditor = useCallback(
    async (model: CustomModelPublic) => {
      await openEditorById(model.id);
    },
    [openEditorById]
  );

  const handleRemoveModel = useCallback(
    async (modelId: string) => {
      setBusy(true);
      setError("");
      try {
        await apiRequest("/api/custom-models/remove", { id: modelId });
        await apiRequest("/api/model-connections", { apply: true }).catch(() => {});
        setRemovingId(null);
        if (editingId === modelId) {
          closeForm();
        }
        await onRefreshConnections();
        onToast(t("models.savedBadge"), "done");
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setBusy(false);
      }
    },
    [editingId, closeForm, onRefreshConnections, onToast, t]
  );

  const handleSubmitForm = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setBusy(true);
      setError("");

      const hasModelId = Boolean(draft.model.trim());
      const parsePrice = (raw: string): number | null => {
        if (!hasModelId || raw.trim() === "") return null;
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : null;
      };

      const settings = {
        ...draft,
        context_window: Number(draft.context_window),
        input_price: parsePrice(draft.input_price),
        output_price: parsePrice(draft.output_price),
      };

      try {
        if (editingId) {
          const updated = await apiRequest<CustomModelPublic>(
            "/api/custom-models/update",
            { id: editingId, ...settings }
          );
          await apiRequest("/api/model-connections", { apply: true }).catch(() => {});
          await onRefreshConnections();
          setSavedModelId(updated.id);
          onToast(t("models.savedChanges"), "done");
          closeForm();
        } else {
          const result = await apiRequest<
            CustomModelPublic | CustomModelPublic[]
          >("/api/custom-models/connect", settings);
          const addedList = Array.isArray(result)
            ? result
            : result
              ? [result]
              : [];
          await apiRequest("/api/model-connections", { apply: true }).catch(() => {});
          await onRefreshConnections();
          if (addedList.length === 1 && addedList[0]?.id) {
            setSavedModelId(addedList[0].id);
          }
          onToast(t("models.savedChanges"), "done");
          closeForm();
        }
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setBusy(false);
      }
    },
    [draft, editingId, onRefreshConnections, onToast, closeForm, t]
  );

  const toggleEffort = useCallback((level: ReasoningEffort, checked: boolean) => {
    setDraft((previous) => ({
      ...previous,
      efforts: checked
        ? previous.efforts.includes(level)
          ? previous.efforts
          : [...previous.efforts, level]
        : previous.efforts.filter((item) => item !== level),
    }));
  }, []);

  if (!open) return null;

  const isEditing = Boolean(editingId);
  const showModelSpecificFields = Boolean(draft.model.trim());

  const modelForm = (
    <form
      ref={isEditing ? undefined : addFormRef}
      className={cn(
        "cy-models-form",
        isEditing && !isFocusedMode && "is-inline-edit",
        isFocusedMode && "is-focused-form"
      )}
      onSubmit={(event) => void handleSubmitForm(event)}
    >
      <div className={cn("cy-models-form-grid", isEditing && "is-single")}>
        {!isEditing && (
          <label className="cy-field">
            <span className="cy-field-label">{t("models.formProvider")}</span>
            <select
              className="cy-select"
              value={provider}
              disabled={busy}
              onChange={(event) => selectProvider(event.target.value)}
            >
              <option value="">{t("models.formProviderCustom")}</option>
              {PROVIDER_PRESETS.map(([name]) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="cy-field">
          <span className="cy-field-label">{t("models.formProtocol")}</span>
          <select
            className="cy-select"
            value={draft.protocol}
            disabled={busy}
            onChange={(event) =>
              updateDraft(
                "protocol",
                event.target.value as CustomModelDraft["protocol"]
              )
            }
          >
            <option value="">{t("models.formProtocolAuto")}</option>
            <option value="responses">Responses</option>
            <option value="chat_completions">Chat Completions</option>
          </select>
        </label>
      </div>

      <label className="cy-field">
        <span className="cy-field-label">{t("models.formUrl")}</span>
        <input
          type="url"
          className="cy-input cy-mono"
          required
          maxLength={2048}
          placeholder="https://api.example.com/v1"
          value={draft.url}
          disabled={busy}
          onChange={(event) => updateDraft("url", event.target.value)}
        />
      </label>

      <label className="cy-field">
        <span className="cy-field-label">
          {isEditing || provider
            ? t("models.formApiKey")
            : t("models.formApiKeyOptional")}
        </span>
        <div className="cy-input-secret-wrap">
          <input
            type={showApiKey ? "text" : "password"}
            className="cy-input cy-mono cy-input-secret"
            required={!isEditing && Boolean(provider)}
            autoComplete="off"
            spellCheck={false}
            maxLength={4096}
            value={draft.api_key}
            disabled={busy}
            onChange={(event) => updateDraft("api_key", event.target.value)}
          />
          <button
            type="button"
            className="cy-icon-btn cy-input-secret-toggle"
            onClick={() => setShowApiKey((visible) => !visible)}
            aria-label={
              showApiKey ? t("models.formHideKey") : t("models.formShowKey")
            }
            title={
              showApiKey ? t("models.formHideKey") : t("models.formShowKey")
            }
          >
            {showApiKey ? <IconEyeOff size={15} /> : <IconEye size={15} />}
          </button>
        </div>
      </label>

      {/* Collapsible Advanced Settings */}
      <div className="cy-models-advanced">
        <button
          type="button"
          className="cy-models-advanced-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((prev) => !prev)}
        >
          <IconChevronDown
            size={14}
            className={cn(
              "cy-models-advanced-chevron",
              advancedOpen && "is-open"
            )}
          />
          <span>{t("models.formAdvanced")}</span>
        </button>

        <div className="cy-accordion-body" data-open={advancedOpen ? "true" : "false"}>
          <div className="cy-accordion-inner">
            <div className="cy-models-advanced-fields">
              <label className="cy-field">
                <span className="cy-field-label">
                  {isEditing
                    ? t("models.formModelId")
                    : t("models.formModelIdOptional")}
                </span>
                <input
                  type="text"
                  className="cy-input cy-mono"
                  required={isEditing}
                  maxLength={240}
                  value={draft.model}
                  disabled={busy}
                  onChange={(event) => updateDraft("model", event.target.value)}
                />
              </label>

              {showModelSpecificFields && (
                <label className="cy-field">
                  <span className="cy-field-label">
                    {t("models.formDisplayName")}
                  </span>
                  <input
                    type="text"
                    className="cy-input"
                    maxLength={120}
                    value={draft.name}
                    disabled={busy}
                    onChange={(event) =>
                      updateDraft("name", event.target.value)
                    }
                  />
                </label>
              )}

              <label className="cy-field">
                <span className="cy-field-label">
                  {t("models.formContextWindow")}
                </span>
                <input
                  type="number"
                  className="cy-input cy-tabular"
                  required
                  min={1024}
                  max={10_000_000}
                  value={draft.context_window}
                  disabled={busy}
                  onChange={(event) =>
                    updateDraft("context_window", event.target.value)
                  }
                />
              </label>

              {showModelSpecificFields && (
                <div className="cy-models-form-grid">
                  <label className="cy-field">
                    <span className="cy-field-label">
                      {t("models.formInputPrice")}
                    </span>
                    <input
                      type="number"
                      className="cy-input cy-tabular"
                      min={0}
                      step="any"
                      value={draft.input_price}
                      disabled={busy}
                      onChange={(event) =>
                        updateDraft("input_price", event.target.value)
                      }
                    />
                  </label>

                  <label className="cy-field">
                    <span className="cy-field-label">
                      {t("models.formOutputPrice")}
                    </span>
                    <input
                      type="number"
                      className="cy-input cy-tabular"
                      min={0}
                      step="any"
                      value={draft.output_price}
                      disabled={busy}
                      onChange={(event) =>
                        updateDraft("output_price", event.target.value)
                      }
                    />
                  </label>
                </div>
              )}

              <fieldset className="cy-effort-fieldset">
                <legend className="cy-field-label">
                  {t("models.formEfforts")}
                </legend>
                <div className="cy-effort-chips">
                  {REASONING_EFFORTS.map((level) => {
                    const checked = draft.efforts.includes(level);
                    return (
                      <label
                        key={level}
                        className={cn(
                          "cy-effort-chip",
                          checked && "is-checked"
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy}
                          onChange={(event) =>
                            toggleEffort(level, event.target.checked)
                          }
                        />
                        <span className="cy-mono">{level}</span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>

              <label className="cy-checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.vision}
                  disabled={busy}
                  onChange={(event) =>
                    updateDraft("vision", event.target.checked)
                  }
                />
                <IconImage size={14} />
                <span>{t("models.formVision")}</span>
              </label>
            </div>
          </div>
        </div>
      </div>

      <div className="cy-models-form-actions">
        <button
          type="button"
          className="cy-btn cy-btn-ghost"
          disabled={busy}
          onClick={closeForm}
        >
          {t("app.cancel")}
        </button>
        <button type="submit" className="cy-btn cy-btn-primary" disabled={busy}>
          {busy && <IconRefresh size={13} className="cy-spin" />}
          <span>
            {isEditing
              ? busy
                ? t("app.saving")
                : t("models.formSubmitEdit")
              : busy
                ? t("models.formSubmitAdding")
                : t("models.formSubmitAdd")}
          </span>
        </button>
      </div>
    </form>
  );

  const modalTitle = isFocusedEdit
    ? t("models.editModalTitle")
    : isFocusedAdd
      ? t("models.addModalTitle")
      : t("models.title");
  const modalSubtitle = isFocusedEdit
    ? t("models.editModalSubtitle")
    : isFocusedAdd
      ? t("models.addModalSubtitle")
      : t("models.subtitle");

  return (
    <div
      className="cy-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={cn(
          "cy-modal cy-models-modal",
          isFocusedMode ? "cy-modal-md is-focused" : "cy-modal-lg"
        )}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cy-models-modal-title"
      >
        {/* Header */}
        <header className="cy-modal-header">
          <div className="cy-modal-head-brand">
            <span className="cy-modal-head-icon">
              {isFocusedEdit ? (
                <IconEdit size={15} />
              ) : isFocusedAdd ? (
                <IconPlus size={16} />
              ) : (
                <IconCpu size={16} />
              )}
            </span>
            <div>
              <h2 id="cy-models-modal-title" className="cy-modal-title">
                {modalTitle}
              </h2>
              <p className="cy-modal-subtitle">{modalSubtitle}</p>
            </div>
          </div>

          <button
            type="button"
            className="cy-icon-btn"
            onClick={onClose}
            aria-label={t("app.close")}
            title={t("app.close")}
          >
            <IconX size={16} />
          </button>
        </header>

        {/* Body */}
        <div className="cy-modal-body cy-models-sections">
          {error && (
            <div className="cy-alert" role="alert">
              <span className="cy-alert-inline">
                <IconAlert size={14} />
                <span>{error}</span>
              </span>
              <button
                type="button"
                className="cy-icon-btn"
                onClick={() => setError("")}
                aria-label={t("app.close")}
              >
                <IconX size={13} />
              </button>
            </div>
          )}

          {isFocusedMode ? (
            isFocusedEdit && !editingId ? (
              busy ? (
                <div
                  className="cy-models-loading-card"
                  role="status"
                  aria-busy="true"
                  aria-label={modalTitle}
                >
                  <div className="cy-models-loading-row">
                    <div className="cy-skeleton cy-models-skel-field" />
                    <div className="cy-skeleton cy-models-skel-field" />
                  </div>
                  <div className="cy-skeleton cy-models-skel-field" />
                  <div className="cy-skeleton cy-models-skel-field" />
                  <div className="cy-models-loading-foot">
                    <IconRefresh size={14} className="cy-spin" />
                  </div>
                </div>
              ) : (
                <div className="cy-models-loading-error">
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost"
                    onClick={onClose}
                  >
                    {t("app.cancel")}
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-primary"
                    onClick={() => void openEditorById(trimmedEditId)}
                  >
                    <IconRefresh size={13} />
                    <span>{t("app.retry")}</span>
                  </button>
                </div>
              )
            ) : (
              modelForm
            )
          ) : (
            <>
          {/* 1. ChatGPT Subscription Card */}
          <section
            className={cn(
              "cy-models-card cy-chatgpt-card",
              connections?.chatgpt && "is-connected",
              isLoginPending && "is-pending"
            )}
            aria-label={t("models.chatgptTitle")}
          >
            <div className="cy-chatgpt-info">
              <div className="cy-chatgpt-title-row">
                <span className="cy-chatgpt-icon">
                  <IconSparkles size={15} />
                </span>
                <h3 className="cy-models-section-title">
                  {t("models.chatgptTitle")}
                </h3>
                <span
                  className="cy-status-dot"
                  data-tone={
                    connections?.chatgpt
                      ? "done"
                      : isLoginPending
                        ? "active"
                        : "idle"
                  }
                />
              </div>
              <p className="cy-models-section-desc" role="status">
                {connections?.chatgpt
                  ? t("models.chatgptConnected")
                  : isLoginPending
                    ? t("models.chatgptPending")
                    : t("models.chatgptIdle")}
              </p>
            </div>

            <div className="cy-chatgpt-actions">
              {isLoginPending ? (
                <button
                  type="button"
                  className="cy-btn"
                  disabled={busy}
                  onClick={() => void handleChatGptAction("cancel")}
                >
                  <IconRefresh size={13} className="cy-spin" />
                  <span>{t("models.chatgptCancel")}</span>
                </button>
              ) : !connections?.chatgpt ? (
                <button
                  type="button"
                  className="cy-btn cy-btn-primary"
                  disabled={busy || !connections}
                  onClick={() => void handleChatGptAction("start")}
                >
                  <span>{t("models.chatgptLogin")}</span>
                </button>
              ) : (
                <span className="cy-pill" data-tone="done">
                  <IconCheck size={11} />
                  <span>{t("models.sourceChatgpt")}</span>
                </span>
              )}
            </div>
          </section>

          {/* 2. Conversation Summary Model Card */}
          <section
            className="cy-models-card"
            aria-label={t("models.summarySectionTitle")}
          >
            <div className="cy-models-section-head">
              <div>
                <h3 className="cy-models-section-title">
                  {t("models.summarySectionTitle")}
                </h3>
                <p
                  id="cy-summary-model-description"
                  className="cy-models-section-desc"
                >
                  {t("models.summarySectionDesc")}
                </p>
              </div>
              {summarySaved && (
                <span className="cy-pill" data-tone="done" role="status">
                  <IconCheck size={11} />
                  {t("models.savedBadge")}
                </span>
              )}
            </div>

            <select
              className="cy-select"
              value={summaryModel}
              disabled={busy || !connections}
              aria-label={t("models.summarySectionTitle")}
              aria-describedby="cy-summary-model-description"
              onChange={(event) =>
                void handleSummaryModelChange(event.target.value)
              }
            >
              <option value="">{t("models.summaryAuto")}</option>
              {summaryModel &&
                !preferenceModels.some((entry) => entry.id === summaryModel) && (
                  <option value={summaryModel} disabled>
                    {t("models.unavailableModel", { id: summaryModel })}
                  </option>
                )}
              {preferenceModels.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </section>

          {/* 3. Model Preference Ranking Card */}
          <section
            className="cy-models-card"
            aria-label={t("models.preferencesTitle")}
          >
            <div className="cy-models-section-head">
              <div>
                <h3 className="cy-models-section-title">
                  {t("models.preferencesTitle")}
                </h3>
                <p
                  id="cy-model-preferences-description"
                  className="cy-models-section-desc"
                >
                  {t("models.preferencesDesc")}
                </p>
              </div>
            </div>

            {!preferenceModels.length && connections && (
              <p className="cy-models-muted-hint">
                {t("models.preferencesEmpty")}
              </p>
            )}

            <div className="cy-pref-slots">
              {preferenceSlots.map((id, index) => (
                <label key={index} className="cy-pref-row">
                  <span
                    className={cn(
                      "cy-pref-rank",
                      index === 0 && "is-primary",
                      "cy-tabular"
                    )}
                  >
                    {t("models.prioritySlot", { index: index + 1 })}
                  </span>
                  <select
                    className="cy-select"
                    value={id ?? ""}
                    disabled={
                      busy || !connections || (!preferenceModels.length && !id)
                    }
                    aria-describedby="cy-model-preferences-description"
                    onChange={(event) =>
                      updatePreferenceSlot(index, event.target.value || null)
                    }
                  >
                    <option value="">{t("models.unset")}</option>
                    {id &&
                      !preferenceModels.some((entry) => entry.id === id) && (
                        <option value={id}>
                          {t("models.unavailableModel", { id })}
                        </option>
                      )}
                    {preferenceModels.map((entry) => {
                      const sourceLabel =
                        entry.source === "openai"
                          ? connections?.chatgpt
                            ? t("models.sourceChatgpt")
                            : t("models.sourceOpenai")
                          : t("models.sourceApi");
                      return (
                        <option
                          key={entry.id}
                          value={entry.id}
                          disabled={
                            entry.id !== id && preferenceSlots.includes(entry.id)
                          }
                        >
                          {`${entry.name} · ${sourceLabel}`}
                        </option>
                      );
                    })}
                  </select>
                </label>
              ))}
            </div>

            <div className="cy-models-card-footer">
              {preferenceSaved && (
                <span className="cy-pill" data-tone="done" role="status">
                  <IconCheck size={11} />
                  {t("models.savedBadge")}
                </span>
              )}
              <button
                type="button"
                className="cy-btn cy-btn-primary cy-btn-sm"
                disabled={busy || !connections || !preferencesChanged}
                onClick={() => void handleSavePreferences()}
              >
                {t("models.savePreferences")}
              </button>
            </div>
          </section>

          {/* 4. Custom API Models Section */}
          <section
            className="cy-models-card cy-custom-models-section"
            aria-label={t("models.customModelsTitle")}
          >
            <div className="cy-models-section-head">
              <div className="cy-models-title-group">
                <h3 className="cy-models-section-title">
                  {t("models.customModelsTitle")}
                </h3>
                <span className="cy-pill cy-tabular">
                  {customModels.length}
                </span>
              </div>

              {!adding && !editingId && (
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={busy}
                  onClick={startAdding}
                >
                  <IconPlus size={13} />
                  <span>{t("models.addApiButton")}</span>
                </button>
              )}
            </div>

            {customModels.length === 0 && !adding ? (
              <div className="cy-models-empty">
                <p>{t("models.customModelsEmpty")}</p>
              </div>
            ) : (
              <div className="cy-custom-model-list">
                {customModels.map((model) => {
                  const protocolLabel =
                    model.protocol === "chat_completions"
                      ? "Chat Completions"
                      : "Responses";
                  const contextLabel = formatCompactTokens(model.context_window);
                  const isRemoving = removingId === model.id;
                  const isCardEditing = editingId === model.id;

                  return (
                    <div
                      key={model.id}
                      ref={isCardEditing ? editItemRef : undefined}
                      className={cn(
                        "cy-custom-model-item",
                        isCardEditing && "is-editing"
                      )}
                    >
                      <div className="cy-custom-model-top">
                        <div className="cy-custom-model-info">
                          <div className="cy-custom-model-name-row">
                            <span className="cy-custom-model-name">
                              {model.name}
                            </span>
                            <span className="cy-pill cy-protocol-pill">
                              {protocolLabel}
                            </span>
                            {savedModelId === model.id && (
                              <span
                                className="cy-pill"
                                data-tone="done"
                                role="status"
                              >
                                <IconCheck size={11} />
                                {t("models.savedChanges")}
                              </span>
                            )}
                          </div>

                          <div className="cy-custom-model-endpoint cy-mono">
                            <span className="cy-custom-model-id">
                              {model.model}
                            </span>
                            <span className="cy-meta-sep" aria-hidden="true">
                              ·
                            </span>
                            <span
                              className="cy-custom-model-url"
                              title={model.url}
                            >
                              {model.url}
                            </span>
                          </div>

                          <div className="cy-custom-model-tags">
                            {contextLabel && (
                              <span
                                className="cy-model-tag cy-tabular"
                                title={`${t("models.formContextWindow")}: ${model.context_window.toLocaleString()}`}
                              >
                                <IconLayers size={11} />
                                <span>{contextLabel}</span>
                              </span>
                            )}

                            {model.vision && (
                              <span
                                className="cy-model-tag is-vision"
                                title={t("models.formVision")}
                              >
                                <IconImage size={11} />
                                <span>{t("models.formVision")}</span>
                              </span>
                            )}

                            {model.input_price != null && (
                              <span
                                className="cy-model-tag cy-tabular"
                                title={t("models.formInputPrice")}
                              >
                                {`↓ $${formatPriceTag(model.input_price)}/1M`}
                              </span>
                            )}

                            {model.output_price != null && (
                              <span
                                className="cy-model-tag cy-tabular"
                                title={t("models.formOutputPrice")}
                              >
                                {`↑ $${formatPriceTag(model.output_price)}/1M`}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="cy-custom-model-actions">
                          {isRemoving ? (
                            <>
                              <button
                                type="button"
                                className="cy-btn cy-btn-ghost cy-btn-sm"
                                disabled={busy}
                                onClick={() => setRemovingId(null)}
                              >
                                {t("app.cancel")}
                              </button>
                              <button
                                type="button"
                                className="cy-btn cy-btn-danger cy-btn-sm"
                                disabled={busy}
                                onClick={() =>
                                  void handleRemoveModel(model.id)
                                }
                              >
                                <IconTrash size={12} />
                                <span>{t("models.confirmDelete")}</span>
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="cy-btn cy-btn-sm"
                                disabled={busy || isCardEditing}
                                aria-label={`${t("models.editModel")} ${model.name}`}
                                onClick={() => void handleOpenEditor(model)}
                              >
                                <IconEdit size={12} />
                                <span>{t("models.editModel")}</span>
                              </button>
                              <button
                                type="button"
                                className="cy-btn cy-btn-ghost cy-btn-sm cy-model-del-btn"
                                disabled={busy || isCardEditing}
                                aria-label={`${t("app.delete")} ${model.name}`}
                                onClick={() => setRemovingId(model.id)}
                              >
                                <IconTrash size={12} />
                                <span>{t("app.delete")}</span>
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {isCardEditing && modelForm}
                    </div>
                  );
                })}
              </div>
            )}

            {adding && modelForm}
          </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
