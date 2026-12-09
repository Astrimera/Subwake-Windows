use crate::store::secret_history::scrub_inline_secrets;

const LINE_BYTES: usize = 64 * 1024;
const OMITTED: &[u8] = b"[REDACTED]\n";

/// Keep one parser per pipe; a read boundary must never split the credential detector.
#[derive(Default)]
pub(crate) struct LogRedactor {
    pending: Vec<u8>,
    oversized: bool,
    private_key: bool,
}

impl LogRedactor {
    pub(crate) fn push(&mut self, data: &[u8], out: &mut Vec<u8>) {
        for part in data.split_inclusive(|c| *c == b'\n' || *c == b'\r') {
            if !self.oversized {
                if self.pending.len() + part.len() > LINE_BYTES {
                    self.oversized = true;
                    self.pending.clear();
                } else {
                    self.pending.extend_from_slice(part);
                }
            }
            if part.last().is_some_and(|c| *c == b'\n' || *c == b'\r') {
                self.flush(out);
            }
        }
    }

    // Interactive programs often wait for stdin after displaying a prompt without a newline.
    pub(crate) fn flush_prompt(&mut self, out: &mut Vec<u8>) {
        if !self.private_key
            && !self.oversized
            && self.pending.len() < 512
            && [b": ", b"? ", b"> "]
                .iter()
                .any(|ending| self.pending.ends_with(*ending))
            && !contains_credential_label(
                &String::from_utf8_lossy(&self.pending).to_ascii_lowercase(),
            )
        {
            self.flush(out);
        }
    }

    pub(crate) fn flush(&mut self, out: &mut Vec<u8>) {
        if self.oversized {
            out.extend_from_slice(b"[overlong diagnostic line omitted]\n");
        } else if !self.pending.is_empty() {
            let line = String::from_utf8_lossy(&self.pending);
            let lower = line.to_ascii_lowercase();
            if lower.contains("-----begin") && lower.contains("private key-----") {
                self.private_key = true;
            }
            if self.private_key || contains_credential_label(&lower) {
                out.extend_from_slice(OMITTED);
            } else if let Some(clean) = scrub_inline_secrets(&line) {
                out.extend_from_slice(clean.as_bytes());
            } else {
                out.extend_from_slice(line.as_bytes());
            }
            if lower.contains("-----end") && lower.contains("private key-----") {
                self.private_key = false;
            }
        }
        self.pending.clear();
        self.oversized = false;
    }
}

fn contains_credential_label(lower: &str) -> bool {
    [
        "password",
        "passwd",
        "secret",
        "api_key",
        "api-key",
        "apikey",
        "token",
        "authorization",
        "cookie",
        "bearer ",
        "private_key",
    ]
    .iter()
    .any(|label| lower.contains(label))
}

pub(crate) fn sanitized(raw: &[u8]) -> Vec<u8> {
    let mut redactor = LogRedactor::default();
    let mut out = Vec::new();
    redactor.push(raw, &mut out);
    redactor.flush(&mut out);
    out
}
