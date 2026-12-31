import { DEFAULT_CONTEXT_TOKENS, effectivePrices, referencePrices, isAstra63, defaultAudio, PRICE_AS_OF } from "../lib/modelDefaults";
import { useSmoothPresence } from "../lib/useRoomDisclosure";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ModelConnections,
  ReasoningEffort,
  V1Capabilities,
  V1ChatgptAuthStatus,
  V1LegacyImportResponse,
  V1Model,
  V1ModelCapabilities,
  V1ModelInput,
  V1ModelService,
  V1ServiceDiscoverResponse,
  V1ServiceInput,
  V1SummarySettings,
  V1Wire,
} from "../types/protocol";
import { ModelCredentialFields, ServiceHttpConsent } from "./ModelCredentialFields";
import { requiresHttpConsent, modelOriginChanged, type ModelCredentialDraft } from "../lib/modelCredentialDraft";
import { useI18n } from "../i18n";
import { apiProviderName, modelLabel } from "../lib/modelSelection";
import { DEFAULT_REASONING_EFFORTS } from "../lib/reasoningEfforts";
import { WIRE_OPTIONS, discoveryEfforts, discoveryKey, isNativeWire, suggestServiceWire, wireLabel } from "../lib/modelWire";
import { useModelFilter } from "./ModelFilter";
import { ModelProbeStatus } from "./ModelProbeStatus";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import { hasV1Feature, v1Api } from "../lib/v1Client";
import { hasImportableEntries, legacyRowText, legacyStatusMeta } from "../lib/legacyImport";
import {
  formatBatchProbeError,
  runBatchModelProbe,
  type BatchModelProbeProgress,
  type ModelProbeIssue,
  currentProbeError,
  isSupersededProbe,
  batchApplies,
} from "../lib/modelBatchProbe";
import { cn } from "../lib/format";
import { ChatgptSubscriptionCard } from "./ChatgptSubscriptionCard";
import { CustomSelect } from "./CustomSelect";
import {
  IconActivity,
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconCpu,
  IconDownload,
  IconEdit,
  IconImage,
  IconKey,
  IconLayers,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconShield,
  IconSparkles,
  IconTrash,
  IconX,
  IconZap,
} from "./Icons";

export interface ModelsModalProps {
  open: boolean;
  initialAdding?: boolean;
  initialEditModelId?: string | null;
  connections: ModelConnections | null;
  onRefreshConnections: () => Promise<void>;
  onClose: () => void;
  onToast: (msg: string, tone?: "info" | "done" | "error") => void;
  v1Models?: V1Model[];
  v1ChatgptAuth?: V1ChatgptAuthStatus | null;
  v1Capabilities?: V1Capabilities | null;
  summarySettings?: V1SummarySettings | null;
  onV1Updated?: () => Promise<void> | void;
}

interface ModelDraft extends ModelCredentialDraft {
  name: string;
  model: string;
  url: string;
  wire: V1Wire;
  rebind_credential: boolean;
  service_id: string;
  context_tokens: string;
  context_mode?: "default" | "maximum" | "custom";
  input_price: string;
  output_price: string;
  efforts: string[];
  image_input: boolean;
  audio_input?: boolean;
  video_input?: boolean;
  persistent_mode?: "native" | "local" | "off";
}

interface ServiceDraft extends ModelCredentialDraft {
  allowHttp?: boolean;
  name: string;
  url: string;
}

const BLANK_MODEL_DRAFT: ModelDraft = {
  name: "",
  model: "",
  url: "",
  wire: "responses",
  api_key: "",
  api_key_env: "",
  clear_secret: false,
  rebind_credential: false,
  service_id: "",
  context_tokens: String(DEFAULT_CONTEXT_TOKENS),
  input_price: "",
  output_price: "",
  efforts: [...DEFAULT_REASONING_EFFORTS],
  image_input: true,
};

const BLANK_SERVICE_DRAFT: ServiceDraft = {
  name: "",
  url: "",
  api_key: "",
  api_key_env: "",
  clear_secret: false,
};

interface ProviderPreset {
  name: string;
  url: string;
  wire: V1Wire;
  envHint: string;
}

const PROVIDER_PRESETS: ReadonlyArray<ProviderPreset> = [
  { name: "OpenAI", url: "https://api.openai.com/v1", wire: "responses", envHint: "OPENAI_API_KEY" },
  { name: "Anthropic", url: "https://api.anthropic.com/v1", wire: "anthropic", envHint: "ANTHROPIC_API_KEY" },
  { name: "Google Gemini", url: "https://generativelanguage.googleapis.com/v1beta", wire: "gemini", envHint: "GEMINI_API_KEY" },
  { name: "DeepSeek", url: "https://api.deepseek.com/v1", wire: "chat_completions", envHint: "DEEPSEEK_API_KEY" },
  { name: "xAI", url: "https://api.x.ai/v1", wire: "chat_completions", envHint: "XAI_API_KEY" },
  { name: "Mistral", url: "https://api.mistral.ai/v1", wire: "chat_completions", envHint: "MISTRAL_API_KEY" },
  { name: "Kimi", url: "https://api.moonshot.ai/v1", wire: "chat_completions", envHint: "MOONSHOT_API_KEY" },
  { name: "Kimi Code", url: "https://api.kimi.ai/coding/v1", wire: "responses", envHint: "KIMI_API_KEY" },
  { name: "Qwen", url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", wire: "chat_completions", envHint: "DASHSCOPE_API_KEY" },
  { name: "OpenRouter", url: "https://openrouter.ai/api/v1", wire: "chat_completions", envHint: "OPENROUTER_API_KEY" },
  { name: "Local Ollama", url: "http://127.0.0.1:11434/v1", wire: "chat_completions", envHint: "" },
];

const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
];

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown error");
}

function isConflictError(error: unknown): boolean {
  const msg = errorMessage(error).toLowerCase();
  return msg.includes("409") || msg.includes("conflict") || msg.includes("in use") || msg.includes("linked");
}

