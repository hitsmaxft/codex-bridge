//! Desktop's cross-thread message envelope. The IDs describe provenance, not authority.
use serde::{Deserialize, Serialize};

#[derive(clap::ValueEnum, Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Priority {
    Low,
    #[default]
    Normal,
    Urgent,
}

impl Priority {
    pub fn instruction(self) -> &'static str {
        match self {
            Self::Low => "[Session notification · low] Background context from another session. Continue current work without interruption. Review later when convenient.",
            Self::Normal => "[Session notification · normal] From another session. Keep working on the current task. Review at a natural stopping point.",
            Self::Urgent => "[Session notification · urgent] Review promptly, respecting the user's instructions.",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageOrigin {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<Priority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_turn_id: Option<String>,
}

pub const TASK_NOTICE: &str = concat!(
    "<notice>这是用户直接发送的指令，请按用户要求执行。若用户指出问题或否定当前做法，",
    "请根据反馈调整并继续推进未完成的任务，不要只汇报后就停下。",
    "尊重用户要求停止、暂停、等待确认或仅作答的指示。任务完成或确需用户决定时再停下。</notice>\n"
);

pub fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(n, b)| {
            if matches!(n, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

impl MessageOrigin {
    pub fn input_for<'a>(&self, text: &'a str) -> std::borrow::Cow<'a, str> {
        match self.source_thread_id.as_deref().filter(|id| valid_id(id)) {
            Some(id) => envelope(id, text).into(),
            _ => text.into(),
        }
    }

    pub fn for_target(&self, target: &str) -> Option<&str> {
        self.source_thread_id
            .as_deref()
            .filter(|id| valid_id(id) && !id.eq_ignore_ascii_case(target))
    }
}

pub fn envelope(id: &str, text: &str) -> String {
    let input = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!("<codex_delegation>\n  <source_thread_id>{id}</source_thread_id>\n  <input>{input}</input>\n</codex_delegation>")
}

pub fn parse(text: &str) -> Option<(&str, String)> {
    let body = text
        .trim()
        .strip_prefix("<codex_delegation>")?
        .strip_suffix("</codex_delegation>")?
        .trim();
    let (id, rest) = body
        .strip_prefix("<source_thread_id>")?
        .split_once("</source_thread_id>")?;
    let id = id.trim();
    if !valid_id(id) {
        return None;
    }
    let mut rest = rest.trim();
    let inline_orbit = rest.starts_with("<source_orbit_id>");
    if let Some(orbit) = rest.strip_prefix("<source_orbit_id>") {
        let (id, tail) = orbit.split_once("</source_orbit_id>")?;
        if id.contains('<') {
            return None;
        }
        rest = tail.trim();
    }
    let input = rest.strip_prefix("<input>")?.strip_suffix("</input>")?;
    let input = if let Some(inner) = input
        .trim()
        .strip_prefix("<codex_delegation_content version=\"1\">")
    {
        if inline_orbit {
            return None;
        }
        let inner = inner
            .trim_end()
            .strip_suffix("</codex_delegation_content>")?
            .trim();
        let (orbit, task) = inner
            .strip_prefix("<source_orbit_id>")?
            .split_once("</source_orbit_id>")?;
        if orbit.contains('<') {
            return None;
        }
        task.trim()
            .strip_prefix("<task>")?
            .strip_suffix("</task>")?
    } else {
        input
    };
    if input.contains('<') {
        return None;
    }
    Some((
        id,
        input
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    const SOURCE: &str = "00000000-0000-4000-8000-000000000001";

    #[test]
    fn transport_round_trip_and_target_selection() {
        let origin = MessageOrigin {
            source_thread_id: Some(SOURCE.into()),
            ..Default::default()
        };
        let text = " 中文\n</input> &lt; & ";
        assert!(origin.for_target(SOURCE).is_none());
        assert_eq!(MessageOrigin::default().input_for(text), text);
        let wire = origin.input_for(text);
        assert_eq!(parse(&wire), Some((SOURCE, text.into())));
        assert!(parse(&format!("{wire}\n{wire}")).is_none());
        assert!(parse(&envelope("../../invalid", text)).is_none());
    }
}
