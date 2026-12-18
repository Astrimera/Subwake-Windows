//! Validate the shape and identity of a stored read receipt. Its ownership,
//! lifetime and association with a dispatch are checked by the caller.
use crate::types::digest;
use serde::Deserialize;
use serde_json::Value;

pub(super) struct Observation {
    pub(super) object: String,
    pub(super) digest: String,
    pub(super) version: Option<String>,
}

// Deserialize the original text directly. Mapping aliases to one field makes
// serde reject repeated keys as well as competing version declarations.
#[derive(Deserialize)]
struct Manifest {
    #[serde(alias = "commit", alias = "git_sha", alias = "revision")]
    version: String,
}

pub(super) fn version(text: &str) -> Option<String> {
    // Struct deserialization alone would also accept a positional JSON array.
    if !text.trim_start().starts_with('{') {
        return None;
    }
    let Manifest { version } = serde_json::from_str(text).ok()?;
    (version.len() <= 128
        && crate::store::secret_history::scrub_inline_secrets(&version).is_none()
        && version.as_bytes().first()?.is_ascii_alphanumeric()
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+')))
    .then_some(version)
}

fn sha(value: &Value) -> Option<String> {
    let s = value.as_str()?;
    (s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())).then(|| s.to_ascii_lowercase())
}

fn matching_id<'a>(requested: &'a Value, actual: &Value) -> Option<&'a str> {
    let s = requested.as_str()?;
    (actual.as_str()? == s && !s.trim().is_empty() && !s.chars().any(char::is_control)).then_some(s)
}

pub(super) fn observe(tool: &str, args: &Value, out: &Value) -> Option<Observation> {
    if out["ok"] != true
        || !out["error"].is_null()
        || !matches!(out["outcome_unknown"], Value::Null | Value::Bool(false))
    {
        return None;
    }
    match tool {
        "read_file" => {
            let path = matching_id(&args["path"], &out["path"])?;
            let lines = out["lines"].as_array()?;
            if out["limited"] != false
                || out["start_line"] != 1
                || args["start_line"].as_u64().unwrap_or(1) > 1
                || lines.len() as u64 != out["total_lines"].as_u64()?
                || lines.len() as u64 > args["line_count"].as_u64().unwrap_or(180).clamp(1, 800)
            {
                return None;
            }
            let lines = lines
                .iter()
                .map(Value::as_str)
                .collect::<Option<Vec<_>>>()?;
            if lines.iter().any(|line| line.contains('\n'))
                || lines.iter().map(|line| line.len()).sum::<usize>() > 64 * 1024
            {
                return None;
            }
            // read_text returns the file's raw SHA and normalized lines. The
            // latter do not preserve CRLF or the presence of a final newline.
            Some(Observation {
                object: path.to_owned(),
                digest: sha(&out["sha256"])?,
                version: version(&lines.join("\n")),
            })
        }
        "read_attachment" | "read_task_artifact" => {
            let file = &out["file"];
            let id = matching_id(&args["file_id"], &file["id"])?;
            if tool == "read_task_artifact" {
                matching_id(&args["task_id"], &out["task_id"])?;
            }
            let text = out["text"].as_str()?;
            if args["offset"].as_u64().unwrap_or(0) != 0
                || out["offset"] != 0
                || out.get("next_offset") != Some(&Value::Null)
                || file["bytes"].as_u64()? != text.len() as u64
                || text.len() as u64
                    > args["max_bytes"]
                        .as_u64()
                        .unwrap_or(12 * 1024)
                        .clamp(256, 32 * 1024)
            {
                return None;
            }
            let hash = sha(&file["sha256"])?;
            (digest(text.as_bytes()) == hash).then(|| Observation {
                object: id.to_owned(),
                digest: hash,
                version: version(text),
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_single_explicit_top_level_version_is_evidence() {
        for key in ["commit", "git_sha", "revision", "version"] {
            let text = json!({(key):"v1.2.3-rc_4+567", "nested":{"version":"other"}}).to_string();
            assert_eq!(version(&text).as_deref(), Some("v1.2.3-rc_4+567"));
        }
        for text in [
            r#"{"version":"a","version":"b"}"#,
            r#"{"version":"a","commit":"b"}"#,
            r#"{"version":"a","ve\u0072sion":"a"}"#,
            r#"{"nested":{"git_sha":"abc"}}"#,
            r#"{"version":"a\nother"}"#,
            r#"{"version":"<tag>"}"#,
            r#"{"version":true}"#,
            r#"{"version":""}"#,
            r#"{"version":"x"} trailing"#,
            r#"["abc"]"#,
            "commit: abc",
        ] {
            assert!(version(text).is_none(), "{text}");
        }
        assert!(version(&json!({"version":"x".repeat(129)}).to_string()).is_none());
    }

    #[test]
    fn workspace_reads_must_cover_the_whole_object() {
        let args = json!({"path":"meta.json"});
        let sha = digest(b"{\r\n\"commit\":\"abc\"\r\n}\r\n");
        let out = json!({
            "ok":true, "path":"meta.json", "limited":false, "start_line":1, "total_lines":3,
            "lines":["{",r#""commit":"abc""#,"}"],"sha256":sha,
        });
        let receipt = observe("read_file", &args, &out).unwrap();
        assert_eq!(receipt.object, "meta.json");
        assert_eq!(receipt.digest, sha);
        assert_eq!(receipt.version.as_deref(), Some("abc"));
        for (key, value) in [
            ("start_line", json!(2)),
            ("total_lines", json!(4)),
            ("limited", json!(true)),
            ("path", json!("other")),
            ("sha256", json!("g".repeat(64))),
            ("ok", json!(false)),
            ("outcome_unknown", json!(true)),
            ("lines", json!(["{", null, "}"])),
        ] {
            let mut partial = out.clone();
            partial[key] = value;
            assert!(observe("read_file", &args, &partial).is_none(), "{key}");
        }
        assert!(observe("run_command", &args, &out).is_none());
    }

    #[test]
    fn attachment_receipts_bind_bytes_and_object_identity() {
        let text = r#"{"revision":"r2","note":"检查"}"#;
        let args = json!({"task_id":"task", "file_id":"f"});
        let out = json!({
            "ok":true, "task_id":"task", "text":text, "offset":0, "next_offset":null,
            "file":{"id":"f", "bytes":text.len(), "sha256":digest(text.as_bytes())},
        });
        let receipt = observe("read_task_artifact", &args, &out).unwrap();
        assert_eq!(receipt.object, "f");
        assert_eq!(receipt.version.as_deref(), Some("r2"));
        assert!(observe("read_attachment", &json!({"file_id":"f"}), &out).is_some());
        for (key, value) in [
            ("task_id", json!("other")),
            ("offset", json!(1)),
            ("next_offset", json!(1)),
            ("text", json!(text.replace("r2", "r3"))),
            ("text", Value::Null),
        ] {
            let mut bad = out.clone();
            bad[key] = value;
            assert!(
                observe("read_task_artifact", &args, &bad).is_none(),
                "{key}"
            );
        }
        let mut bad = out.clone();
        bad["file"]["bytes"] = json!(text.chars().count());
        assert!(observe("read_attachment", &args, &bad).is_none());
        assert!(observe("read_attachment", &json!({"file_id":"other"}), &out).is_none());
    }
}
