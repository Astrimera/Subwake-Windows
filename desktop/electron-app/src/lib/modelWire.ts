import type { V1Model, V1ModelService, V1Wire } from "../types/protocol";
import { normalizeImportedReasoningEfforts } from "./reasoningEfforts";

const LABELS: Record<V1Wire, string> = {
  responses: "Responses",
  chat_completions: "Chat Completions",
  anthropic: "Anthropic Messages",
  gemini: "Gemini generateContent",
};

export const WIRE_OPTIONS = (Object.keys(LABELS) as V1Wire[]).map(value => ({
  value,
  label: LABELS[value],
}));

export const wireLabel = (wire: V1Wire) => LABELS[wire] ?? wire;
export const isNativeWire = (wire: V1Wire) => wire === "anthropic" || wire === "gemini";

// Discovery may not advertise any effort levels. Do not infer OpenAI's levels
// for an unrelated API or let the Persistent toggle change its transport.
export function discoveryEfforts(wire: V1Wire, levels?: readonly string[] | null): string[] {
  return isNativeWire(wire) ? [] : normalizeImportedReasoningEfforts(levels);
}

type Endpoint = Pick<V1ModelService, "id" | "url">;

export function suggestServiceWire(service: Endpoint, models: readonly V1Model[] = []): V1Wire {
  const linked = new Set(models.filter(model => model.service_id === service.id).map(model => model.spec.wire));
  if (linked.size === 1) return [...linked][0];

  try {
    const { hostname, pathname } = new URL(service.url);
    const route = pathname.replace(/\/+$/, "");
    if (/\/(openai|chat\/completions)$/i.test(route)) return "chat_completions";
    if (/\/responses$/i.test(route)) return "responses";
    if (/\/messages$/i.test(route) || hostname === "api.anthropic.com") return "anthropic";
    if (/:(streamGenerateContent|generateContent)$/i.test(route) ||
        hostname === "generativelanguage.googleapis.com") return "gemini";
    if (hostname === "api.openai.com") return "responses";
  } catch {
    // Unrecognized custom hosts keep the historical discovery default.
  }
  return "chat_completions";
}

export function discoveryKey(service: Endpoint, wire: V1Wire) {
  // Chat Completions and Responses share /models and the same authentication.
  return JSON.stringify([service.id, service.url, isNativeWire(wire) ? wire : "openai"]);
}
