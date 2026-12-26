import table from "../../../../backend/src/provider/model_prices.json";
import type { NativeModel, V1ModelSpec } from "../types/protocol";

export const DEFAULT_CONTEXT_TOKENS = 272_000;
export const PRICE_AS_OF = table.asOf;

// Match versioned IDs, never an arbitrary substring of a custom service name.
export function modelSlug(id: string) {
  const lower = id.trim().toLowerCase().split("/").pop()!.replace(/-latest$/, "");
  const slug = lower.startsWith("claude-") ? lower.replaceAll(".", "-") : lower;
  return slug.replace(/^([a-z0-9.-]+)-(?:\d{4}-\d\d-\d\d|\d{8})$/, "$1")
    .replace(/^(gemini-4-[a-z]+)-(?:xhigh|high)$/, "$1");
}

export function isAstra63(id: string) { return modelSlug(id) === "gpt-6.3-astra"; }
export function defaultAudio(id: string) {
  const slug = modelSlug(id);
  return isAstra63(id) || /^gpt-(?:audio(?:-mini|-1\.5)?|4o(?:-mini)?-audio-preview)$/.test(slug);
}

// The backend also checks each container's signature before uploading it.
// WebM can hold either audio or video, so do not infer a track from its suffix.
export function mediaAsFile(name: string, model?: Pick<NativeModel, "audioInput" | "videoInput">) {
  if (!model) return false;
  if (/\.(wav|mp3|m4a|ogg|oga|opus|weba)$/i.test(name)) return model.audioInput === false;
  if (/\.(mp4|m4v|mov)$/i.test(name)) return model.videoInput === false;
  if (/\.webm$/i.test(name)) return model.audioInput === false && model.videoInput === false;
  return /\.(flac|aac|wma|avi|mkv|wmv|mpeg|mpg)$/i.test(name);
}

export function referencePrices(model: string): number[] | undefined {
  const slug = modelSlug(model);
  if (slug === "gemini-3.8-flash" && Date.now() >= Date.UTC(2027, 0, 1)) return [1.5, 7.5];
  return Object.hasOwn(table.prices, slug) ? table.prices[slug as keyof typeof table.prices] : undefined;
}

export function effectivePrices(spec: Pick<V1ModelSpec, "model" | "auth" | "input_price" | "output_price">) {
  const pair = referencePrices(spec.model);
  const subscription = spec.auth === "chatgpt";
  return {
    input_price: subscription ? pair?.[0] : spec.input_price ?? pair?.[0],
    output_price: subscription ? pair?.[1] : spec.output_price ?? pair?.[1],
    automatic: !!pair && (subscription || spec.input_price == null || spec.output_price == null),
  };
}
