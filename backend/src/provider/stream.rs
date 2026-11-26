use crate::error::{Fault, Result};
use bytes::BytesMut;
use futures::{Stream, StreamExt};
use serde_json::Value;

const LIMIT: usize = 8 * 1024 * 1024;

pub enum Frame {
    Data(Value),
    Done,
}

pub fn frames(response: reqwest::Response) -> impl Stream<Item = Result<Frame>> {
    async_stream::try_stream! {
        let mut body = response.bytes_stream();
        let mut pending = BytesMut::new();
        let mut data = Vec::new();
        let mut received = 0usize;
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|error| {
                Fault::upstream_transport(if error.is_timeout() {
                    "upstream stream timed out"
                } else {
                    "upstream stream disconnected"
                })
            })?;
            received += chunk.len();
            if received > 2 * LIMIT {
                Err(Fault::upstream("upstream SSE body exceeded its size limit"))?;
            }
            if pending.len() + chunk.len() > LIMIT {
                Err(Fault::upstream("upstream SSE line exceeded its size limit"))?;
            }
            pending.extend_from_slice(&chunk);
            while let Some(end) = pending.iter().position(|byte| *byte == b'\n') {
                let line = pending.split_to(end + 1);
                let line = &line[..end];
                let line = line.strip_suffix(b"\r").unwrap_or(line);
                if line.is_empty() && !data.is_empty() {
                    yield decode(&data)?;
                    data.clear();
                } else if let Some(value) = line.strip_prefix(b"data:") {
                    let value = value.strip_prefix(b" ").unwrap_or(value);
                    if data.len() + value.len() + 1 > LIMIT {
                        Err(Fault::upstream("upstream SSE event exceeded its size limit"))?;
                    }
                    if !data.is_empty() { data.push(b'\n'); }
                    data.extend_from_slice(value);
                }
            }
        }
        // Some compatible providers close the stream without a trailing blank line.
        if let Some(line) = pending.strip_prefix(b"data:") {
            if !data.is_empty() { data.push(b'\n'); }
            data.extend_from_slice(line.strip_prefix(b" ").unwrap_or(line));
        }
        if !data.is_empty() { yield decode(&data)?; }
    }
}

fn decode(data: &[u8]) -> Result<Frame> {
    if data == b"[DONE]" {
        return Ok(Frame::Done);
    }
    serde_json::from_slice(data)
        .map(Frame::Data)
        .map_err(|_| Fault::upstream("invalid JSON from upstream SSE"))
}

pub async fn json_response(response: reqwest::Response) -> Result<Value> {
    let mut stream = response.bytes_stream();
    let mut data = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| {
            Fault::upstream_transport(if error.is_timeout() {
                "upstream response body timed out"
            } else {
                "upstream response disconnected"
            })
        })?;
        if data.len() + chunk.len() > LIMIT {
            return Err(Fault::upstream("upstream body is too large"));
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| Fault::upstream("upstream returned invalid JSON"))
}
