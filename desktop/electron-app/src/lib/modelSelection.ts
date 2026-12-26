import type {
  ModelConnections, NativeModel, V1ChatSettings, V1Model, V1OrchestrationSettings,
  V1Role, V1ServiceTierOption,
} from "../types/protocol";
import { modelEfforts, resolveModelReference } from "./format";

export interface ChatModelDefault {
  id?: string;
  source: "role" | "lead" | "catalog";
  effort?: string | null;
  roleEffort?: string;
  unresolved?: boolean;
}

// Keep the default row, live switches and submissions aligned with choose_run_model.
// An explicit model_id still wins, without overwriting this inherited choice.
export function chatModelDefault(
  settings: V1ChatSettings, top: boolean, roles: V1Role[],
  orchestration?: V1OrchestrationSettings | null, defaultId?: string | null
): ChatModelDefault {
  const role = settings.role_id ? roles.find((item) => item.id === settings.role_id) : null;
  const lead = top && orchestration?.enabled ? orchestration.roles.lead : null;
  if (role?.model_id) {
    return {
      id: role.model_id, source: "role",
      effort: role.effort ?? (lead?.model_id === role.model_id ? lead.effort : null),
    };
  }
  const portable = role?.effort ? { roleEffort: role.effort } : {};
  if (lead?.model_id) return { id: lead.model_id, source: "lead", effort: lead.effort, ...portable };
  if (settings.role_id && (!role || role.model_hint)) return { source: "role", unresolved: true, ...portable };
  return { source: "catalog", ...(defaultId ? { id: defaultId } : {}), ...portable };
}

export function inheritedModelEffort(
  choice: ChatModelDefault | undefined, id: string | undefined, supported: readonly string[]
): string | null {
  if (!id || !choice) return null;
  if (choice.roleEffort && supported.includes(choice.roleEffort)) return choice.roleEffort;
  return choice.id === id ? choice.effort ?? null : null;
}

const effortKeys = new Map([
  ["none", "chat.effortNone"],
  ["minimal", "chat.effortMinimal"],
  ["low", "chat.effortLow"],
  ["medium", "chat.effortMedium"],
  ["high", "chat.effortHigh"],
  ["xhigh", "chat.effortXHigh"],
  ["max", "chat.effortMax"],
  ["ultra", "chat.effortUltra"],
  ["persistent", "chat.persistentMode"],
]);

// External providers may use arbitrary level names. Only translate known wire values for display.
export function effortLabel(t: (key: string) => string, level?: string | null) {
  const key = level && effortKeys.get(level);
  return key ? t(key) : level || "";
}

export interface ComposerModel {
  id: string;
  model?: string;
  label: string;
  providerName?: string;
  isChatgpt: boolean;
  efforts: string[];
  serviceTiers: V1ServiceTierOption[];
  defaultEffort?: string | null;
}

// Manual API configurations have no service record. Only show the endpoint's
// host (including a non-default port), never credentials, path or query.
export function apiProviderName(url?: string, serviceName?: string): string | undefined {
  const name = serviceName?.trim();
  if (name) return name;
  if (!url) return undefined;
  try {
    const endpoint = new URL(url);
    if (endpoint.protocol === "https:" || endpoint.protocol === "http:") return endpoint.host;
  } catch {
    // Older configurations can have an incomplete endpoint.
  }
  return undefined;
}

export function withModelProviders(models: V1Model[], serviceNames: ReadonlyMap<string, string>) {
  return models.map((model) => model.spec.auth === "chatgpt" ? model : {
    ...model,
    providerName: apiProviderName(model.spec.url, model.service_id ? serviceNames.get(model.service_id) : undefined),
  });
}

export function modelLabel(model: V1Model, includeCode = false, serviceName?: string) {
  const { name, model: code, auth, url } = model.spec;
  const label = includeCode && name && name !== code ? `${name} (${code})` : name || code || model.id;
  const provider = auth === "chatgpt" ? undefined : apiProviderName(url, serviceName || model.providerName);
  return [label, provider].filter(Boolean).join(" · ");
}

export function composerModelCatalog(models: NativeModel[], connections?: ModelConnections | null) {
  // The three views contain overlapping records. Join metadata strictly by ID.
  const native = new Map(models.map((m) => [m.id, m]));
  const custom = new Map(connections?.models.map((m) => [m.id, m]));
  const catalog = new Map<string, ComposerModel>();
  const add = (entry: ComposerModel) => {
    if (!entry.id || entry.id === "subwake-unconfigured" || entry.model === "subwake-unconfigured") return;
    if (!catalog.has(entry.id)) catalog.set(entry.id, entry);
  };
  for (const pref of connections?.preferenceModels || []) {
    const api = custom.get(pref.id);
    const item = native.get(pref.id);
    const auth = pref.auth ?? item?.auth;
    const isChatgpt = auth ? auth === "chatgpt" : pref.source === "openai";
    add({
      id: pref.id,
      model: pref.model,
      label: pref.name || pref.model || pref.id,
      providerName: isChatgpt ? undefined : pref.providerName || item?.providerName || apiProviderName(api?.url),
      isChatgpt,
      efforts: api?.efforts ?? pref.efforts ?? modelEfforts(item),
      serviceTiers: pref.serviceTiers ?? item?.serviceTiers ?? [],
      defaultEffort: item?.defaultReasoningEffort,
    });
  }
  for (const api of custom.values()) {
    if (catalog.has(api.id)) continue;
    const item = native.get(api.id);
    add({
      id: api.id,
      model: api.model,
      label: api.name || api.model || api.id,
      providerName: item?.providerName || apiProviderName(api.url),
      isChatgpt: false,
      efforts: api.efforts ?? modelEfforts(item),
      serviceTiers: [],
      defaultEffort: item?.defaultReasoningEffort,
    });
  }
  for (const item of models) {
    if (catalog.has(item.id) || item.id.startsWith("subwake-custom-")) continue;
    add({
      id: item.id,
      model: item.model,
      label: item.displayName || item.model || item.id,
      providerName: item.providerName,
      isChatgpt: item.auth !== "api",
      efforts: modelEfforts(item),
      serviceTiers: item.serviceTiers ?? [],
      defaultEffort: item.defaultReasoningEffort,
    });
  }

  // Resolve before filtering: hiding a disconnected subscription must not
  // turn a shared legacy slug into an apparently unique API selection.
  const all = [...catalog.values()];
  const options = all.filter((m) => !native.get(m.id)?.hidden &&
    (!m.isChatgpt || connections?.chatgpt || connections?.openai));
  const defaultId = models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? all[0]?.id;
  const resolve = (reference: string | null) => {
    const entry = reference ? resolveModelReference(all, reference) : catalog.get(defaultId);
    return entry && options.includes(entry) ? entry : undefined;
  };
  return { options, resolve };
}
