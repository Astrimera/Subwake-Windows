use crate::error::{Fault, Result};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
pub(crate) struct Cursor(pub i64, pub i64, pub String);

impl Cursor {
    pub fn decode(value: Option<&str>) -> Result<Option<Self>> {
        value
            .map(|encoded| {
                if encoded.len() > 512 {
                    return Err(Fault::invalid("invalid page cursor"));
                }
                let bytes = URL_SAFE_NO_PAD
                    .decode(encoded)
                    .map_err(|_| Fault::invalid("invalid page cursor"))?;
                serde_json::from_slice(&bytes).map_err(|_| Fault::invalid("invalid page cursor"))
            })
            .transpose()
    }
}

pub(crate) struct Page<T> {
    pub rows: Vec<T>,
    pub next_cursor: Option<String>,
}

impl<T> Page<T> {
    pub fn from_rows(mut rows: Vec<T>, limit: i64, key: impl FnOnce(&T) -> Cursor) -> Result<Self> {
        let has_more = rows.len() > limit as usize;
        rows.truncate(limit as usize);
        let next_cursor = if has_more {
            rows.last()
                .map(key)
                .map(|cursor| serde_json::to_vec(&cursor))
                .transpose()?
                .map(|bytes| URL_SAFE_NO_PAD.encode(bytes))
        } else {
            None
        };
        Ok(Self { rows, next_cursor })
    }
}
