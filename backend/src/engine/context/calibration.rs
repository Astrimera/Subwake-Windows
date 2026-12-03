//! Per-chat bytes-per-token calibration and prompt cache usage extraction.
//!
//! Static `bytes_per_token = 3` overestimates Chinese/CJK headroom and
//! underestimates ASCII/code headroom. Observing actual provider `usage`
//! adjusts the estimate per `(chat_id, model_id)` while ignoring tiny mock
//! payloads from unit tests.

use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

pub(crate) const DEFAULT_BYTES_PER_TOKEN: f64 = 3.0;
const MIN_BPT: f64 = 1.4;
const MAX_BPT: f64 = 5.0;
const MIN_OBSERVED_TOKENS: u64 = 256;
const MIN_OBSERVED_BYTES: usize = 512;
const MAX_ENTRIES: usize = 2048;

static RATES: OnceLock<Mutex<HashMap<(String, String), f64>>> = OnceLock::new();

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

pub(crate) fn bytes_per_token(chat_id: &str, model_id: &str) -> f64 {
    let map = RATES.get_or_init(Default::default);
    let guard = map.lock().unwrap_or_else(|error| error.into_inner());
    guard
        .get(&(chat_id.to_owned(), model_id.to_owned()))
        .copied()
        .unwrap_or(DEFAULT_BYTES_PER_TOKEN)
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
    usage: &Value,
) -> (UsageMetrics, f64) {
    let metrics = UsageMetrics::extract(usage);
    let Some(input) = metrics.input_tokens else {
        return (metrics, bytes_per_token(chat_id, model_id));
    };
    if input < MIN_OBSERVED_TOKENS || payload_bytes < MIN_OBSERVED_BYTES {
        return (metrics, bytes_per_token(chat_id, model_id));
    }
    let sample = (payload_bytes as f64 / input as f64).clamp(MIN_BPT, MAX_BPT);
    let map = RATES.get_or_init(Default::default);
    let mut guard = map.lock().unwrap_or_else(|error| error.into_inner());
    if guard.len() >= MAX_ENTRIES && !guard.contains_key(&(chat_id.to_owned(), model_id.to_owned()))
    {
        guard.clear();
    }
    let key = (chat_id.to_owned(), model_id.to_owned());
    let updated = match guard.get(&key).copied() {
        Some(previous) => previous * 0.7 + sample * 0.3,
        None => sample,
    };
    guard.insert(key, updated);
    (metrics, updated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        observe(chat, model, 20_000, &json!({"input_tokens": 9}));
        assert_eq!(bytes_per_token(chat, model), DEFAULT_BYTES_PER_TOKEN);
        // Chinese-heavy payload (~1.8 bytes/token).
        let (_, bpt) = observe(chat, model, 1_800, &json!({"input_tokens": 1_000}));
        assert!((bpt - 1.8).abs() < 1e-6, "got {bpt}");
        let (_, bpt2) = observe(chat, model, 3_600, &json!({"input_tokens": 2_000}));
        assert!((bpt2 - 1.8).abs() < 1e-6, "got {bpt2}");
        assert_eq!(tokens_to_bytes(1000, bpt2), 1800);
    }
}
