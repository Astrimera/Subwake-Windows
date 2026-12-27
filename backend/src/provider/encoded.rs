//! Encode a request once. HTTP retries share its immutable bytes. The socket
//! path can take a suffix of the very same array after checking its prefix.
//! Only item digests, never prompt contents, go into the connection pool.
use crate::error::{Fault, Result};
use bytes::Bytes;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::ops::Range;

pub(super) const MAX_BODY_BYTES: usize = 28 * 1024 * 1024;

pub(super) type Hash = [u8; 32];

#[derive(Default, Clone)]
pub(super) struct Prefix {
    pub instructions: Option<Hash>,
    pub tools: Option<Hash>,
    pub items: Vec<Hash>,
}

impl Prefix {
    pub fn extension_of(&self, before: &Prefix) -> bool {
        self.instructions == before.instructions
            && self.tools == before.tools
            && !before.items.is_empty()
            && self.items.len() > before.items.len()
            && self.items.starts_with(&before.items)
    }

    pub fn with_output(&self, items: &[Value]) -> Result<Self> {
        let mut next = self.clone();
        let mut buf = Vec::new();
        for item in items {
            buf.clear();
            serde_json::to_writer(&mut buf, item)?;
            next.items.push(Sha256::digest(&buf).into());
        }
        Ok(next)
    }
}

pub(super) struct Encoded {
    pub body: Bytes,
    pub prefix: Prefix,
    // Encoded key:value ranges, excluding the transport-specific envelope.
    fields: Vec<Range<usize>>,
    input: Option<Range<usize>>,
    item_starts: Vec<usize>,
    explicit_previous: bool,
}

impl Encoded {
    pub fn new(request: Value, index: bool) -> Result<Self> {
        let Value::Object(object) = request else {
            return Err(Fault::invalid("model input must be an object"));
        };
        let mut body = Vec::with_capacity(4096);
        let mut prefix = Prefix::default();
        let mut fields = Vec::new();
        let mut input = None;
        let mut item_starts = Vec::new();
        let explicit_previous = object.contains_key("previous_response_id");
        let history = if object.contains_key("input") {
            "input"
        } else if object.contains_key("contents") {
            "contents"
        } else {
            "messages"
        };
        // serde_json handles every key, string, number and nested value.
        // Consume one field/item at a time to release large image URLs early.
        body.push(b'{');
        for (i, (key, value)) in object.into_iter().enumerate() {
            if i != 0 {
                body.push(b',');
            }
            let start = body.len();
            serde_json::to_writer(&mut body, &key)?;
            body.push(b':');
            let at = body.len();
            match value {
                Value::Array(items) if index && key == history => {
                    body.push(b'[');
                    for (n, item) in items.into_iter().enumerate() {
                        if n != 0 {
                            body.push(b',');
                        }
                        let offset = body.len();
                        serde_json::to_writer(&mut body, &item)?;
                        check_size(body.len())?;
                        item_starts.push(offset);
                        prefix.items.push(Sha256::digest(&body[offset..]).into());
                    }
                    body.push(b']');
                    if key == "input" {
                        input = Some(at..body.len());
                    }
                }
                other => {
                    serde_json::to_writer(&mut body, &other)?;
                    check_size(body.len())?;
                    if index {
                        match key.as_str() {
                            "instructions" | "systemInstruction" | "system" => {
                                prefix.instructions = Some(Sha256::digest(&body[at..]).into())
                            }
                            "tools" => prefix.tools = Some(Sha256::digest(&body[at..]).into()),
                            _ => {}
                        }
                    }
                }
            }
            if !matches!(key.as_str(), "stream" | "type") {
                fields.push(start..body.len());
            }
        }
        body.push(b'}');
        check_size(body.len())?;
        Ok(Self {
            body: body.into(),
            prefix,
            fields,
            input,
            item_starts,
            explicit_previous,
        })
    }

