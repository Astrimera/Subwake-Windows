//! Published reference prices, never billing data. The desktop editor imports the
//! same table. Keep the original model settings intact so overrides survive updates.
use super::registry::{ModelAuth, ModelSpec};
use std::{collections::HashMap, sync::LazyLock};

#[derive(serde::Deserialize)]
struct Catalog {
    prices: HashMap<String, [f64; 2]>,
}
static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("model_prices.json")).expect("embedded model prices")
});

pub(super) fn model_slug(id: &str) -> String {
    let lower = id.trim().to_ascii_lowercase();
    let slug = lower.rsplit('/').next().unwrap_or_default();
    let slug = slug.strip_suffix("-latest").unwrap_or(slug);
    let slug = slug
        .strip_suffix("-high")
        .filter(|_| slug.starts_with("gemini-4-"))
        .unwrap_or(slug);
    let slug = slug
        .strip_suffix("-xhigh")
        .filter(|_| slug.starts_with("gemini-4-"))
        .unwrap_or(slug);
    let slug = if slug.starts_with("claude-") {
        slug.replace('.', "-")
    } else {
        slug.to_owned()
    };
    let mut name = slug.as_str();
    if let Some((root, suffix)) = slug.rsplit_once('-')
        && suffix.len() == 8
        && suffix.bytes().all(|b| b.is_ascii_digit())
    {
        name = root;
    } else if let Some((root, suffix)) = slug.split_at_checked(slug.len().saturating_sub(11))
        && suffix.len() == 11
        && suffix.bytes().enumerate().all(|(i, c)| {
            if matches!(i, 0 | 5 | 8) {
                c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
    {
        name = root;
    }
    name.to_owned()
}

fn reference(id: &str) -> Option<[f64; 2]> {
    let name = model_slug(id);
    // Scheduled end of the published Gemini 3.8 Flash launch discount (UTC).
    if name == "gemini-3.8-flash" && crate::types::now() >= 1_798_761_600_000 {
        return Some([1.5, 7.5]);
    }
    CATALOG.prices.get(&name).copied()
}

impl ModelSpec {
    pub(crate) fn effective_prices(&self) -> (Option<f64>, Option<f64>) {
        let pair = reference(&self.model);
        if self.auth == ModelAuth::Chatgpt {
            return (pair.map(|p| p[0]), pair.map(|p| p[1]));
        }
        (
            self.input_price.or(pair.map(|p| p[0])),
            self.output_price.or(pair.map(|p| p[1])),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reference_prices_are_exact_and_non_negative() {
        assert!(CATALOG.prices.len() >= 90);
        assert!(
            CATALOG
                .prices
                .values()
                .flatten()
                .all(|v| v.is_finite() && *v > 0.0)
        );
        assert_eq!(reference("openai/GPT-6.3-Astra"), Some([8.0, 40.0]));
        assert_eq!(reference("claude-opus-4-5-20251101"), Some([5.0, 25.0]));
        assert_eq!(reference("gpt-5.4-2026-03-05"), Some([2.5, 15.0]));
        assert_eq!(reference("custom-gpt-6.3-astra"), None);
        assert_eq!(reference("not-priced"), None);
    }
}
