use crate::error::{Fault, Result};
use serde_json::Value;

pub(super) fn parse(source: &str) -> Result<Value> {
    if let Ok(value) = serde_json::from_str(source) {
        return Ok(value);
    }
    let mut bytes = source.as_bytes().to_vec();
    remove_comments(&mut bytes)?;
    remove_trailing_commas(&mut bytes);
    serde_json::from_slice(&bytes)
        .map_err(|_| Fault::invalid("invalid MCP JSON or JSONC configuration"))
}

fn remove_comments(bytes: &mut [u8]) -> Result<()> {
    let (mut index, mut in_string) = (0, false);
    while index < bytes.len() {
        match bytes[index] {
            b'\\' if in_string => {
                index += 2;
                continue;
            }
            b'"' => in_string = !in_string,
            b'/' if !in_string && bytes.get(index + 1) == Some(&b'/') => {
                let start = index;
                while index < bytes.len() && !matches!(bytes[index], b'\r' | b'\n') {
                    index += 1;
                }
                bytes[start..index].fill(b' ');
                continue;
            }
            b'/' if !in_string && bytes.get(index + 1) == Some(&b'*') => {
                let start = index;
                index += 2;
                while index + 1 < bytes.len() && &bytes[index..index + 2] != b"*/" {
                    index += 1;
                }
                if index + 1 >= bytes.len() {
                    return Err(Fault::invalid("unterminated MCP JSONC comment"));
                }
                index += 2;
                bytes[start..index].fill(b' ');
                continue;
            }
            _ => {}
        }
        index += 1;
    }
    Ok(())
}

fn remove_trailing_commas(bytes: &mut [u8]) {
    let (mut index, mut in_string) = (0, false);
    while index < bytes.len() {
        match bytes[index] {
            b'\\' if in_string => {
                index += 2;
                continue;
            }
            b'"' => in_string = !in_string,
            b',' if !in_string
                && bytes[index + 1..]
                    .iter()
                    .find(|byte| !byte.is_ascii_whitespace())
                    .is_some_and(|byte| matches!(byte, b'}' | b']')) =>
            {
                bytes[index] = b' ';
            }
            _ => {}
        }
        index += 1;
    }
}
