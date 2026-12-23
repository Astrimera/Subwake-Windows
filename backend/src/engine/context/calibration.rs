//! Per-chat bytes-per-token calibration and prompt cache usage extraction.
//!
//! Static `bytes_per_token = 3` overestimates Chinese/CJK headroom and
//! underestimates ASCII/code headroom. Observing actual provider `usage`
//! adjusts the estimate per `(chat_id, model_id)` while ignoring tiny mock
//! payloads from unit tests.

use crate::codex_mode::truncate::{APPROX_BYTES_PER_TOKEN, RESIZED_IMAGE_BYTES_ESTIMATE};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

pub(crate) const DEFAULT_BYTES_PER_TOKEN: f64 = 3.0;
const MIN_BPT: f64 = 1.4;
const MAX_BPT: f64 = 5.0;
const MIN_OBSERVED_TOKENS: u64 = 256;
const MIN_OBSERVED_BYTES: usize = 512;
const MAX_ENTRIES: usize = 2048;

const IMAGE_TOKENS: usize = RESIZED_IMAGE_BYTES_ESTIMATE.div_ceil(APPROX_BYTES_PER_TOKEN);

#[derive(Clone, Copy)]
pub(crate) struct Calibration {
    text: Option<f64>,
    per_image: usize,
    updated: Instant,
}

impl Default for Calibration {
    fn default() -> Self {
        Self {
            text: None,
            per_image: IMAGE_TOKENS,
            updated: Instant::now(),
        }
    }
}

impl Calibration {
    pub fn bytes_per_token(self) -> f64 {
        self.text.unwrap_or(DEFAULT_BYTES_PER_TOKEN)
    }

    /// Text history already leaves 20% for non-text input and generation.
    /// Keep a reply margin and use the actual spare room instead of charging
    /// the full 12-frame allowance to every text-only request.
    pub fn image_slots(self, window: usize, text_bytes: usize) -> usize {
        let text_tokens = (text_bytes as f64 / self.bytes_per_token()).ceil() as usize;
        let spare = window.saturating_sub(text_tokens);
        let reserve = (window / 10).min(8192);
        // With only two slots a comparison frame and the newest frame
        // replace part of the prefix on every step. Allow a small batch to
        // use part of the reply margin, retaining at least 2K tokens on this
        // path. The single-observation fallback below remains independent.
        let small_batch = spare.saturating_sub((window / 20).clamp(2048, 8192)) / self.per_image;
        (spare.saturating_sub(reserve) / self.per_image)
            .max(small_batch.min(4))
            .max(usize::from(spare >= self.per_image + 256))
    }
}

static RATES: OnceLock<Mutex<HashMap<(String, String), Calibration>>> = OnceLock::new();

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct UsageMetrics {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cached_tokens: Option<u64>,
}

impl UsageMetrics {
    pub(crate) fn extract(usage: &Value) -> Self {
        let input_tokens = usage["input_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens"].as_u64());
        let output_tokens = usage["output_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens"].as_u64());
        let cached_tokens = usage["input_tokens_details"]["cached_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens_details"]["cached_tokens"].as_u64())
            .or_else(|| usage["cached_tokens"].as_u64())
            .or_else(|| usage["cache_read_input_tokens"].as_u64());
        Self {
            input_tokens,
            output_tokens,
            cached_tokens,
        }
    }

    pub(crate) fn cache_hit_ratio(&self) -> Option<f64> {
        let input = self.input_tokens.filter(|&n| n > 0)?;
        let cached = self.cached_tokens?;
        Some((cached as f64 / input as f64).clamp(0.0, 1.0))
    }
}

pub(crate) fn profile(chat_id: &str, model_id: &str) -> Calibration {
    let map = RATES.get_or_init(Default::default);
    let guard = map.lock().unwrap_or_else(|error| error.into_inner());
    guard
        .get(&(chat_id.to_owned(), model_id.to_owned()))
        .copied()
        .unwrap_or_default()
}

pub(crate) fn bytes_per_token(chat_id: &str, model_id: &str) -> f64 {
    profile(chat_id, model_id).bytes_per_token()
}

pub(crate) fn tokens_to_bytes(tokens: usize, bpt: f64) -> usize {
    let bpt = bpt.clamp(MIN_BPT, MAX_BPT);
    ((tokens as f64) * bpt).round().min(usize::MAX as f64) as usize
}

