use super::{gemini, jsonl};
use crate::error::{Fault, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    #[default]
    Auto,
    PortableJson,
    CodexJsonl,
    ClaudeJsonl,
    OpencodeJson,
    GeminiSession,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    User,
    Assistant,
}

impl Role {
    pub fn from_name(role: Option<&str>) -> Option<Self> {
        match role? {
            "user" => Some(Self::User),
            "assistant" => Some(Self::Assistant),
            _ => None,
        }
    }
}

#[derive(Serialize)]
pub struct Turn {
    pub role: Role,
    pub text: String,
    pub timestamp: Option<Value>,
}

pub(super) fn transcript_timestamp(value: &Value) -> Option<Value> {
    (value.is_i64() || value.as_str().is_some_and(|s| s.len() <= 40)).then(|| value.clone())
}

pub struct Transcript {
    pub format: Format,
    pub title: String,
    pub source_id: Option<String>,
    pub turns: Vec<Turn>,
    pub skipped: usize,
}

impl Transcript {
    pub fn new(format: Format, title: Option<&str>, source_id: Option<&str>) -> Self {
        Self {
            format,
            title: title.unwrap_or("").into(),
            source_id: source_id.map(|value| value.chars().take(256).collect()),
            turns: vec![],
            skipped: 0,
        }
    }

    pub fn message(&mut self, role: Option<Role>, text: String, timestamp: &Value) {
        if let Some(role) = role
            && !text.trim().is_empty()
        {
            self.turns.push(Turn {
                role,
                text,
                timestamp: transcript_timestamp(timestamp),
            });
        } else {
            self.skipped += 1;
        }
    }

    fn finish(mut self) -> Result<Self> {
        if self.turns.is_empty() {
            return Err(Fault::invalid(
                "no user or assistant text was found in the transcript",
            ));
        }
        if self.turns.len() > 10_000
            || self.turns.iter().any(|turn| turn.text.len() > 512 * 1024)
            || self.turns.iter().map(|turn| turn.text.len()).sum::<usize>() > 16 * 1024 * 1024
        {
            return Err(Fault::invalid(
                "transcript exceeds the supported message or text size",
            ));
        }
        if self.title.trim().is_empty() {
            self.title = self
                .turns
                .iter()
                .find(|turn| turn.role == Role::User)
                .unwrap_or(&self.turns[0])
                .text
                .lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("Imported conversation")
                .into();
        }
        let title: String = self
            .title
            .trim()
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .take(256)
            .collect();
        self.title = title[..title.floor_char_boundary(256.min(title.len()))]
            .trim()
            .to_owned();
        if self.title.is_empty() {
            self.title = "Imported conversation".into();
        }
        Ok(self)
    }
}

pub fn parse(text: &str, requested: Format) -> Result<Transcript> {
    if !matches!(requested, Format::CodexJsonl | Format::ClaudeJsonl)
        && let Ok(root) = serde_json::from_str::<Value>(text)
        && root.is_object()
        && (root["messages"].is_array() || root["data"]["messages"].is_array())
    {
        return from_json(&root, requested)?.finish();
    }
    if matches!(requested, Format::PortableJson | Format::OpencodeJson) {
        return Err(Fault::invalid(
            "expected a JSON transcript with a messages array",
        ));
    }
    jsonl::parse(text, requested)?.finish()
}

fn from_json(root: &Value, requested: Format) -> Result<Transcript> {
    let root = if root["data"]["info"].is_object() {
        &root["data"]
    } else {
        root
    };
    let messages = root["messages"]
        .as_array()
        .ok_or_else(|| Fault::invalid("expected a transcript messages array"))?;
    if requested == Format::GeminiSession
        || (requested == Format::Auto
            && root["sessionId"].is_string()
            && (root["projectHash"].is_string()
                || messages.iter().any(|message| message["type"] == "gemini")))
    {
        return Ok(gemini::transcript(root, messages));
    }
    if requested == Format::OpencodeJson || (requested == Format::Auto && root["info"].is_object())
    {
        if !root["info"].is_object() {
            return Err(Fault::invalid("expected an OpenCode session export"));
        }
        let mut output = Transcript::new(
            Format::OpencodeJson,
            root["info"]["title"].as_str(),
            root["info"]["id"].as_str(),
        );
        for message in messages {
            let (role, content, timestamp) = if message["info"].is_object() {
                let info = &message["info"];
                (
                    info["role"].as_str(),
                    &message["parts"],
                    info["time"].get("created").unwrap_or(&info["createdAt"]),
                )
            } else {
                (
                    message["type"].as_str(),
                    message.get("text").unwrap_or(&message["content"]),
                    &message["time"]["created"],
                )
            };
            output.message(
                Role::from_name(role),
                text_blocks(content, false),
                timestamp,
            );
        }
        return Ok(output);
    }
    let mut output = Transcript::new(
        Format::PortableJson,
        root["title"].as_str(),
        root["id"].as_str(),
    );
    for message in messages {
        let content = message.get("text").unwrap_or(&message["content"]);
        output.message(
            Role::from_name(message["role"].as_str()),
            text_blocks(content, false),
            message.get("timestamp").unwrap_or(&message["created_at"]),
        );
    }
    Ok(output)
}

pub(super) fn text_blocks(content: &Value, untyped: bool) -> String {
    if let Some(text) = content.as_str() {
        return text.into();
    }
    let text_part = |part: &Value| -> Option<String> {
        if let Some(text) = part.as_str() {
            return Some(text.into());
        }
        if part["synthetic"] == true || part["ignored"] == true || part["thought"] == true {
            return None;
        }
        let carries_text = match part["type"].as_str() {
            Some("text" | "input_text" | "output_text") => true,
            None => untyped,
            _ => false,
        };
        carries_text
            .then(|| part["text"].as_str())
            .flatten()
            .map(str::to_owned)
    };
    if let Some(parts) = content.as_array() {
        parts
            .iter()
            .filter_map(text_part)
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        text_part(content).unwrap_or_default()
    }
}