    /// The original HTTP body stays intact even if a stale socket requires
    /// a full replay. Never infer a continuation from identical user text.
    pub fn create(&self, previous: Option<(&str, &Prefix)>) -> Result<(Vec<u8>, bool)> {
        let delta = previous.and_then(|(id, before)| {
            if self.explicit_previous || id.is_empty() || !self.prefix.extension_of(before) {
                return None;
            }
            let array = self.input.as_ref()?;
            let first = *self.item_starts.get(before.items.len())?;
            Some((id, array.start + 1..first))
        });
        let saved = delta.as_ref().map_or(0, |(_, range)| range.len());
        let mut frame = Vec::with_capacity(self.body.len() - saved + 128);
        frame.extend_from_slice(br#"{"type":"response.create""#);
        if let Some((id, _)) = &delta {
            frame.extend_from_slice(br#","previous_response_id":"#);
            serde_json::to_writer(&mut frame, id)?;
        }
        for field in &self.fields {
            frame.push(b',');
            if let Some((_, skip)) = &delta
                && field.contains(&skip.start)
            {
                frame.extend_from_slice(&self.body[field.start..skip.start]);
                frame.extend_from_slice(&self.body[skip.end..field.end]);
            } else {
                frame.extend_from_slice(&self.body[field.clone()]);
            }
        }
        frame.push(b'}');
        Ok((frame, delta.is_some()))
    }
}

fn check_size(size: usize) -> Result<()> {
    if size > MAX_BODY_BYTES {
        return Err(Fault::invalid(
            "model input exceeds Subwake transport limit",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn http_body_matches_serde_for_both_wires_with_and_without_indexing() -> Result<()> {
        for request in [
            json!({}),
            json!({"input":[],"tools":[],"instructions":""}),
            json!({"input":"string","type":"test","stream":false}),
            json!({"messages":[{"role":"user","content":"汉字\n\"\\\u{0000}[]🙃"}],"t":-1.25e-13}),
            json!({"input":[null,true,false,18446744073709551615u64,[],{},["\r\n,{}"]],"a\"b":123}),
            json!({"stream":true,"input":[{"content":[{"type":"input_image","image_url":"data:image/png;base64,abc="}]}]}),
        ] {
            for index in [false, true] {
                let wire = Encoded::new(request.clone(), index)?;
                assert_eq!(wire.body.as_ref(), serde_json::to_vec(&request)?);
                let mut expected = request.clone();
                expected.as_object_mut().unwrap().remove("stream");
                expected["type"] = json!("response.create");
                let (frame, delta) = wire.create(None)?;
                assert!(!delta);
                assert_eq!(serde_json::from_slice::<Value>(&frame)?, expected);
            }
        }
        assert!(check_size(MAX_BODY_BYTES).is_ok());
        assert!(check_size(MAX_BODY_BYTES + 1).is_err());
        Ok(())
    }

    #[test]
    fn native_prefix_includes_each_turn_and_system_content() -> Result<()> {
        for (system, history) in [("system", "messages"), ("systemInstruction", "contents")] {
            let request = json!({(system): "first", (history): [{"role": "user"}]});
            let first = Encoded::new(request.clone(), true)?;
            assert!(first.prefix.instructions.is_some());
            assert_eq!(first.prefix.items.len(), 1);
            let mut next = request;
            next[history].as_array_mut().unwrap().push(json!({"role":"model"}));
            assert!(Encoded::new(next.clone(), true)?.prefix.extension_of(&first.prefix));
            next[system] = json!("second");
            assert!(!Encoded::new(next, true)?.prefix.extension_of(&first.prefix));
        }
        Ok(())
    }

    #[test]
    fn only_a_strict_extension_can_drop_replayed_items_and_retry_is_lossless() -> Result<()> {
        let request = json!({
            "model":"fixture","tools":[{"name":"a"}],"instructions":"system",
            "stream":true,"input":[{"content":"问,]\n"},{"output":"答"}],
            "reasoning":{"effort":"medium"}
        });
        let first = Encoded::new(request.clone(), true)?;
        let answer = json!({"type":"function_call","arguments":"{\"i\":1}"});
        let before = first.prefix.with_output(std::slice::from_ref(&answer))?;
        let mut next = request;
        let tail =
            json!([{"type":"function_call_output","output":"ok"},{"role":"user","content":"继续"}]);
        next["input"].as_array_mut().unwrap().push(answer);
        next["input"]
            .as_array_mut()
            .unwrap()
            .extend(tail.as_array().unwrap().iter().cloned());
        let id = "resp_1\"☃";
        for key in [
            "same",
            "instructions",
            "tools",
            "history",
            "short",
            "exact",
            "explicit",
        ] {
            let mut r = next.clone();
            match key {
                "instructions" => r[key] = json!("system 2"),
                "tools" => r[key] = json!([]),
                "history" => r["input"][0] = json!({"content":"new"}),
                "short" => r["input"] = json!([]),
                "exact" => r["input"].as_array_mut().unwrap().truncate(3),
                "explicit" => r["previous_response_id"] = json!("already set"),
                _ => {}
            }
            let wire = Encoded::new(r.clone(), true)?;
            let (frame, delta) = wire.create(Some((id, &before)))?;
            assert_eq!(delta, key == "same");
            assert_eq!(wire.body.as_ref(), serde_json::to_vec(&r)?);
            let mut full = r.clone();
            full.as_object_mut().unwrap().remove("stream");
            full["type"] = json!("response.create");
            assert_eq!(
                serde_json::from_slice::<Value>(&wire.create(None)?.0)?,
                full
            );
            if delta {
                full["previous_response_id"] = json!(id);
                full["input"] = tail.clone();
            }
            assert_eq!(serde_json::from_slice::<Value>(&frame)?, full);
        }
        Ok(())
    }
}
