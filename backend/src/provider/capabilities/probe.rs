mod fixtures;

use super::{Capabilities, Observation};
use crate::error::{Fault, Result};
use crate::provider::{self, ContextFile, Definition, Prompt, RegistryReply, Reply};
use crate::store::Store;
use crate::types::{Item, id, now};
use futures::{StreamExt, stream};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    time::Duration,
};

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ProbeInput {
    pub checks: Vec<String>,
}

impl Store {
    pub async fn probe_model_capabilities(
        &self,
        client: &reqwest::Client,
        id: &str,
        input: ProbeInput,
    ) -> Result<Capabilities> {
        let selected = self.resolve_model_for_probe(client, id).await?;
        let requested = known_checks(&selected, input)?;
        let results = stream::iter(requested.into_iter().map(|key| {
            let selected = &selected;
            async move {
                let result =
                    tokio::time::timeout(Duration::from_secs(22), run(client, selected, &key))
                        .await;
                let rejection = result.as_ref().ok().and_then(|r| r.as_ref().err())
                    .filter(|e| key.starts_with("effort:") && e.effort_rejected);
                let rejected = rejection.is_some();
                let fallback_to = rejection.and_then(|e| e.effort_fallback)
                    .filter(|(from, _)| key.strip_prefix("effort:") == Some(*from))
                    .map(|(_, to)| to.to_owned());
                let (status, detail) = match result {
                    Ok(Ok(detail)) => ("verified", detail.into()),
                    Ok(Err(error)) => ("failed", error.message),
                    Err(_) => ("failed", "compatibility probe timed out".into()),
                };
                (
                    key,
                    Observation {
                        status: status.into(),
                        detail,
                        checked_at: now(),
                        rejected,
                        fallback_to,
                    },
                )
            }
        }))
        .buffer_unordered(3)
        .collect::<Vec<_>>()
        .await;
        self.record_probes(
            &selected,
            &super::fingerprint(&selected.model)?,
            results.into_iter().collect::<BTreeMap<_, _>>(),
        )
        .await
    }
}

fn known_checks(selected: &RegistryReply, input: ProbeInput) -> Result<BTreeSet<String>> {
    let ranges = if input.checks.is_empty() {
        ["text", "streaming", "tools", "vision", "efforts"]
            .map(str::to_owned)
            .to_vec()
    } else {
        input.checks
    };
    let mut checks = BTreeSet::new();
    for key in ranges {
        if key == "efforts" {
            checks.extend(
                selected
                    .model
                    .spec
                    .efforts
                    .iter()
                    .map(|level| format!("effort:{level}")),
            );
        } else {
            super::validate_feature(&key)?;
            if let Some(level) = key.strip_prefix("effort:")
                && !selected.model.spec.efforts.iter().any(|item| item == level)
            {
                return Err(Fault::invalid("effort is not configured on this model"));
            }
            checks.insert(key);
        }
    }
    Ok(checks)
}

async fn run(
    client: &reqwest::Client,
    selected: &RegistryReply,
    key: &str,
) -> Result<&'static str> {
    let mut selected = selected.clone();
    // Verify the requested wire mode regardless of the model's usual UI preference.
    if key == "streaming" {
        selected.model.spec.stream = true;
    }
    if key == "tools" {
        tool_roundtrip(client, &selected).await?;
        return Ok("returned a valid tool call and consumed its synthetic result");
    }
    if key == "vision" {
        selected.model.spec.image_input = true;
        fixtures::vision(client, &selected).await?;
        return Ok("identified both colors from synthetic images");
    }
    let nonce = format!("SUBWAKE-{}", &id()[..10]);
    let input = [user(
        format!("Output exactly this text and nothing else: {nonce}"),
        vec![],
    )];
    let effort = key.strip_prefix("effort:");
    if effort == Some("persistent") {
        crate::provider::multimodal::use_astra_responses(&mut selected.model.spec)?;
    }
    let answer = ask(client, &selected, &input, &HashMap::new(), &[], effort).await?;
    if answer.text.trim() != nonce {
        return Err(Fault::upstream("provider did not return the probe marker"));
    }
    if key == "streaming" && !answer.streamed {
        return Err(Fault::upstream(
            "provider returned JSON when SSE was requested",
        ));
    }
    Ok(if effort == Some("persistent") && selected.is_chatgpt() {
        "accepted the input for Subwake local Persistent mode (no hosted clock)"
    } else if effort.is_some() {
        "accepted the reasoning effort parameter and produced the marker"
    } else if key == "streaming" {
        "received a completed SSE response with the marker"
    } else {
        "received the marker from the model"
    })
}

async fn tool_roundtrip(client: &reqwest::Client, selected: &RegistryReply) -> Result<()> {
    const TOOL: &str = "subwake_echo_probe";
    let nonce = format!("CALL-{}", &id()[..10]);
    let receipt = format!("RESULT-{}", &id()[..10]);
    let tools = [Definition {
        name: TOOL.into(),
        description: "Synthetic compatibility probe with no side effects".into(),
        parameters: json!({"type":"object","properties":{"value":{"type":"string"}},"required":["value"],"additionalProperties":false}),
    }];
    let input = user(
        format!(
            "Call {TOOL} once with value '{nonce}'. After receiving the tool result, output only the token from its result."
        ),
        vec![],
    );
    let first = ask(
        client,
        selected,
        std::slice::from_ref(&input),
        &HashMap::new(),
        &tools,
        None,
    )
    .await?;
    let [call] = first.calls.as_slice() else {
        return Err(Fault::upstream(
            "provider did not return exactly one probe call",
        ));
    };
    let parsed = serde_json::from_str::<Value>(&call.arguments).ok();
    if call.name != TOOL
        || parsed.as_ref().and_then(|params| params["value"].as_str()) != Some(&nonce)
    {
        return Err(Fault::upstream(
            "provider returned unexpected probe arguments",
        ));
    }
    let assistant = Item::Assistant {
        text: first.text,
        calls: first.calls.clone(),
        provider_items: first.provider_items,
    };
    let history = [
        input,
        assistant,
        Item::Tool {
            name: TOOL.into(),
            call_id: call.id.clone(),
            output: json!({"token":receipt}),
        },
    ];
    let second = ask(client, selected, &history, &HashMap::new(), &tools, None).await?;
    if second.text.trim() != receipt || !second.calls.is_empty() {
        return Err(Fault::upstream(
            "provider did not consume the probe tool result",
        ));
    }
    Ok(())
}

fn user(text: String, files: Vec<String>) -> Item {
    Item::User {
        text,
        files,
        injected_prefix: None,
    }
}

async fn ask(
    client: &reqwest::Client,
    selected: &RegistryReply,
    history: &[Item],
    files: &HashMap<String, ContextFile>,
    tools: &[Definition],
    effort: Option<&str>,
) -> Result<Reply> {
    provider::generate(client,selected,Prompt{
        effort,service_tier:None,cache_key:None,turn_id:None,instructions:"This is an isolated Subwake compatibility probe. Follow the request precisely.",history,files,tools,
    },|_|async{Ok(())}).await
}
