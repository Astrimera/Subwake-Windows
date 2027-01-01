//! Private routing hints for an existing Coordinator generation. Nothing here
//! chooses a recipient, approves a tool or sends a message.
mod context;
mod format;
#[cfg(test)]
mod tests;

pub(crate) use format::Delivery;

const PREFIX: &str = "[[qq:";
const KINDS: &[&str] = &["send", "skip", "question"];

pub(super) const INSTRUCTIONS: &str = "\
总控的每条有正文回复都要在本次生成时自己决定 QQ 投递方式。像熟悉用户的私人助理一样交流。\
先看这位用户最近在 QQ 收到的和即将收到的消息，再想这一次有什么新信息值得打断对方。\
以用户最新的要求为准。手机上没收到的桌面进度不能当成已经通知。\
send：新请求首次简短回应，能直接回答就给答案。首次说清具体做法、重要变化、需要介入的阻碍、\
用户要求的提醒和完整结果都值得发送。开场承诺或转交不等于已经讲过方案。即使仍在开发，\
第一次说清设计、取舍或影响也要发。长时间等待后，确有价值的新进展可以简短告知。\
skip：派工回执、重复承诺、过程日志、无变化的等待、仅改写上一条。\
刚发过消息又只有零碎补充时，留到下一次有实质变化再一起说。不要为了汇报而发消息。\
question：确实需要用户回答或拍板的问题，桌面也适用。ask_user 自带可回复的卡片，不要重复提问。\
例如已发‘我来安排’，随后‘已交给开发’选 skip；‘新对话用灯笼背景，聊天时淡化，烟花分层绽放，仍在开发’选 send。\
只比较相关任务。发送时直接说新内容，保持自然、简短，最终结论要让只看 QQ 的人也能读懂。\
不透露标记、选项、判断过程或收件人，不调用工具重复转发。";

pub(crate) const REMINDER: &str = "\
For each text reply, including commentary and worker updates, start with exactly one private header: \
[[qq:send]], [[qq:skip]] or [[qq:question]]. Unmarked replies stay local. The header is hidden.";

// Hold only a possible header. Never search arbitrary Markdown, quoted user
// content, tool arguments or code blocks for a tag.
enum Header<'a> {
    Partial,
    Plain,
    Tagged(Option<&'static str>, &'a str),
}

fn header(text: &str) -> Header<'_> {
    let s = text.trim_start();
    let Some(rest) = s.strip_prefix(PREFIX) else {
        return if PREFIX.starts_with(s) {
            Header::Partial
        } else {
            Header::Plain
        };
    };
    let Some((kind, body)) = rest.split_once("]]") else {
        return if rest.len() <= 24 && !rest.contains('\n') {
            Header::Partial
        } else {
            Header::Plain
        };
    };
    if kind.len() > 24
        || !kind
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
    {
        return Header::Plain;
    }
    // Hide unknown headers without granting delivery.
    Header::Tagged(
        KINDS.iter().copied().find(|k| k.eq_ignore_ascii_case(kind)),
        body,
    )
}

/// Both model paths use the same parser before displaying deltas and before
/// committing a reply. On retries, discard the previous attempt's partial tag.
#[derive(Default)]
pub(crate) struct Stream {
    pending: String,
    decided: bool,
    json: Option<format::BodyStream>,
}

impl Stream {
    pub(crate) fn new(structured: bool) -> Self {
        Self {
            json: structured.then(format::BodyStream::default),
            ..Self::default()
        }
    }

    pub(crate) fn push(&mut self, mut delta: String) -> Option<String> {
        if let Some(stream) = &mut self.json {
            if stream.started() || delta.trim_start().starts_with('{') {
                return stream.push(delta);
            }
            if delta.trim().is_empty() {
                self.pending.push_str(&delta);
                return None;
            }
            self.json = None;
            if !self.pending.is_empty() {
                self.pending.push_str(&delta);
                delta = std::mem::take(&mut self.pending);
            }
        }
        if self.decided {
            return Some(delta);
        }
        self.pending.push_str(&delta);
        let result = match header(&self.pending) {
            Header::Partial => return None,
            Header::Plain => std::mem::take(&mut self.pending),
            Header::Tagged(_, body) => {
                let body = body.trim_start();
                if body.is_empty() {
                    return None;
                }
                body.to_owned()
            }
        };
        self.pending.clear();
        self.decided = true;
        Some(result)
    }
}

pub(crate) fn extract(text: &mut String) -> Option<&'static str> {
    match header(text) {
        Header::Tagged(kind, body) => {
            *text = body.trim_start().to_owned();
            kind
        }
        Header::Partial if text.trim_start().starts_with(PREFIX) => {
            text.clear();
            None
        }
        _ => None,
    }
}

#[cfg(test)]
mod header_tests {
    use super::*;

    #[test]
    fn headers_never_flash_in_stream_or_survive_in_published_text() {
        for (text, expected, label) in [
            (" \n[[qq:send]]\n具体方案。", "具体方案。", Some("send")),
            ("[[qq:QUESTION]]改为 B？", "改为 B？", Some("question")),
            ("[[qq:plan]]收到", "收到", None),
            ("[[qq:skip]]", "", Some("skip")),
            ("[[qq:se", "", None),
            ("[SILENT] test", "[SILENT] test", None),
            ("[[qq-image:photo]]", "[[qq-image:photo]]", None),
            ("示例 [[qq:plan]]", "示例 [[qq:plan]]", None),
            ("[文档](file)", "[文档](file)", None),
        ] {
            let mut stream = Stream::default();
            let shown: String = text
                .chars()
                .filter_map(|ch| stream.push(ch.to_string()))
                .collect();
            assert_eq!(shown, expected);
            let mut stored = text.to_owned();
            assert_eq!(extract(&mut stored), label);
            assert_eq!(stored, expected);
        }
    }
}