/// Record an observed request size and provider usage, updating the EMA when
/// the payload is large enough to be representative.
pub(crate) fn observe(
    chat_id: &str,
    model_id: &str,
    payload_bytes: usize,
    images: usize,
    usage: &Value,
) -> (UsageMetrics, f64) {
    let metrics = UsageMetrics::extract(usage);
    let Some(input) = metrics.input_tokens else {
        return (metrics, bytes_per_token(chat_id, model_id));
    };
    // Screens are not part of payload_bytes. If the provider doesn't break
    // them out, keep the last text sample. Repeated images would otherwise
    // shrink the apparent text budget until unnecessary compactions begin.
    let image_tokens = if images == 0 {
        0
    } else if let Some(tokens) = usage["input_tokens_details"]["image_tokens"]
        .as_u64()
        .or_else(|| usage["prompt_tokens_details"]["image_tokens"].as_u64())
        .filter(|&n| n > 0 && n < input)
    {
        tokens
    } else {
        return (metrics, bytes_per_token(chat_id, model_id));
    };
    let text_input = input - image_tokens;
    if text_input < MIN_OBSERVED_TOKENS || payload_bytes < MIN_OBSERVED_BYTES {
        return (metrics, bytes_per_token(chat_id, model_id));
    }
    let sample = (payload_bytes as f64 / text_input as f64).clamp(MIN_BPT, MAX_BPT);
    let map = RATES.get_or_init(Default::default);
    let mut guard = map.lock().unwrap_or_else(|error| error.into_inner());
    let key = (chat_id.to_owned(), model_id.to_owned());
    if guard.len() >= MAX_ENTRIES
        && !guard.contains_key(&key)
        && let Some(oldest) = guard
            .iter()
            .min_by_key(|(_, v)| v.updated)
            .map(|(id, _)| id.clone())
    {
        guard.remove(&oldest);
    }
    let rate = guard.entry(key).or_default();
    let updated = match rate.text {
        Some(previous) => previous * 0.7 + sample * 0.3,
        None => sample,
    };
    rate.text = Some(updated);
    rate.updated = Instant::now();
    if images > 0 {
        // Avoid learning a tiny per-frame allowance from a thumbnail. Decay
        // a higher reported cost gradually when regular frames resume.
        let measured = (image_tokens / images as u64).min(10_000_000) as usize;
        rate.per_image = IMAGE_TOKENS.max(measured).max(rate.per_image * 3 / 4);
    }
    (metrics, updated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn image_load_cannot_poison_text_estimates_or_inflate_window_size() {
        let chat = "separate-visual-tokens";
        let model = "vision";
        let (_, bpt) = observe(chat, model, 30_000, 0, &json!({"input_tokens":10_000}));
        assert_eq!(bpt, 3.0);
        for images in 1..=12 {
            let total = 10_000 + images * IMAGE_TOKENS;
            let (metrics, bpt) =
                observe(chat, model, 30_000, images, &json!({"input_tokens":total}));
            assert_eq!(metrics.input_tokens, Some(total as u64));
            assert_eq!(bpt, 3.0);
        }
        let rate = profile(chat, model);
        assert_eq!(rate.image_slots(32_768, 30_000), 10);
        assert_eq!(rate.image_slots(49_152, 38_000 * 3), 4);
        assert_eq!(rate.image_slots(49_152, 41_000 * 3), 3);
        assert_eq!(rate.image_slots(32_768, 93_000), 0);
        assert!(rate.image_slots(272_000, 450_000) >= 12);
        let (_, bpt) = observe(
            chat,
            model,
            30_000,
            2,
            &json!({
                "prompt_tokens": 16_000, "prompt_tokens_details":{"image_tokens":6_000}
            }),
        );
        assert!((bpt - 3.0).abs() < 1e-6);
        assert_eq!(profile(chat, model).image_slots(32_768, 30_000), 6);
        let (_, invalid) = observe(
            chat,
            model,
            30_000,
            2,
            &json!({
                "input_tokens": 20_000, "input_tokens_details":{"image_tokens":60_000}
            }),
        );
        assert_eq!(bpt, invalid);
    }

    #[test]
    fn extracts_responses_chat_and_anthropic_cache_fields() {
        let resp = UsageMetrics::extract(&json!({
            "input_tokens": 1000,
            "output_tokens": 120,
            "input_tokens_details": {"cached_tokens": 850}
        }));
        assert_eq!(resp.input_tokens, Some(1000));
        assert_eq!(resp.cached_tokens, Some(850));
        assert!((resp.cache_hit_ratio().unwrap() - 0.85).abs() < 1e-6);

        let chat = UsageMetrics::extract(&json!({
            "prompt_tokens": 2000,
            "completion_tokens": 50,
            "prompt_tokens_details": {"cached_tokens": 1000}
        }));
        assert_eq!(chat.cached_tokens, Some(1000));
        assert!((chat.cache_hit_ratio().unwrap() - 0.5).abs() < 1e-6);

        let anth = UsageMetrics::extract(&json!({
            "input_tokens": 500,
            "cache_read_input_tokens": 400
        }));
        assert_eq!(anth.cached_tokens, Some(400));
    }

    #[test]
    fn calibration_converges_and_ignores_tiny_samples() {
        let chat = "cal-test-chat";
        let model = "cal-test-model";
        assert_eq!(bytes_per_token(chat, model), DEFAULT_BYTES_PER_TOKEN);
        // Tiny mock usage does not perturb calibration.
        observe(chat, model, 20_000, 0, &json!({"input_tokens": 9}));
        assert_eq!(bytes_per_token(chat, model), DEFAULT_BYTES_PER_TOKEN);
        // Chinese-heavy payload (~1.8 bytes/token).
        let (_, bpt) = observe(chat, model, 1_800, 0, &json!({"input_tokens": 1_000}));
        assert!((bpt - 1.8).abs() < 1e-6, "got {bpt}");
        let (_, bpt2) = observe(chat, model, 3_600, 0, &json!({"input_tokens": 2_000}));
        assert!((bpt2 - 1.8).abs() < 1e-6, "got {bpt2}");
        assert_eq!(tokens_to_bytes(1000, bpt2), 1800);
    }
}