function isNotFoundError(error: unknown): boolean {
  const msg = errorMessage(error).toLowerCase();
  return msg.includes("404") || msg.includes("not found");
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

function modelFeatureKeys(model: V1Model): string[] {
  const base = ["text", "streaming", "tools", "vision"];
  const efforts = (model.spec.efforts || []).map((lvl) => `effort:${lvl}`);
  return [...base, ...efforts];
}

function modelToDraft(model: V1Model): ModelDraft {
  return {
    name: model.spec.name || "",
    model: model.spec.model || "",
    url: model.spec.url || "",
    wire: model.spec.wire,
    api_key: "",
    api_key_env: model.service_id ? "" : model.spec.api_key_env || "",
    clear_secret: false,
    rebind_credential: false,
    service_id: model.service_id || "",
    context_tokens: String(model.spec.context_tokens || DEFAULT_CONTEXT_TOKENS),
    context_mode: model.spec.context_policy?.selection.mode,
    input_price: model.spec.input_price == null ? "" : String(model.spec.input_price),
    output_price: model.spec.output_price == null ? "" : String(model.spec.output_price),
    efforts: Array.isArray(model.spec.efforts) ? [...model.spec.efforts] : [],
    image_input: model.spec.image_input !== false,
    audio_input: model.spec.audio_input,
    video_input: model.spec.video_input,
    persistent_mode: model.spec.persistent_mode,
  };
}

export function ModelsModal({
  open,
  initialAdding = false,
  initialEditModelId = null,
  connections,
  onRefreshConnections,
  onClose,
  onToast,
  v1Models,
  v1ChatgptAuth = null,
  v1Capabilities = null,
  summarySettings = null,
  onV1Updated,
}: ModelsModalProps) {
  const { t } = useI18n();

  // Core v1 catalog state
  const [models, setModels] = useState<V1Model[]>(v1Models || []);
  const [services, setServices] = useState<V1ModelService[]>([]);
  const [servicesSupported, setServicesSupported] = useState(
    !v1Capabilities || hasV1Feature(v1Capabilities, "model_services")
  );
  const [capsSupported, setCapsSupported] = useState(
    !v1Capabilities || hasV1Feature(v1Capabilities, "model_capabilities")
  );
  const [summary, setSummary] = useState<V1SummarySettings>(
    summarySettings || { model_id: null, automatic: true }
  );
  const [loadingCatalog, setLoadingCatalog] = useState(false);

  // Model Add/Edit form state
  const [provider, setProvider] = useState("");
  const [draft, setDraft] = useState<ModelDraft>(BLANK_MODEL_DRAFT);
  const [editingPrice, setEditingPrice] = useState<"input" | "output" | null>(null);
  const [adding, setAdding] = useState(Boolean(initialAdding) && !initialEditModelId);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingOriginalUrl, setEditingOriginalUrl] = useState("");
  const [editingOriginalEnv, setEditingOriginalEnv] = useState("");
  const [editingHasEncryptedKey, setEditingHasEncryptedKey] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [savedModelId, setSavedModelId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [probingModelIds, setProbingModelIds] = useState<Set<string>>(
    () => new Set()
  );
  const [pausingModelIds, setPausingModelIds] = useState<Set<string>>(
    () => new Set()
  );
  const [batchProbeRunning, setBatchProbeRunning] = useState(false);
  const [batchProbeProgress, setBatchProbeProgress] =
    useState<BatchModelProbeProgress | null>(null);
  const [probeErrorsByModel, setProbeErrorsByModel] = useState<
    Record<string, ModelProbeIssue>
  >({});
  const batchProbeAbortRef = useRef<AbortController | null>(null);

  // Shared Model Services state
  const [addingService, setAddingService] = useState(false);
  const [editingServiceId, setEditingServiceId] = useState<string | null>(null);
  const [editingServiceHasKey, setEditingServiceHasKey] = useState(false);
  const [serviceDraft, setServiceDraft] = useState<ServiceDraft>(BLANK_SERVICE_DRAFT);
  const [showServiceKey, setShowServiceKey] = useState(false);
  const [removingServiceId, setRemovingServiceId] = useState<string | null>(null);
  const [discoveringServiceId, setDiscoveringServiceId] = useState<string | null>(null);
  const [discoveredByService, setDiscoveredByService] = useState<
    Record<string, V1ServiceDiscoverResponse>
  >({});
  const [expandedDiscoverId, setExpandedDiscoverId] = useState<string | null>(null);
  const [discoverFilter, setDiscoverFilter] = useState("");
  const [discoverWires, setDiscoverWires] = useState<Record<string, V1Wire>>({});
  const [registeringUpstreamKey, setRegisteringUpstreamKey] = useState<string | null>(null);

  // Per-Model Capability Probing & Manual Overrides state
  const [openCapsModelId, setOpenCapsModelId] = useState<string | null>(null);
  const [capsByModelId, setCapsByModelId] = useState<
    Record<string, V1ModelCapabilities>
  >({});
  const [loadingCapsId, setLoadingCapsId] = useState<string | null>(null);
  const [probingCapsId, setProbingCapsId] = useState<string | null>(null);
  const [savingOverrideKey, setSavingOverrideKey] = useState<string | null>(null);

  // Shared transient UI state
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [summarySaved, setSummarySaved] = useState(false);

  const [legacyBusy, setLegacyBusy] = useState(false);
  const [legacyPreview, setLegacyPreview] = useState<{
    file: string;
    committed: boolean;
    response: V1LegacyImportResponse;
  } | null>(null);

  const addFormRef = useRef<HTMLFormElement | null>(null);
  const editItemRef = useRef<HTMLDivElement | null>(null);
  const loadSeqRef = useRef(0);
  const sessionRef = useRef<{ target: string | null; pending: boolean } | null>(null);
  const refreshConnectionsRef = useRef(onRefreshConnections);
  refreshConnectionsRef.current = onRefreshConnections;
  const onV1UpdatedRef = useRef(onV1Updated);
  onV1UpdatedRef.current = onV1Updated;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const tRef = useRef(t);
  tRef.current = t;

  const trimmedEditId = initialEditModelId?.trim() || "";
  const isFocusedAdd = Boolean(initialAdding) && !trimmedEditId;
  const isFocusedEdit = Boolean(trimmedEditId);
  const isFocusedMode = isFocusedAdd || isFocusedEdit;

  // Keep synced with external prop updates
  useEffect(() => {
    if (v1Models) setModels(v1Models);
  }, [v1Models]);

  useEffect(() => {
    if (summarySettings) setSummary(summarySettings);
  }, [summarySettings]);

  useEffect(() => {
    if (v1Capabilities) {
      setServicesSupported(hasV1Feature(v1Capabilities, "model_services"));
      setCapsSupported(hasV1Feature(v1Capabilities, "model_capabilities"));
    }
  }, [v1Capabilities]);

  const servicesById = useMemo(
    () => new Map(services.map((s) => [s.id, s])),
    [services]
  );

  const modelFilter = useModelFilter(models, servicesById);
  const needsHttpConsent = requiresHttpConsent(serviceDraft.url);
  const serviceNameSize = new TextEncoder().encode(serviceDraft.name.trim()).byteLength;

  const linkedCountByService = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of models) {
      if (m.service_id) {
        counts.set(m.service_id, (counts.get(m.service_id) || 0) + 1);
      }
    }
    return counts;
  }, [models]);

  const notifyParentRefresh = useCallback(async () => {
    try {
      await onV1UpdatedRef.current?.();
    } catch {
      // ignore
    }
    try {
      await refreshConnectionsRef.current();
    } catch {
      // ignore
    }
  }, []);

  const beginEditModel = useCallback((model: V1Model) => {
    setDraft(modelToDraft(model));
    setEditingId(model.id);
    setEditingOriginalUrl(model.spec.url || "");
    setEditingOriginalEnv(model.spec.api_key_env || "");
    setEditingHasEncryptedKey(!model.service_id && Boolean(model.encrypted_key));
    setShowApiKey(false);
    setAdvancedOpen(true);
    setAdding(false);
    setProvider("");
    setRemovingId(null);
    setError("");
  }, []);

  const fetchCatalog = useCallback(async () => {
    const session = sessionRef.current;
    if (!session) return;
    const seq = ++loadSeqRef.current;
    setLoadingCatalog(true);
    try {
      const shouldFetchServices =
        !v1Capabilities || hasV1Feature(v1Capabilities, "model_services");
      const [modelsRes, servicesRes, summaryRes] = await Promise.allSettled([
        v1Api.listModels(),
        shouldFetchServices ? v1Api.listModelServices() : Promise.resolve(null),
        v1Api.getSummarySettings(),
      ]);

      if (seq !== loadSeqRef.current || session !== sessionRef.current) return;

      let loadedModels: V1Model[] = [];
      if (modelsRes.status === "fulfilled" && Array.isArray(modelsRes.value?.models)) {
        loadedModels = modelsRes.value.models;
        setModels(loadedModels);
      }

      if (servicesRes.status === "fulfilled" && servicesRes.value) {
        setServices(Array.isArray(servicesRes.value.services) ? servicesRes.value.services : []);
        setServicesSupported(true);
      } else if (servicesRes.status === "rejected" && isNotFoundError(servicesRes.reason)) {
        setServicesSupported(false);
      }

      if (summaryRes.status === "fulfilled" && summaryRes.value) {
        setSummary(summaryRes.value);
      }

      // A newer event can supersede the initial request. Only the winning
      // response may start the requested edit, and only once per opening.
      if (session.pending && session.target) {
        const found = loadedModels.find((m) => m.id === session.target);
        if (found) {
          session.pending = false;
          beginEditModel(found);
        } else {
          setError(tRef.current("models.unavailableModel", { id: session.target }));
        }
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoadingCatalog(false);
      }
    }
  }, [v1Capabilities, beginEditModel]);

  const fetchCatalogRef = useRef(fetchCatalog);
  fetchCatalogRef.current = fetchCatalog;

  // Reset transient UI state & load catalog ONLY when modal opens or explicit target props change
  // (never on background v1Models / SSE updates while the user is editing).
  React.useLayoutEffect(() => {
    setBusy(false);
    if (!open) {
      modelFilter.reset();
      return;
    }

    const targetEditId = initialEditModelId?.trim() || null;
    sessionRef.current = { target: targetEditId, pending: Boolean(targetEditId) };
    setAdding(Boolean(initialAdding) && !targetEditId);
    setEditingId(null);
    setEditingOriginalUrl("");
    setEditingOriginalEnv("");
    setEditingHasEncryptedKey(false);
    setProvider("");
    setDraft(BLANK_MODEL_DRAFT);
    setShowApiKey(false);
    setAdvancedOpen(false);
    setRemovingId(null);
    setSavedModelId(null);
    setAddingService(false);
    setEditingServiceId(null);
    setServiceDraft(BLANK_SERVICE_DRAFT);
    setShowServiceKey(false);
    setRemovingServiceId(null);
    setExpandedDiscoverId(null);
    setDiscoverFilter("");
    setOpenCapsModelId(null);
    setSummarySaved(false);
    setError("");

    void fetchCatalogRef.current();
    return () => {
      sessionRef.current = null;
      loadSeqRef.current += 1;
    };
  }, [open, initialAdding, initialEditModelId]);

  // Live SSE updates while modal is open
  useEffect(() => {
    if (!open || !hasDesktopBridge()) return;
    const unsub = desktopBridge.onV1Event((evt) => {
      if (
        evt.kind === "model.saved" ||
        evt.kind === "model.probed" ||
        evt.kind === "model.removed" ||
        evt.kind === "model.service_changed" ||
        evt.kind === "summary.settings"
      ) {
        void fetchCatalog();
      } else if (evt.kind === "model.capabilities_changed") {
        const modelId = typeof evt.data?.id === "string" ? evt.data.id : null;
        if (modelId && openCapsModelId === modelId) {
          void v1Api
            .getModelCapabilities(modelId)
            .then((caps) => {
              setCapsByModelId((prev) => ({ ...prev, [modelId]: caps }));
            })
            .catch(() => {});
        }
      }
    });
    return () => unsub();
  }, [open, fetchCatalog, openCapsModelId]);

  // Smoothly scroll inline edit form into view in full mode
  useEffect(() => {
    if (!open || !editingId || isFocusedMode) return;
    const raf = window.requestAnimationFrame(() => {
      editItemRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, editingId, isFocusedMode, models.length]);

  // Escape key closes modal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const handleChatgptCardUpdated = useCallback(async () => {
    await fetchCatalogRef.current();
    if (onV1UpdatedRef.current) {
      await onV1UpdatedRef.current();
    } else {
      await refreshConnectionsRef.current();
    }
  }, []);

  const updateDraft = useCallback(
    <K extends keyof ModelDraft>(key: K, value: ModelDraft[K]) => {
      setDraft((prev) => ({ ...prev, [key]: value }));
    },
    []
  );

  const selectProvider = useCallback((value: string) => {
    setProvider(value);
    const preset = PROVIDER_PRESETS.find((item) => item.name === value);
    setDraft((prev) => ({
      ...BLANK_MODEL_DRAFT,
      url: preset ? preset.url : "",
      wire: preset ? preset.wire : "responses",
      api_key_env: preset?.envHint || "",
      context_tokens: prev.context_tokens || String(DEFAULT_CONTEXT_TOKENS),
    }));
    setShowApiKey(false);
    setError("");
  }, []);

  const handleSelectLinkedService = useCallback(
    (serviceId: string) => {
      const svc = servicesById.get(serviceId);
      setDraft((prev) => ({
        ...prev,
        service_id: serviceId,
        wire: svc ? suggestServiceWire(svc, models) : prev.wire,
        rebind_credential: false,
        url: svc ? svc.url : prev.url,
        api_key: svc ? "" : prev.api_key,
        api_key_env: svc ? "" : prev.api_key_env,
        clear_secret: false,
      }));
    },
    [servicesById, models]
  );

  const closeForm = useCallback(() => {
    setAdding(false);
    setEditingId(null);
    setEditingOriginalUrl("");
    setEditingOriginalEnv("");
    setEditingHasEncryptedKey(false);
    setProvider("");
    setDraft(BLANK_MODEL_DRAFT);
    setShowApiKey(false);
    setAdvancedOpen(false);
    setError("");
    if (isFocusedMode) {
      onClose();
    }
  }, [isFocusedMode, onClose]);

  const startAddingModel = useCallback(() => {
    setSavedModelId(null);
    setEditingId(null);
    setRemovingId(null);
    setProvider("");
    setDraft(BLANK_MODEL_DRAFT);
    setShowApiKey(false);
    setAdvancedOpen(false);
    setError("");
    setAdding(true);
    window.requestAnimationFrame(() => {
      addFormRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, []);

  const toggleEffort = useCallback((level: ReasoningEffort, checked: boolean) => {
    setDraft((prev) => ({
      ...prev,
      persistent_mode: level === "persistent" && isAstra63(prev.model)
        ? checked ? undefined : "off" : prev.persistent_mode,
      efforts: checked
        ? prev.efforts.includes(level)
          ? prev.efforts
          : [...prev.efforts, level]
        : prev.efforts.filter((item) => item !== level),
    }));
  }, []);

  /* ------------------------------------------------------------------------ */
  /* Model CRUD & Probe                                                       */
  /* ------------------------------------------------------------------------ */

  useEffect(() => {
    if (!open) {
      batchProbeAbortRef.current?.abort();
      batchProbeAbortRef.current = null;
      setBatchProbeRunning(false);
      setBatchProbeProgress(null);
      setProbingModelIds(new Set());
    }
    return () => {
      batchProbeAbortRef.current?.abort();
      batchProbeAbortRef.current = null;
    };
  }, [open]);

  const handleProbeModel = useCallback(
    async (modelId: string) => {
      setBatchProbeProgress(null);
      setProbingModelIds((prev) => {
        const next = new Set(prev);
        next.add(modelId);
        return next;
      });
      setProbeErrorsByModel((prev) => {
        if (!(modelId in prev)) return prev;
        const next = { ...prev };
        delete next[modelId];
        return next;
      });
      setError("");
      try {
        await v1Api.probeModel(modelId);
        onToast(t("v1.probeModelOk"), "done");
      } catch (err) {
        if (isSupersededProbe(err)) return;
        const msg = errorMessage(err);
        const issue = { message: msg, receivedAt: Date.now() };
        setProbeErrorsByModel((prev) => ({ ...prev, [modelId]: issue }));
        setError(msg);
        onToast(msg, "error");
      } finally {
        setProbingModelIds((prev) => {
          const next = new Set(prev);
          next.delete(modelId);
          return next;
        });
        void fetchCatalog();
      }
    },
    [fetchCatalog, onToast, t]
  );

  const handleCancelProbeAllModels = useCallback(() => {
    batchProbeAbortRef.current?.abort();
  }, []);

  const handleProbeAllModels = useCallback(async () => {
    const ids = modelFilter.visible.filter((m) => !m.spec.paused).map((m) => m.id);
    if (ids.length === 0 || batchProbeRunning) return;

    batchProbeAbortRef.current?.abort();
    const controller = new AbortController();
    batchProbeAbortRef.current = controller;

    setBatchProbeRunning(true);
    setError("");
    setBatchProbeProgress({
      total: ids.length,
      completed: 0,
      passed: 0,
      failed: 0,
      activeIds: [],
      cancelled: false,
    });
    setProbeErrorsByModel((prev) => {
      const next = { ...prev };
      for (const id of ids) delete next[id];
      return next;
    });

    try {
      const result = await runBatchModelProbe({
        modelIds: ids,
        concurrency: 3,
        signal: controller.signal,
        probe: (id) => v1Api.probeModel(id),
        onProgress: (progress, latest) => {
          if (batchProbeAbortRef.current !== controller) return;
          setBatchProbeProgress(progress);
          setProbingModelIds(new Set(progress.activeIds));
          if (latest) {
            const receivedAt = Date.now();
            setProbeErrorsByModel((prev) => {
              const next = { ...prev };
              if (latest.ok) {
                delete next[latest.modelId];
              } else {
                next[latest.modelId] = {
                  message: latest.error || formatBatchProbeError(null),
                  receivedAt,
                };
              }
              return next;
            });
          }
        },
      });
      if (batchProbeAbortRef.current !== controller) return;
      if (result.superseded) {
        setBatchProbeProgress(null);
        return;
      }
      setBatchProbeProgress(result);
      if (result.cancelled) {
        onToast(
          t("v1.probeAllCancelled", {
            completed: result.completed,
            total: result.total,
            passed: result.passed,
            failed: result.failed,
          }),
          "info"
        );
      } else if (result.failed === 0) {
        onToast(t("v1.probeAllOk", { total: result.total }), "done");
      } else {
        onToast(
          t("v1.probeAllPartial", {
            passed: result.passed,
            failed: result.failed,
          }),
          "error"
        );
      }
    } finally {
      if (batchProbeAbortRef.current === controller) {
        batchProbeAbortRef.current = null;
        setBatchProbeRunning(false);
        setProbingModelIds(new Set());
        void fetchCatalog();
        void notifyParentRefresh();
      }
    }
  }, [modelFilter.visible, batchProbeRunning, fetchCatalog, notifyParentRefresh, onToast, t]);

  const handleSubmitModelForm = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const session = sessionRef.current;
      if (!session || session.pending || (session.target && session.target !== editingId)
          || (!editingId && !adding) || busy) return;
      if (editingId && !models.some((m) => m.id === editingId)) {
        setError(t("models.unavailableModel", { id: editingId }));
        return;
      }
      const linkedSvc = draft.service_id ? servicesById.get(draft.service_id) : undefined;
      const modelCode = draft.model.trim();
      const effectiveUrl = linkedSvc ? linkedSvc.url : draft.url.trim();
      if (!modelCode || !effectiveUrl) return;

      const parsePrice = (raw: string): number | null => {
        if (raw.trim() === "") return null;
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
      };

      const parsedCtx = Number(draft.context_tokens);
      const native = isNativeWire(draft.wire);
      const original = models.find((m) => m.id === editingId)?.spec;
      const sameModel = original && original.model === modelCode && original.wire === draft.wire &&
        original.url === effectiveUrl;
      const input: V1ModelInput = {
        ...(editingId && draft.context_mode ? {
          context_selection: draft.context_mode === "custom"
            ? { mode: "custom" as const, tokens: parsedCtx }
            : { mode: draft.context_mode },
        } : {}),
        spec: {
          // A rename or context edit must keep advanced provider fields not shown in this form.
          ...(sameModel ? original : {}),
          name: draft.name.trim() || modelCode,
          model: modelCode,
          url: effectiveUrl,
          wire: draft.wire,
          context_tokens: Number.isFinite(parsedCtx) && parsedCtx >= 1024 ? Math.round(parsedCtx) : DEFAULT_CONTEXT_TOKENS,
          efforts: native ? [] : isAstra63(modelCode) && draft.persistent_mode !== "off"
            ? [...new Set([...draft.efforts, "persistent"])] : draft.efforts,
          persistent_mode: !native && isAstra63(modelCode) ? draft.persistent_mode : undefined,
          audio_input: native ? false : draft.audio_input,
          video_input: native ? false : draft.video_input,
          image_input: draft.image_input,
          input_price: parsePrice(draft.input_price),
          output_price: parsePrice(draft.output_price),
          api_key_env: linkedSvc ? null : draft.api_key_env.trim() || null,
          stream: sameModel ? original.stream : true,
          paused: original?.paused || undefined,
        },
        api_key: linkedSvc ? null : draft.api_key.trim() || null,
        clear_secret: linkedSvc ? false : draft.clear_secret,
        rebind_credential: draft.rebind_credential,
        service_id: draft.service_id || null,
      };

      setBusy(true);
      setError("");
      try {
        const saved = editingId
          ? await v1Api.updateModel(editingId, input)
          : await v1Api.createModel(input);
        if (session === sessionRef.current) await fetchCatalog();
        await notifyParentRefresh();
        if (session !== sessionRef.current) return;
        setSavedModelId(saved.id);
        onToast(t("models.savedChanges"), "done");
        closeForm();
      } catch (err) {
        if (session !== sessionRef.current) return;
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        if (session === sessionRef.current) setBusy(false);
      }
    },
    [draft, editingId, adding, busy, models, servicesById, fetchCatalog, notifyParentRefresh, onToast, closeForm, t]
  );

  const handleTogglePauseModel = useCallback(
    async (model: V1Model) => {
      const nextPaused = !model.spec.paused;
      setPausingModelIds((prev) => {
        const next = new Set(prev);
        next.add(model.id);
        return next;
      });
      setError("");
      try {
        const updated = await v1Api.setModelPaused(model.id, nextPaused);
        setModels((prev) =>
          prev.map((item) => (item.id === model.id ? { ...item, spec: updated.spec } : item))
        );
        await fetchCatalog();
        await notifyParentRefresh();
        onToast(
          t(nextPaused ? "v1.modelPausedToast" : "v1.modelResumedToast", {
            name: model.spec.name,
          }),
          "done"
        );
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setPausingModelIds((prev) => {
          const next = new Set(prev);
          next.delete(model.id);
          return next;
        });
      }
    },
    [fetchCatalog, notifyParentRefresh, onToast, t]
  );

  const handleDeleteModel = useCallback(
    async (modelId: string) => {
      setBusy(true);
      setError("");
      try {
        await v1Api.deleteModel(modelId);
        setRemovingId(null);
        if (editingId === modelId) closeForm();
        if (openCapsModelId === modelId) setOpenCapsModelId(null);
        await fetchCatalog();
        await notifyParentRefresh();
        onToast(t("models.savedBadge"), "done");
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setBusy(false);
      }
    },
    [editingId, openCapsModelId, closeForm, fetchCatalog, notifyParentRefresh, onToast, t]
  );

  /* ------------------------------------------------------------------------ */
  /* Shared Model Services CRUD, Discovery & 1-Click Registration             */
  /* ------------------------------------------------------------------------ */

  const startAddService = useCallback(() => {
    setEditingServiceId(null);
    setEditingServiceHasKey(false);
    setServiceDraft(BLANK_SERVICE_DRAFT);
    setShowServiceKey(false);
    setAddingService(true);
    setError("");
  }, []);

  const startEditService = useCallback((svc: V1ModelService) => {
    setAddingService(false);
    setEditingServiceId(svc.id);
    setEditingServiceHasKey(Boolean(svc.encrypted_key));
    setServiceDraft({
      name: svc.name || "",
      url: svc.url || "",
      api_key: "",
      api_key_env: svc.api_key_env || "",
      clear_secret: false,
    });
    setShowServiceKey(false);
    setRemovingServiceId(null);
    setError("");
  }, []);

  const closeServiceForm = useCallback(() => {
    setAddingService(false);
    setEditingServiceId(null);
    setEditingServiceHasKey(false);
    setServiceDraft(BLANK_SERVICE_DRAFT);
    setShowServiceKey(false);
  }, []);

  const handleSubmitServiceForm = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const name = serviceDraft.name.trim();
      const url = serviceDraft.url.trim();
      if (!name || !url || new TextEncoder().encode(name).byteLength > 128) return;

      if (needsHttpConsent && !serviceDraft.allowHttp) return;
      const payload: V1ServiceInput = {
        ...(needsHttpConsent ? { allow_insecure_http: true } : {}),
        name,
        url,
        api_key_env: serviceDraft.api_key_env.trim() || null,
        api_key: serviceDraft.api_key.trim() || null,
        clear_secret: serviceDraft.clear_secret,
      };

      setBusy(true);
      setError("");
      try {
        if (editingServiceId) {
          await v1Api.updateModelService(editingServiceId, payload);
        } else {
          await v1Api.createModelService(payload);
        }
        await fetchCatalog();
        await notifyParentRefresh();
        onToast(t("models.savedChanges"), "done");
        closeServiceForm();
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setBusy(false);
      }
    },
    [needsHttpConsent, serviceDraft, editingServiceId, fetchCatalog, notifyParentRefresh, onToast, closeServiceForm, t]
  );

  const handleDeleteService = useCallback(
    async (serviceId: string) => {
      setBusy(true);
      setError("");
      try {
        await v1Api.deleteModelService(serviceId);
        setRemovingServiceId(null);
        if (editingServiceId === serviceId) closeServiceForm();
        if (expandedDiscoverId === serviceId) setExpandedDiscoverId(null);
        await fetchCatalog();
        await notifyParentRefresh();
        onToast(t("models.savedBadge"), "done");
      } catch (err) {
        const msg = isConflictError(err) ? t("v1.servicesDeleteBlocked") : errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setBusy(false);
      }
    },
    [editingServiceId, expandedDiscoverId, closeServiceForm, fetchCatalog, notifyParentRefresh, onToast, t]
  );

  const handleDiscoverService = useCallback(
    async (service: V1ModelService, wire: V1Wire) => {
      setDiscoveringServiceId(service.id);
      setExpandedDiscoverId(null);
      setError("");
      try {
        const res = await v1Api.discoverServiceModels(service.id, isNativeWire(wire) ? wire : undefined);
        setDiscoveredByService((prev) => ({ ...prev, [discoveryKey(service, wire)]: res }));
        setExpandedDiscoverId(service.id);
        setDiscoverFilter("");
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setDiscoveringServiceId(null);
      }
    },
    [onToast]
  );

  const handleRegisterDiscoveredModel = useCallback(
    async (service: V1ModelService, discoverWire: V1Wire, upstreamId: string, efforts: string[] | null = null) => {
      const key = `${service.id}::${upstreamId}`;
      setRegisteringUpstreamKey(key);
      setError("");
      try {
        const registered = await v1Api.registerServiceModel(service.id, {
          spec: {
            name: upstreamId,
            model: upstreamId,
            url: service.url,
            wire: discoverWire,
            context_tokens: DEFAULT_CONTEXT_TOKENS,
            efforts: discoveryEfforts(discoverWire, efforts),
            image_input: true,
            stream: true,
          },
        });
        setSavedModelId(registered.id);
        await fetchCatalog();
        await notifyParentRefresh();
        onToast(t("models.savedChanges"), "done");
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setRegisteringUpstreamKey(null);
      }
    },
    [fetchCatalog, notifyParentRefresh, onToast, t]
  );

  /* ------------------------------------------------------------------------ */
  /* Conversation Summary Settings                                            */
  /* ------------------------------------------------------------------------ */

  const handleUpdateSummarySettings = useCallback(
    async (next: V1SummarySettings) => {
      setBusy(true);
      setError("");
      setSummarySaved(false);
      const prev = summary;
      setSummary(next);
      try {
        const saved = await v1Api.setSummarySettings(next);
        setSummary(saved);
        setSummarySaved(true);
        await notifyParentRefresh();
        onToast(t("models.savedBadge"), "done");
      } catch (err) {
        setSummary(prev);
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setBusy(false);
      }
    },
    [summary, notifyParentRefresh, onToast, t]
  );

  /* ------------------------------------------------------------------------ */
  /* Per-Model Capabilities & Manual Overrides                                */
  /* ------------------------------------------------------------------------ */

  const handleToggleCapsDrawer = useCallback(
    async (modelId: string) => {
      if (openCapsModelId === modelId) {
        setOpenCapsModelId(null);
        return;
      }
      setOpenCapsModelId(modelId);
      setLoadingCapsId(modelId);
      try {
        const caps = await v1Api.getModelCapabilities(modelId);
        setCapsByModelId((prev) => ({ ...prev, [modelId]: caps }));
      } catch (err) {
        if (isNotFoundError(err)) {
          setCapsSupported(false);
          setOpenCapsModelId(null);
        } else {
          const msg = errorMessage(err);
          setError(msg);
          onToast(msg, "error");
        }
      } finally {
        setLoadingCapsId((cur) => (cur === modelId ? null : cur));
      }
    },
    [openCapsModelId, onToast]
  );

  const handleProbeCapabilities = useCallback(
    async (modelId: string, feature?: string) => {
      setProbingCapsId(modelId);
      setError("");
      try {
        const updated = await v1Api.probeModelCapabilities(modelId, feature ? [feature] : undefined);
        setCapsByModelId((prev) => ({ ...prev, [modelId]: updated }));
        onToast(t("v1.probeModelOk"), "done");
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setProbingCapsId((cur) => (cur === modelId ? null : cur));
      }
    },
    [onToast, t]
  );

  const handleSetCapabilityOverride = useCallback(
    async (modelId: string, feature: string, value: boolean | null) => {
      const current = capsByModelId[modelId] || { checks: {}, overrides: {} };
      const nextOverrides: Record<string, boolean> = { ...current.overrides };
      if (value === null) {
        delete nextOverrides[feature];
      } else {
        nextOverrides[feature] = value;
      }
      const key = `${modelId}::${feature}`;
      setSavingOverrideKey(key);
      setError("");
      try {
        const updated = await v1Api.setModelCapabilityOverrides(modelId, nextOverrides);
        setCapsByModelId((prev) => ({ ...prev, [modelId]: updated }));
        await notifyParentRefresh();
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setSavingOverrideKey((cur) => (cur === key ? null : cur));
      }
    },
    [capsByModelId, notifyParentRefresh, onToast]
  );

  const featureLabel = useCallback(
    (feature: string): string => {
      if (feature === "text") return t("v1.capText");
      if (feature === "streaming") return t("v1.capStreaming");
      if (feature === "tools") return t("v1.capTools");
      if (feature === "vision") return t("v1.capVision");
      if (feature.startsWith("effort:")) {
        return t("v1.capEffort", { level: feature.slice("effort:".length) });
      }
      return feature;
    },
    [t]
  );

  const runLegacyModelsPreview = useCallback(
    async (file: string) => {
      setLegacyBusy(true);
      setError("");
      try {
        const response = await v1Api.importLegacy({
          file,
          kind: "models",
          preview: true,
        });
        setLegacyPreview({
          file,
          committed: false,
          response,
        });
      } catch (err) {
        const msg = errorMessage(err);
        setError(msg);
        onToast(msg, "error");
      } finally {
        setLegacyBusy(false);
      }
    },
    [onToast]
  );

  const handlePickLegacyModels = useCallback(async () => {
    if (legacyBusy || busy || !hasDesktopBridge()) return;
    try {
      const picked = await desktopBridge.pickSingleFile({
        title: t("v1.legacyPickModels"),
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (picked.canceled || !picked.path) return;
      await runLegacyModelsPreview(picked.path);
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      onToast(msg, "error");
    }
  }, [busy, legacyBusy, onToast, runLegacyModelsPreview, t]);

  const handleCommitLegacyModels = useCallback(async () => {
    if (!legacyPreview || legacyBusy || legacyPreview.committed ||
        !hasImportableEntries(legacyPreview.response.entries)) return;
    setLegacyBusy(true);
    setError("");
    try {
      const response = await v1Api.importLegacy({
        file: legacyPreview.file,
        kind: "models",
        preview: false,
        expected_digest: legacyPreview.response.preview_digest,
      });
      setLegacyPreview((prev) =>
        prev ? { ...prev, committed: !response.preview, response } : null
      );
      if (response.preview) {
        setError(t("v1.configImportChanged"));
        onToast(t("v1.configImportChanged"), "info");
        return;
      }
      await fetchCatalog();
      await onV1UpdatedRef.current?.();
      await refreshConnectionsRef.current();
      onToast(t("v1.legacyStatusImported"), "done");
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      onToast(msg, "error");
    } finally {
      setLegacyBusy(false);
    }
  }, [fetchCatalog, legacyBusy, legacyPreview, onToast, t]);

  const { shown, closingProps } = useSmoothPresence(open || null);
  if (!shown) return null;

  const isEditing = Boolean(editingId);
  const editingSpec = models.find((m) => m.id === editingId)?.spec;
  const editingSubscription = editingSpec?.auth === "chatgpt";
  const policy = editingSubscription ? editingSpec?.context_policy : undefined;
  const priceHint = referencePrices(draft.model);
  const nativeWire = isNativeWire(draft.wire);
  const astra = !nativeWire && isAstra63(draft.model);
  const selectedWindow = draft.context_mode === "custom" ? Number(draft.context_tokens)
    : draft.context_mode === "maximum" ? policy?.max_tokens : policy?.default_tokens;
  const linkedService = draft.service_id ? servicesById.get(draft.service_id) : undefined;
  const changedOrigin = isEditing && !editingSubscription && !linkedService &&
    modelOriginChanged(editingOriginalUrl, draft.url);
  const preset = !isEditing && !linkedService ? PROVIDER_PRESETS.find(item => item.name === provider) : undefined;
  const endpointChangedWithEnv = Boolean(draft.api_key_env.trim()) && (
    (changedOrigin && draft.api_key_env.trim() === editingOriginalEnv) ||
    (preset && draft.api_key_env.trim() === preset.envHint && modelOriginChanged(preset.url, draft.url))
  );
  const storedKeyNeedsUpdate = changedOrigin && editingHasEncryptedKey &&
    !draft.api_key_env.trim() && !draft.api_key.trim() && !draft.clear_secret;

  const modelForm = (
    <form
      ref={isEditing ? undefined : addFormRef}
      className={cn(
        "cy-models-form",
        isEditing && !isFocusedMode && "is-inline-edit",
        isFocusedMode && "is-focused-form"
      )}
      onSubmit={(event) => void handleSubmitModelForm(event)}
      onInvalid={(event) => {
        const field = event.target;
        if (!(field instanceof HTMLInputElement) || !field.closest(".cy-models-advanced") ||
            field !== event.currentTarget.querySelector(":invalid")) return;
        setAdvancedOpen(true);
        window.requestAnimationFrame(() => {
          if (!field.isConnected) return;
          field.focus();
          field.scrollIntoView({ block: "nearest" });
        });
      }}
    >
      {!editingSubscription && <>
      {/* Service link (if shared services exist) OR provider preset */}
      <div className={cn("cy-models-form-grid", isEditing && !services.length && "is-single")}>
        {!isEditing && !linkedService && (
          <label className="cy-field">
            <span className="cy-field-label">{t("models.formProvider")}</span>
            <CustomSelect
              value={provider}
              disabled={busy}
              ariaLabel={t("models.formProvider")}
              options={[
                { value: "", label: t("models.formProviderCustom") },
                ...PROVIDER_PRESETS.map((preset) => ({
                  value: preset.name,
                  label: preset.name,
                })),
              ]}
              onChange={(val) => selectProvider(val)}
            />
          </label>
        )}

        {services.length > 0 && (
          <label className="cy-field">
            <span className="cy-field-label">
              {t("v1.linkedServiceOptional")}
            </span>
            <CustomSelect
              value={draft.service_id}
              disabled={busy}
              ariaLabel={t("v1.linkedServiceLabel")}
              options={[
                {
                  value: "",
                  label: t("v1.standaloneEndpoint"),
                },
                ...services.map((svc) => ({
                  value: svc.id,
                  label: `${svc.name} (${svc.url})`,
                })),
              ]}
              onChange={(val) => handleSelectLinkedService(val)}
            />
          </label>
        )}

        <label className="cy-field">
          <span className="cy-field-label">{t("models.formProtocol")}</span>
          <CustomSelect
            value={draft.wire}
            disabled={busy}
            ariaLabel={t("models.formProtocol")}
            options={WIRE_OPTIONS}
            menuClassName="cy-model-wire-menu"
            onChange={(val) => {
              const wire = val as V1Wire;
              setDraft(prev => {
                let url = prev.url;
                if (!prev.service_id && provider === "Google Gemini") {
                  const base = "https://generativelanguage.googleapis.com/v1beta";
                  if (wire === "chat_completions" && url === base) url = base + "/openai";
                  if (wire === "gemini" && url === base + "/openai") url = base;
                }
                return { ...prev, url, wire };
              });
            }}
          />
        </label>
      </div>

      </>}
      {/* Model ID + Display Name */}
      <div className="cy-models-form-grid">
        <label className="cy-field">
          <span className="cy-field-label">{editingSubscription ? t("v1.modelIdLabel") : t("models.formModelId")}</span>
          <input
            type="text"
            className="cy-input cy-mono"
            required
            maxLength={240}
            placeholder={draft.wire === "anthropic" ? "claude-sonnet-4" : draft.wire === "gemini" ? "gemini-2.5-flash" : "gpt-5 / deepseek-chat"}
            value={draft.model}
            disabled={busy || editingSubscription}
            onChange={(event) => {
              const model = event.target.value;
              setDraft((prev) => ({
                ...prev, model,
                ...(isAstra63(prev.model) && !isAstra63(model)
                  ? { persistent_mode: undefined, efforts: prev.efforts.filter((v) => v !== "persistent") }
                  : {}),
              }));
            }}
          />
        </label>

        <label className="cy-field">
          <span className="cy-field-label">{t("models.formDisplayName")}</span>
          <input
            type="text"
            className="cy-input"
            maxLength={120}
            placeholder={draft.model || t("v1.primaryExample")}
            value={draft.name}
            disabled={busy}
            onChange={(event) => updateDraft("name", event.target.value)}
          />
        </label>
      </div>

      {policy && (
        <div className="cy-window-settings">
          <div className={cn("cy-models-form-grid", draft.context_mode !== "custom" && "is-single")}>
            <div className="cy-field">
              <span className="cy-field-label">{t("models.formContextWindow")}</span>
              <CustomSelect
                ariaLabel={t("models.formContextWindow")}
                disabled={busy}
                value={draft.context_mode || "default"}
                options={[
                  { value: "default", label: t("v1.defaultWindow") + " · " + policy.default_tokens.toLocaleString() },
                  { value: "maximum", label: t("v1.maxWindow") + " · " + policy.max_tokens.toLocaleString() },
                  { value: "custom", label: t("v1.customWindow") },
                ]}
                onChange={(v) => updateDraft("context_mode", v as ModelDraft["context_mode"])}
              />
            </div>
            {draft.context_mode === "custom" && (
              <label className="cy-field">
                <span className="cy-field-label">{t("v1.windowSize")}</span>
                <input type="number" className="cy-input cy-mono" required step={1}
                  min={Math.min(8192, policy.default_tokens)} max={policy.max_tokens}
                  value={draft.context_tokens} disabled={busy}
                  onChange={(e) => updateDraft("context_tokens", e.currentTarget.value)} />
              </label>
            )}
          </div>
          <div className="cy-window-caption">
            {t("v1.catalogLimit")} {policy.max_tokens.toLocaleString()} tokens
            {Number(selectedWindow) > policy.default_tokens &&
              t("v1.windowCostHint")}
          </div>
        </div>
      )}
      {editingSubscription && !policy && (
        <div className="cy-window-caption">{t("v1.refreshWindowHint")}</div>
      )}

      {!editingSubscription && <>
      {/* Endpoint URL & Credentials (hidden/inherited when bound to shared service) */}
      {linkedService ? (
        <div className="cy-v1-service-bound-note">
          <IconPlug size={14} />
          <div className="cy-v1-service-bound-text">
            <span>{linkedService.name}</span>
            <span className="cy-mono">{linkedService.url}</span>
          </div>
          {linkedService.encrypted_key && (
            <span className="cy-pill" data-tone="done">
              <IconKey size={11} />
              <span>{t("v1.keyStored")}</span>
            </span>
          )}
          {linkedService.api_key_env && (
            <span className="cy-pill cy-mono" data-tone="active">
              {linkedService.api_key_env}
            </span>
          )}
        </div>
      ) : (
        <>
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
              onChange={({ target }) => {
                const url = target.value;
                setDraft((prev) => ({ ...prev, url, rebind_credential: false }));
              }}
            />
          </label>

          <ModelCredentialFields
            value={draft}
            stored={isEditing && editingHasEncryptedKey}
            busy={busy}
            visible={showApiKey}
            toggleVisible={() => setShowApiKey((v) => !v)}
            onChange={(credentials) => setDraft((prev) => ({
              ...prev,
              ...credentials,
              rebind_credential: prev.rebind_credential && credentials.api_key_env === prev.api_key_env,
            }))}
          />

          {storedKeyNeedsUpdate && (
            <div className="cy-alert" role="alert">
              {t("v1.serviceMoved")}
            </div>
          )}
          {endpointChangedWithEnv && (
            <label className="cy-checkbox-row cy-rebind-checkbox">
              <input
                type="checkbox"
                required
                checked={draft.rebind_credential}
                disabled={busy}
                onChange={(event) =>
                  updateDraft("rebind_credential", event.target.checked)
                }
              />
              <IconShield size={14} />
              <span>
                {t("v1.confirmReuseEnv")}
              </span>
            </label>
          )}
        </>
      )}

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
            className={cn("cy-models-advanced-chevron", advancedOpen && "is-open")}
          />
          <span>{t("models.formAdvanced")}</span>
        </button>

        <div className="cy-accordion-body" data-open={advancedOpen ? "true" : "false"}>
          <div className="cy-accordion-inner">
            <div className="cy-models-advanced-fields">
              <label className="cy-field">
                <span className="cy-field-label">{t("models.formContextWindow")}</span>
                <input
                  type="number"
                  className="cy-input cy-tabular"
                  required
                  min={1024}
                  max={10_000_000}
                  value={draft.context_tokens}
                  disabled={busy}
                  onChange={(event) =>
                    updateDraft("context_tokens", event.target.value)
                  }
                />
              </label>

              <div className="cy-models-form-grid">
                <label className="cy-field">
                  <span className="cy-field-label">{t("models.formInputPrice")}</span>
                  <input
                    type="number"
                    className="cy-input cy-tabular"
                    min={0}
                    step="any"
                    placeholder={priceHint?.[0]?.toString()}
                    value={draft.input_price || (editingPrice === "input" ? "" : priceHint?.[0]?.toString() ?? "")}
                    onFocus={() => setEditingPrice("input")}
                    onBlur={() => setEditingPrice(null)}
                    disabled={busy}
                    onChange={(event) =>
                      updateDraft("input_price", event.target.value)
                    }
                  />
                </label>

                <label className="cy-field">
                  <span className="cy-field-label">{t("models.formOutputPrice")}</span>
                  <input
                    type="number"
                    className="cy-input cy-tabular"
                    min={0}
                    step="any"
                    placeholder={priceHint?.[1]?.toString()}
                    value={draft.output_price || (editingPrice === "output" ? "" : priceHint?.[1]?.toString() ?? "")}
                    onFocus={() => setEditingPrice("output")}
                    onBlur={() => setEditingPrice(null)}
                    disabled={busy}
                    onChange={(event) =>
                      updateDraft("output_price", event.target.value)
                    }
                  />
                </label>
              </div>

              {priceHint && (!draft.input_price || !draft.output_price) && (
                <small className="cy-service-help">{t("models.referenceHint", { date: PRICE_AS_OF })}</small>
              )}

              {!nativeWire && <fieldset className="cy-effort-fieldset">
                <legend className="cy-field-label">{t("models.formEfforts")}</legend>
                <div className="cy-effort-chips">
                  {REASONING_EFFORTS.map((level) => {
                    const checked = level === "persistent" && astra
                      ? draft.persistent_mode !== "off" : draft.efforts.includes(level);
                    if (level === "persistent" && !astra && draft.wire !== "responses" && !checked) return null;
                    return (
                      <label
                        key={level}
                        className={cn("cy-effort-chip", checked && "is-checked")}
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
              </fieldset>}

              {astra && draft.persistent_mode !== "off" && (
                <div className="cy-field">
                  <span className="cy-field-label">{t("models.persistentProtocol")}</span>
                  <CustomSelect
                    value={draft.persistent_mode || "auto"}
                    disabled={busy}
                    ariaLabel={t("models.persistentProtocol")}
                    options={[
                      { value: "auto", label: t(draft.wire === "responses" ? "models.persistentAutoNative" : "models.persistentAutoLocal") },
                      { value: "native", label: t("models.persistentNative") },
                      { value: "local", label: t("models.persistentLocal") },
                    ]}
                    onChange={(val) => updateDraft("persistent_mode", val === "auto" ? undefined : val === "native" ? "native" : "local")}
                  />
                  <small className="cy-service-help">{t("models.persistentHelp")}</small>
                </div>
              )}
              <div className="cy-model-modalities">
                <label className="cy-checkbox-row">
                  <input type="checkbox" checked={draft.image_input} disabled={busy}
                    onChange={(event) => updateDraft("image_input", event.target.checked)} />
                  <IconImage size={14} />
                  <span>{t("models.formVision")}</span>
                </label>
                {!nativeWire && <label className="cy-checkbox-row">
                  <input type="checkbox" checked={draft.audio_input ?? defaultAudio(draft.model)} disabled={busy}
                    onChange={(event) => updateDraft("audio_input", event.target.checked)} />
                  <span>{t("models.formAudio")}</span>
                </label>}
                {!nativeWire && <label className="cy-checkbox-row">
                  <input type="checkbox" checked={draft.video_input ?? astra} disabled={busy}
                    onChange={(event) => updateDraft("video_input", event.target.checked)} />
                  <span>{t("models.formVideo")}</span>
                </label>}
              </div>
              {astra && draft.wire === "chat_completions" && <small className="cy-service-help">{t("models.astraWireHelp")}</small>}
              {!nativeWire && (draft.video_input ?? astra) && <small className="cy-service-help">{t("models.videoUploadHelp")}</small>}
            </div>
          </div>
        </div>
      </div>

      </>}
      <div className="cy-models-form-actions">
        {isEditing && editingId && (
          <button
            type="button"
            className="cy-btn cy-btn-sm cy-probe-inline-btn"
            disabled={busy || probingModelIds.has(editingId) || batchProbeRunning}
            onClick={() => void handleProbeModel(editingId)}
          >
            {probingModelIds.has(editingId) ? (
              <IconRefresh size={12} className="cy-spin" />
            ) : models.find((model) => model.id === editingId)?.last_probe?.ok ? (
              <IconCheck size={12} />
            ) : (
              <IconZap size={12} />
            )}
            <span>{t("v1.testSaved")}</span>
          </button>
        )}

        <div className="cy-models-form-actions-right">
          <button
            type="button"
            className="cy-btn cy-btn-ghost"
            disabled={busy}
            onClick={closeForm}
          >
            {t("app.cancel")}
          </button>
          <button type="submit" className="cy-btn cy-btn-primary" disabled={busy || storedKeyNeedsUpdate}>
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
      </div>
    </form>
  );

  const serviceForm = (
    <form
      className="cy-models-form cy-service-form"
      onSubmit={(event) => void handleSubmitServiceForm(event)}
    >
      <div className="cy-models-form-grid">
        <label className="cy-field">
          <span className="cy-field-label">{t("v1.servicesName")}</span>
          <input
            type="text"
            className="cy-input"
            required
            maxLength={128}
            placeholder="OpenAI / OpenRouter / Local vLLM"
            value={serviceDraft.name}
            aria-invalid={serviceNameSize > 128}
            disabled={busy}
            onChange={(event) =>
              setServiceDraft((prev) => ({ ...prev, name: event.target.value }))
            }
          />
          {serviceNameSize > 128 && <small role="alert" className="cy-work-error">{t("v1.servicesNameSize", { n: serviceNameSize })}</small>}
        </label>

        <label className="cy-field">
          <span className="cy-field-label">{t("v1.servicesUrl")}</span>
          <input
            type="url"
            className="cy-input cy-mono"
            required
            maxLength={2048}
            placeholder="https://api.openai.com/v1"
            value={serviceDraft.url}
            readOnly={Boolean(editingServiceId)}
            disabled={busy}
            onChange={(event) =>
              setServiceDraft((prev) => ({ ...prev, url: event.target.value, allowHttp: false }))
            }
          />
          {editingServiceId && <small className="cy-service-help">{t("v1.servicesFixedUrl")}</small>}
        </label>
      </div>

      {needsHttpConsent && (
        <ServiceHttpConsent
          busy={busy}
          checked={Boolean(serviceDraft.allowHttp)}
          onChange={(allowHttp) => setServiceDraft((prev) => ({ ...prev, allowHttp }))}
        />
      )}
      <ModelCredentialFields
        value={serviceDraft}
        stored={Boolean(editingServiceId) && editingServiceHasKey}
        busy={busy}
        visible={showServiceKey}
        toggleVisible={() => setShowServiceKey((v) => !v)}
        onChange={(credentials) => setServiceDraft((prev) => ({ ...prev, ...credentials }))}
      />

      <div className="cy-models-form-actions">
        <div className="cy-models-form-actions-right">
          <button
            type="button"
            className="cy-btn cy-btn-ghost cy-btn-sm"
            disabled={busy}
            onClick={closeServiceForm}
          >
            {t("app.cancel")}
          </button>
          <button
            type="submit"
            className="cy-btn cy-btn-primary cy-btn-sm"
            disabled={busy || serviceNameSize > 128 || (needsHttpConsent && !serviceDraft.allowHttp)}
          >
            {busy && <IconRefresh size={12} className="cy-spin" />}
            <span>{busy ? t("app.saving") : t("app.save")}</span>
          </button>
        </div>
      </div>
    </form>
  );

  const modalTitle = isFocusedEdit
    ? editingSubscription ? t("v1.subscriptionModel") : t("models.editModalTitle")
    : isFocusedAdd
      ? t("models.addModalTitle")
      : t("models.title");
  const modalSubtitle = isFocusedEdit
    ? editingSubscription
      ? t("v1.subscriptionScope")
      : t("models.editModalSubtitle")
    : isFocusedAdd
      ? t("models.addModalSubtitle")
      : t("models.subtitle");

  const summaryModelValue = summary.model_id || "";
  const summaryMissingModel =
    Boolean(summaryModelValue) && !models.some((m) => m.id === summaryModelValue);

  // Keep reference to connections for strict unused-var hygiene while remaining backwards-compatible
  void connections;

  return (
    <div
      className="cy-modal-backdrop"
      {...closingProps}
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
            isFocusedEdit && editingId !== trimmedEditId ? (
              loadingCatalog ? (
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
                    onClick={() => void fetchCatalog()}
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
              {/* 0. Sign in with ChatGPT and manage plan usage */}
              <ChatgptSubscriptionCard
                initialStatus={v1ChatgptAuth}
                onUpdated={handleChatgptCardUpdated}
                onNotify={(msg, tone) =>
                  onToast(msg, tone === "success" ? "done" : tone === "error" ? "error" : "info")
                }
              />

              {/* 0b. Legacy custom-models.json Quick-Import (shown when no API models yet or previewing) */}
              {(models.filter((m) => m.spec.auth !== "chatgpt").length === 0 || legacyPreview) && (
                <section className="cy-models-card">
                  <div className="cy-models-section-head">
                    <div>
                      <h3 className="cy-models-section-title">
                        {t("v1.legacyCustomTitle")}
                      </h3>
                      <p className="cy-models-section-desc">
                        {t("v1.legacyCustomHint")}
                      </p>
                    </div>
                    {hasDesktopBridge() && (
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={busy || legacyBusy}
                        onClick={() => void handlePickLegacyModels()}
                      >
                        {legacyBusy ? (
                          <IconRefresh size={13} className="cy-spin" />
                        ) : (
                          <IconDownload size={13} />
                        )}
                        <span>{t("v1.legacyPickModels")}</span>
                      </button>
                    )}
                  </div>

                  {hasDesktopBridge() && (
                    <p className="cy-page-card-desc">{t("v1.legacyKeyNotice")}</p>
                  )}

                  {legacyPreview && (
                    <div className="cy-legacy-preview-box">
                      <div className="cy-legacy-preview-head">
                        <div className="cy-legacy-preview-meta">
                          <span className="cy-legacy-preview-title">
                            {t("v1.legacyPreviewTitle")}
                          </span>
                          <span
                            className="cy-pill"
                            data-tone={legacyPreview.committed ? "done" : "active"}
                          >
                            {legacyPreview.committed
                              ? t("v1.legacyStatusImported")
                              : "custom-models.json"}
                          </span>
                          <span className="cy-pill cy-tabular">
                            {legacyPreview.response.entries.length}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="cy-icon-btn"
                          aria-label={t("app.close")}
                          onClick={() => setLegacyPreview(null)}
                        >
                          <IconX size={13} />
                        </button>
                      </div>
                      <div
                        className="cy-legacy-preview-path cy-mono"
                        title={legacyPreview.file}
                      >
                        {legacyPreview.file}
                      </div>
                      {legacyPreview.response.entries.length > 0 && (
                        <div className="cy-legacy-table-wrap">
                          <table className="cy-legacy-table">
                            <thead>
                              <tr>
                                <th>{t("v1.columnName")}</th>
                                <th>{t("v1.columnStatus")}</th>
                                <th>{t("v1.columnDetail")}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {legacyPreview.response.entries.map((entry, idx) => {
                                const meta = legacyStatusMeta(entry.status);
                                const row = legacyRowText(entry, t);
                                return (
                                  <tr key={`${entry.name}-${idx}`}>
                                    <td className="cy-legacy-cell-name cy-mono">
                                      {row.name}
                                    </td>
                                    <td>
                                      <span className="cy-pill" data-tone={meta.tone}>
                                        {t(meta.label)}
                                      </span>
                                    </td>
                                    <td className="cy-legacy-cell-detail">
                                      {row.detail || "—"}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                      {!legacyPreview.committed && (
                        <div className="cy-legacy-preview-footer">
                          <button
                            type="button"
                            className="cy-btn cy-btn-ghost cy-btn-sm"
                            disabled={legacyBusy}
                            onClick={() => setLegacyPreview(null)}
                          >
                            {t("app.cancel")}
                          </button>
                          <button
                            type="button"
                            className="cy-btn cy-btn-primary cy-btn-sm"
                            disabled={
                              legacyBusy || !hasImportableEntries(legacyPreview.response.entries)
                            }
                            onClick={() => void handleCommitLegacyModels()}
                          >
                            {legacyBusy ? (
                              <IconRefresh size={12} className="cy-spin" />
                            ) : (
                              <IconCheck size={12} />
                            )}
                            <span>{t("v1.legacyCommitBtn")}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}

              {/* 1. Shared Model Services Card */}
              {servicesSupported && (
                <section
                  className="cy-models-card"
                  aria-label={t("v1.servicesTitle")}
                >
                  <div className="cy-models-section-head">
                    <div>
                      <div className="cy-models-title-group">
                        <h3 className="cy-models-section-title">
                          {t("v1.servicesTitle")}
                        </h3>
                        <span className="cy-pill cy-tabular">{services.length}</span>
                      </div>
                      <p className="cy-models-section-desc">{t("v1.servicesDesc")}</p>
                    </div>

                    {!addingService && !editingServiceId && (
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={busy}
                        onClick={startAddService}
                      >
                        <IconPlus size={13} />
                        <span>{t("v1.servicesAdd")}</span>
                      </button>
                    )}
                  </div>

                  {addingService && serviceForm}

                  {services.length === 0 && !addingService ? (
                    <div className="cy-models-empty">
                      <p>{t("v1.servicesEmpty")}</p>
                    </div>
                  ) : (
                    <div className="cy-service-list">
                      {services.map((svc) => {
                        const linkedCount = linkedCountByService.get(svc.id) || 0;
                        const isSvcEditing = editingServiceId === svc.id;
                        const isSvcRemoving = removingServiceId === svc.id;
                        const isDiscovering = discoveringServiceId === svc.id;
                        const wireKey = JSON.stringify([svc.id, svc.url]);
                        const discoverWire = discoverWires[wireKey] ?? suggestServiceWire(svc, models);
                        const discovered = discoveredByService[discoveryKey(svc, discoverWire)];
                        const isDiscoverOpen = expandedDiscoverId === svc.id && Boolean(discovered);
                        const filteredDiscovered = discovered
                          ? discovered.models.filter((item) =>
                              !discoverFilter.trim()
                                ? true
                                : item.id
                                    .toLowerCase()
                                    .includes(discoverFilter.trim().toLowerCase())
                            )
                          : [];

                        return (
                          <div
                            key={svc.id}
                            className={cn(
                              "cy-service-item",
                              isSvcEditing && "is-editing"
                            )}
                          >
                            <div className="cy-service-top">
                              <div className="cy-service-info">
                                <div className="cy-custom-model-name-row">
                                  <span className="cy-custom-model-name">
                                    {svc.name}
                                  </span>
                                  {svc.encrypted_key && (
                                    <span className="cy-pill" data-tone="done">
                                      <IconKey size={10} />
                                      <span>{t("v1.keyStored")}</span>
                                    </span>
                                  )}
                                  {svc.api_key_env && (
                                    <span className="cy-pill cy-mono" data-tone="active">
                                      {svc.api_key_env}
                                    </span>
                                  )}
                                  {linkedCount ? <button type="button" className="cy-pill cy-tabular cy-linked-models"
                                    title={t("v1.servicesLinkedView")} onClick={() => modelFilter.showLinked(svc)}>
                                    {t("v1.servicesLinkedModels", { count: linkedCount })}
                                  </button> : <span className="cy-pill cy-tabular">
                                    {t("v1.servicesLinkedModels", { count: linkedCount })}
                                  </span>}
                                </div>
                                <div className="cy-custom-model-endpoint cy-mono" title={svc.url}>
                                  {svc.url}
                                </div>
                              </div>

                              <div className="cy-custom-model-actions">
                                {isSvcRemoving ? (
                                  <>
                                    <button
                                      type="button"
                                      className="cy-btn cy-btn-ghost cy-btn-sm"
                                      disabled={busy}
                                      onClick={() => setRemovingServiceId(null)}
                                    >
                                      {t("app.cancel")}
                                    </button>
                                    <button
                                      type="button"
                                      className="cy-btn cy-btn-danger cy-btn-sm"
                                      disabled={busy}
                                      onClick={() => void handleDeleteService(svc.id)}
                                    >
                                      <IconTrash size={12} />
                                      <span>{t("models.confirmDelete")}</span>
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <CustomSelect
                                      className="cy-discover-wire-select"
                                      ariaLabel={t("models.formProtocol") + " · " + svc.name}
                                      value={discoverWire}
                                      disabled={busy || isDiscovering || Boolean(registeringUpstreamKey)}
                                      options={WIRE_OPTIONS}
                                      menuClassName="cy-model-wire-menu"
                                      onChange={value => setDiscoverWires(prev => ({ ...prev, [wireKey]: value as V1Wire }))}
                                    />
                                    <button
                                      type="button"
                                      className="cy-btn cy-btn-sm"
                                      disabled={busy || Boolean(discoveringServiceId) || Boolean(registeringUpstreamKey)}
                                      onClick={() => void handleDiscoverService(svc, discoverWire)}
                                    >
                                      <IconRefresh
                                        size={12}
                                        className={isDiscovering ? "cy-spin" : undefined}
                                      />
                                      <span>
                                        {isDiscovering
                                          ? t("v1.servicesDiscovering")
                                          : t("v1.servicesDiscover")}
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      className="cy-icon-btn"
                                      disabled={busy || isSvcEditing}
                                      aria-label={`${t("models.editModel")} ${svc.name}`}
                                      title={t("models.editModel")}
                                      onClick={() => startEditService(svc)}
                                    >
                                      <IconEdit size={13} />
                                    </button>
                                    <button
                                      type="button"
                                      className="cy-icon-btn cy-model-del-btn"
                                      disabled={busy || isSvcEditing}
                                      aria-label={`${t("app.delete")} ${svc.name}`}
                                      title={t("app.delete")}
                                      onClick={() => linkedCount ? modelFilter.showLinked(svc, undefined, true) : setRemovingServiceId(svc.id)}
                                    >
                                      <IconTrash size={13} />
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>

                            {isSvcEditing && serviceForm}

                            {isDiscoverOpen && discovered && (
                              <div className="cy-discover-panel">
                                <div className="cy-discover-toolbar">
                                  <div className="cy-input-icon-wrap cy-discover-search">
                                    <IconSearch size={13} className="cy-input-leading-icon" />
                                    <input
                                      type="text"
                                      className="cy-input cy-input-with-icon"
                                      placeholder={t("monitor.filterPlaceholder")}
                                      value={discoverFilter}
                                      onChange={(e) => setDiscoverFilter(e.target.value)}
                                    />
                                    {discoverFilter && (
                                      <button
                                        type="button"
                                        className="cy-input-clear-btn"
                                        aria-label={t("app.close")}
                                        onClick={() => setDiscoverFilter("")}
                                      >
                                        <IconX size={11} />
                                      </button>
                                    )}
                                  </div>

                                  <button
                                    type="button"
                                    className="cy-icon-btn"
                                    aria-label={t("app.collapse")}
                                    title={t("app.collapse")}
                                    onClick={() => setExpandedDiscoverId(null)}
                                  >
                                    <IconX size={13} />
                                  </button>
                                </div>

                                {filteredDiscovered.length === 0 ? (
                                  <div className="cy-discover-empty">
                                    {t("monitor.emptySearch")}
                                  </div>
                                ) : (
                                  <div className="cy-discover-list">
                                    {filteredDiscovered.map((dm) => {
                                      const regKey = `${svc.id}::${dm.id}`;
                                      const normalizedEfforts = discoveryEfforts(discoverWire, dm.efforts);
                                      const isRegistering = registeringUpstreamKey === regKey;
                                      const registered = modelFilter.registered(svc.id, dm.id, discoverWire);
                                      const isRegistered = Boolean(registered);
                                      return (
                                        <div key={dm.id} className="cy-discover-row">
                                          <div className="cy-discover-row-id">
                                            <span className="cy-mono" title={dm.id}>
                                              {dm.id}
                                            </span>
                                            {normalizedEfforts?.length ? (
                                              <span className="cy-mono" title={normalizedEfforts.join(", ")}>
                                                {normalizedEfforts.join(", ")}
                                              </span>
                                            ) : null}
                                            {isRegistered && (
                                              <span className="cy-pill" data-tone="done">
                                                <IconCheck size={10} />
                                                <span>{t("v1.servicesRegistered")}</span>
                                              </span>
                                            )}
                                          </div>
                                          <button
                                            type="button"
                                            className="cy-btn cy-btn-sm"
                                            disabled={Boolean(registeringUpstreamKey) || busy}
                                            onClick={() =>
                                              registered ? modelFilter.showLinked(svc, registered)
                                                : void handleRegisterDiscoveredModel(svc, discoverWire, dm.id, normalizedEfforts)
                                            }
                                          >
                                            {isRegistering ? (
                                              <IconRefresh size={11} className="cy-spin" />
                                            ) : registered ? <IconCheck size={11} /> : (
                                              <IconPlus size={11} />
                                            )}
                                            <span>{t(registered ? "v1.servicesShowModel" : "v1.servicesRegisterModel")}</span>
                                          </button>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* 2. Conversation Summary Settings Card */}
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

                <CustomSelect
                  value={summaryModelValue}
                  disabled={busy}
                  ariaLabel={t("models.summarySectionTitle")}
                  ariaDescribedBy="cy-summary-model-description"
                  options={[
                    { value: "", label: t("models.summaryAuto") },
                    ...(summaryMissingModel
                      ? [
                          {
                            value: summaryModelValue,
                            label: t("models.unavailableModel", { id: summaryModelValue }),
                            disabled: true,
                          },
                        ]
                      : []),
                    ...models.map((entry) => ({
                      value: entry.id,
                      label: modelLabel(entry, true, servicesById.get(entry.service_id || "")?.name),
                    })),
                  ]}
                  onChange={(val) =>
                    void handleUpdateSummarySettings({
                      model_id: val || null,
                      automatic: summary.automatic,
                    })
                  }
                />

                <div className="cy-summary-auto-row">
                  <span className="cy-summary-auto-label">
                    <IconSparkles size={13} />
                    <span>{t("v1.summaryAutoToggle")}</span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={summary.automatic}
                    aria-label={t("v1.summaryAutoToggle")}
                    className="cy-switch cy-switch-sm"
                    disabled={busy}
                    onClick={() =>
                      void handleUpdateSummarySettings({
                        model_id: summary.model_id,
                        automatic: !summary.automatic,
                      })
                    }
                  >
                    <span className="cy-switch-thumb" />
                  </button>
                </div>
              </section>

              {/* 3. Registered Models Catalog + Capability Probes & Overrides */}
              <section
                className="cy-models-card cy-custom-models-section"
                aria-label={t("models.customModelsTitle")}
              >
                <div className="cy-models-section-head">
                  <div className="cy-models-title-group">
                    <h3 className="cy-models-section-title">
                      {t("models.customModelsTitle")}
                    </h3>
                    <span className="cy-pill cy-tabular">{models.length}</span>
                  </div>

                  {!adding && !editingId && (
                    <div className="cy-page-card-actions">
                      {models.length > 0 && (
                        batchProbeRunning ? (
                          <>
                            <button
                              type="button"
                              className="cy-btn cy-btn-sm"
                              disabled
                            >
                              <IconRefresh size={12} className="cy-spin" />
                              <span className="cy-tabular">
                                {t("v1.probeAllProbing", {
                                  completed: batchProbeProgress?.completed ?? 0,
                                  total: batchProbeProgress?.total ?? models.length,
                                })}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="cy-btn cy-btn-ghost cy-btn-sm"
                              onClick={handleCancelProbeAllModels}
                            >
                              <IconX size={12} />
                              <span>{t("v1.probeAllCancel")}</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="cy-btn cy-btn-sm"
                            disabled={busy || probingModelIds.size > 0 || modelFilter.visible.length === 0}
                            onClick={() => void handleProbeAllModels()}
                          >
                            <IconZap size={12} />
                            <span>{modelFilter.filtered ? t("chat.probeMatches", { n: modelFilter.visible.length }) : t("v1.probeAllModelsBtn")}</span>
                          </button>
                        )
                      )}
                      {hasDesktopBridge() && models.length > 0 && (
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm"
                          disabled={busy || legacyBusy}
                          onClick={() => void handlePickLegacyModels()}
                        >
                          <IconDownload size={13} />
                          <span>{t("v1.legacyPickModels")}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="cy-btn cy-btn-primary cy-btn-sm"
                        disabled={busy}
                        onClick={startAddingModel}
                      >
                        <IconPlus size={13} />
                        <span>{t("models.addApiButton")}</span>
                      </button>
                    </div>
                  )}
                </div>

                {batchProbeProgress && batchApplies(batchProbeProgress, modelFilter.visible) && (
                  <div className="cy-probe-batch-bar" role="status" aria-live="polite">
                    <div className="cy-probe-batch-top">
                      <span className="cy-probe-batch-title">
                        {batchProbeRunning ? (
                          <IconRefresh size={13} className="cy-spin" />
                        ) : batchProbeProgress.failed > 0 ? (
                          <IconAlert size={13} />
                        ) : (
                          <IconCheck size={13} />
                        )}
                        <span className="cy-tabular">
                          {batchProbeRunning
                            ? t("v1.probeAllSummaryRunning", {
                                completed: batchProbeProgress.completed,
                                total: batchProbeProgress.total,
                              })
                            : batchProbeProgress.cancelled
                              ? t("v1.probeAllCancelled", {
                                  completed: batchProbeProgress.completed,
                                  total: batchProbeProgress.total,
                                  passed: batchProbeProgress.passed,
                                  failed: batchProbeProgress.failed,
                                })
                              : t("v1.probeAllSummaryDone", {
                                  passed: batchProbeProgress.passed,
                                  total: batchProbeProgress.total,
                                })}
                        </span>
                      </span>
                      <div className="cy-probe-batch-stats">
                        <span className="cy-pill cy-tabular" data-tone="done">
                          {t("v1.probeAllPassedCount", {
                            count: batchProbeProgress.passed,
                          })}
                        </span>
                        {batchProbeProgress.failed > 0 && (
                          <span className="cy-pill cy-tabular" data-tone="error">
                            {t("v1.probeAllFailedCount", {
                              count: batchProbeProgress.failed,
                            })}
                          </span>
                        )}
                        {!batchProbeRunning && (
                          <button
                            type="button"
                            className="cy-icon-btn"
                            aria-label={t("app.close")}
                            title={t("app.close")}
                            onClick={() => setBatchProbeProgress(null)}
                          >
                            <IconX size={12} />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="cy-probe-batch-track">
                      <div
                        className={cn(
                          "cy-probe-batch-fill",
                          batchProbeProgress.failed > 0 &&
                            (batchProbeProgress.passed === 0
                              ? "all-failed"
                              : "has-failures")
                        )}
                        style={{
                          width: `${
                            batchProbeProgress.total > 0
                              ? Math.round(
                                  (batchProbeProgress.completed /
                                    batchProbeProgress.total) *
                                    100
                                )
                              : 0
                          }%`,
                        }}
                      />
                    </div>
                  </div>
                )}

                {models.length === 0 && !adding ? (
                  <div className="cy-models-empty">
                    <p>{t("models.customModelsEmpty")}</p>
                  </div>
                ) : (
                  <div className="cy-custom-model-list">
                    {modelFilter.filter}
                    {modelFilter.visible.map((model) => {
                      const protocolLabel = wireLabel(model.spec.wire);
                      const contextLabel = formatCompactTokens(
                        model.spec.context_tokens
                      );
                      const linkedSvc = model.service_id
                        ? servicesById.get(model.service_id)
                        : undefined;
                      const providerName = model.spec.auth !== "chatgpt" &&
                        apiProviderName(model.spec.url, linkedSvc?.name || model.providerName);
                      const isRemoving = removingId === model.id;
                      const isCardEditing = editingId === model.id;
                      const isProbing = probingModelIds.has(model.id);
                      const probeError = currentProbeError(model, probeErrorsByModel[model.id]);
                      const isCapsOpen = openCapsModelId === model.id;
                      const caps = capsByModelId[model.id];
                      const isLoadingCaps = loadingCapsId === model.id;
                      const isProbingCaps = probingCapsId === model.id;
                      const features = modelFeatureKeys(model);
                      const isPaused = Boolean(model.spec.paused);
                      const isTogglingPause = pausingModelIds.has(model.id);

                      return (
                        <div
                          key={model.id}
                          ref={isCardEditing ? editItemRef : undefined}
                          className={cn(
                            "cy-custom-model-item",
                            isCardEditing && "is-editing",
                            isPaused && "is-paused"
                          )}
                        >
                          <div className="cy-custom-model-top">
                            <div className="cy-custom-model-info">
                              <div className="cy-custom-model-name-row">
                                <span className="cy-custom-model-name">
                                  {model.spec.name}
                                </span>
                                {isPaused && (
                                  <span className="cy-pill" data-tone="warn">
                                    {t("v1.modelPausedBadge")}
                                  </span>
                                )}
                                <span className="cy-pill cy-protocol-pill">
                                  {protocolLabel}
                                </span>
                                {model.spec.auth === "chatgpt" && (
                                  <span className="cy-pill" data-tone="done">
                                    <IconSparkles size={10} />
                                    <span>{t("models.sourceChatgpt")}</span>
                                  </span>
                                )}
                                {providerName && (
                                  <span className="cy-pill" data-tone="active">
                                    <IconPlug size={10} />
                                    <span>{providerName}</span>
                                  </span>
                                )}
                                {!linkedSvc && model.encrypted_key && (
                                  <span className="cy-pill" data-tone="done">
                                    <IconKey size={10} />
                                    <span>{t("v1.keyStored")}</span>
                                  </span>
                                )}
                                {!linkedSvc && model.spec.api_key_env && (
                                  <span className="cy-pill cy-mono">
                                    {model.spec.api_key_env}
                                  </span>
                                )}
                                <ModelProbeStatus result={model.last_probe} />
                                {savedModelId === model.id && (
                                  <span className="cy-pill" data-tone="done" role="status">
                                    <IconCheck size={11} />
                                    {t("models.savedChanges")}
                                  </span>
                                )}
                              </div>

                              <div className="cy-custom-model-endpoint cy-mono">
                                <span className="cy-custom-model-id">
                                  {model.spec.model}
                                </span>
                                <span className="cy-meta-sep" aria-hidden="true">
                                  ·
                                </span>
                                <span
                                  className="cy-custom-model-url"
                                  title={model.spec.url}
                                >
                                  {model.spec.url}
                                </span>
                              </div>

                              <div className="cy-custom-model-tags">
                                {contextLabel && (
                                  <span
                                    className="cy-model-tag cy-tabular"
                                    title={`${t("models.formContextWindow")}: ${model.spec.context_tokens.toLocaleString()}`}
                                  >
                                    <IconLayers size={11} />
                                    <span>{contextLabel}</span>
                                  </span>
                                )}

                                {model.spec.image_input && (
                                  <span
                                    className="cy-model-tag is-vision"
                                    title={t("models.formVision")}
                                  >
                                    <IconImage size={11} />
                                    <span>{t("models.formVision")}</span>
                                  </span>
                                )}

                                {effectivePrices(model.spec).input_price != null && (
                                  <span
                                    className="cy-model-tag cy-tabular"
                                    title={t("models.formInputPrice")}
                                  >
                                    {`↓ $${formatPriceTag(effectivePrices(model.spec).input_price!)}/1M`}
                                  </span>
                                )}

                                {effectivePrices(model.spec).output_price != null && (
                                  <span
                                    className="cy-model-tag cy-tabular"
                                    title={t("models.formOutputPrice")}
                                  >
                                    {`↑ $${formatPriceTag(effectivePrices(model.spec).output_price!)}/1M`}
                                  </span>
                                )}
                              </div>
                              {probeError && (
                                <div className="cy-model-probe-error" role="alert">
                                  <IconAlert size={12} />
                                  <span>{probeError}</span>
                                </div>
                              )}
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
                                    onClick={() => void handleDeleteModel(model.id)}
                                  >
                                    <IconTrash size={12} />
                                    <span>{t("models.confirmDelete")}</span>
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={!isPaused}
                                    aria-label={`${isPaused ? t("v1.resumeModelToggle") : t("v1.pauseModelToggle")} ${model.spec.name}`}
                                    title={isPaused ? t("v1.resumeModelToggle") : t("v1.pauseModelToggle")}
                                    className="cy-switch cy-switch-sm cy-model-pause-switch"
                                    disabled={busy || isTogglingPause}
                                    onClick={() => void handleTogglePauseModel(model)}
                                  >
                                    <span className="cy-switch-thumb" />
                                  </button>
                                  <button
                                    type="button"
                                    className="cy-btn cy-btn-sm"
                                    disabled={busy || isProbing || batchProbeRunning}
                                    title={t("v1.probeModelBtn")}
                                    onClick={() => void handleProbeModel(model.id)}
                                  >
                                    {isProbing ? (
                                      <IconRefresh size={12} className="cy-spin" />
                                    ) : (
                                      <IconZap size={12} />
                                    )}
                                    <span>{t("v1.probeModelBtn")}</span>
                                  </button>
                                  {capsSupported && (
                                    <button
                                      type="button"
                                      className={cn(
                                        "cy-btn cy-btn-sm",
                                        isCapsOpen && "is-active-cap-btn"
                                      )}
                                      aria-expanded={isCapsOpen}
                                      disabled={busy}
                                      onClick={() =>
                                        void handleToggleCapsDrawer(model.id)
                                      }
                                    >
                                      <IconActivity size={12} />
                                      <span>{t("v1.modelCaps")}</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="cy-icon-btn"
                                    disabled={busy || isCardEditing}
                                    aria-label={`${t("models.editModel")} ${model.spec.name}`}
                                    title={t("models.editModel")}
                                    onClick={() => beginEditModel(model)}
                                  >
                                    <IconEdit size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    className="cy-icon-btn cy-model-del-btn"
                                    disabled={busy || isCardEditing}
                                    aria-label={`${t("app.delete")} ${model.spec.name}`}
                                    title={t("app.delete")}
                                    onClick={() => setRemovingId(model.id)}
                                  >
                                    <IconTrash size={13} />
                                  </button>
                                </>
                              )}
                            </div>
                          </div>

                          {/* Expandable Capabilities Probe & Override Drawer */}
                          {capsSupported && (
                            <div
                              className="cy-accordion-body"
                              data-open={isCapsOpen ? "true" : "false"}
                            >
                              <div className="cy-accordion-inner">
                                {isCapsOpen && (
                                  <div className="cy-cap-drawer">
                                    <div className="cy-cap-drawer-head">
                                      <span className="cy-cap-drawer-title">
                                        <IconShield size={13} />
                                        <span>{t("v1.capTitle")}</span>
                                      </span>
                                      <button
                                        type="button"
                                        className="cy-btn cy-btn-primary cy-btn-sm"
                                        disabled={isProbingCaps || isLoadingCaps}
                                        onClick={() =>
                                          void handleProbeCapabilities(model.id)
                                        }
                                      >
                                        <IconRefresh
                                          size={12}
                                          className={
                                            isProbingCaps ? "cy-spin" : undefined
                                          }
                                        />
                                        <span>
                                          {isProbingCaps
                                            ? t("v1.capProbing")
                                            : t("v1.capProbeAll", { count: 5 + (model.spec.efforts?.length ?? 0) })}
                                        </span>
                                      </button>
                                    </div>

                                    {isLoadingCaps && !caps ? (
                                      <div className="cy-cap-loading">
                                        <IconRefresh size={13} className="cy-spin" />
                                        <span>{t("app.loading")}</span>
                                      </div>
                                    ) : (
                                      <div className="cy-cap-grid">
                                        {features.map((feat) => {
                                          const overrideVal = caps?.overrides?.[feat];
                                          const check = caps?.checks?.[feat];
                                          let stateKey:
                                            | "override-allow"
                                            | "override-deny"
                                            | "verified"
                                            | "failed"
                                            | "pending" = "pending";
                                          let statusLabel = t("v1.capStatusPending");
                                          if (overrideVal === true) {
                                            stateKey = "override-allow";
                                            statusLabel = t("v1.capStatusOverrideAllow");
                                          } else if (overrideVal === false) {
                                            stateKey = "override-deny";
                                            statusLabel = t("v1.capStatusOverrideDeny");
                                          } else if (check?.status === "verified") {
                                            stateKey = "verified";
                                            statusLabel = t("v1.capStatusVerified");
                                          } else if (check?.status === "failed") {
                                            stateKey = "failed";
                                            statusLabel = check.rejected
                                                ? (check.fallback_to ? t("v1.capAlternative", { level: check.fallback_to }) : t("v1.capRejected"))
                                                : t("v1.capStatusFailed");
                                          }

                                          const isSavingThis =
                                            savingOverrideKey === `${model.id}::${feat}`;
                                          const tooltip = check?.detail
                                            ? `${statusLabel} — ${check.detail}`
                                            : statusLabel;

                                          return (
                                            <div key={feat} className="cy-cap-row">
                                              <div className="cy-cap-row-left">
                                                <span className="cy-cap-feature-name">
                                                  {featureLabel(feat)}
                                                </span>
                                                <span
                                                  className="cy-cap-badge"
                                                  data-cap-state={stateKey}
                                                  title={tooltip}
                                                >
                                                  {statusLabel}
                                                </span>
                                              </div>

                                              <div className="cy-cap-controls">
                                                <button type="button" className="cy-cap-ctrl-btn"
                                                  title={t("v1.capSingle")} aria-label={t("v1.capSingle") + " · " + feat}
                                                  disabled={isProbingCaps || isLoadingCaps}
                                                  onClick={() => void handleProbeCapabilities(model.id, feat)}>
                                                  <IconRefresh size={11} />
                                                </button>
                                                <button
                                                  type="button"
                                                  className={cn(
                                                    "cy-cap-ctrl-btn",
                                                    overrideVal === true && "is-allow"
                                                  )}
                                                  disabled={isSavingThis || isProbingCaps}
                                                  title={t("v1.capStatusOverrideAllow")}
                                                  onClick={() =>
                                                    void handleSetCapabilityOverride(
                                                      model.id,
                                                      feat,
                                                      overrideVal === true ? null : true
                                                    )
                                                  }
                                                >
                                                  <IconCheck size={11} />
                                                </button>
                                                <button
                                                  type="button"
                                                  className={cn(
                                                    "cy-cap-ctrl-btn",
                                                    overrideVal === false && "is-deny"
                                                  )}
                                                  disabled={isSavingThis || isProbingCaps}
                                                  title={t("v1.capStatusOverrideDeny")}
                                                  onClick={() =>
                                                    void handleSetCapabilityOverride(
                                                      model.id,
                                                      feat,
                                                      overrideVal === false ? null : false
                                                    )
                                                  }
                                                >
                                                  <IconX size={11} />
                                                </button>
                                                {overrideVal !== undefined && (
                                                  <button
                                                    type="button"
                                                    className="cy-cap-clear-btn"
                                                    disabled={isSavingThis || isProbingCaps}
                                                    title={t("v1.capClearOverride")}
                                                    onClick={() =>
                                                      void handleSetCapabilityOverride(
                                                        model.id,
                                                        feat,
                                                        null
                                                      )
                                                    }
                                                  >
                                                    {t("v1.capClearOverride")}
                                                  </button>
                                                )}
                                              </div>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>
                          )}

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
