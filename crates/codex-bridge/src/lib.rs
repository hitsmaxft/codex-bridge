use std::env;
use std::path::PathBuf;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

mod app_server_schema;
pub mod delegation;
mod host_executor;
mod sessions;
mod write_backend;

pub use app_server_schema::APP_SERVER_SCHEMA_VERSION;

pub use host_executor::{
    HostExecFailure, HostExecPolicyConfig, HostExecPolicySummary, HostExecResult, HostExecutor,
    DEFAULT_HOST_EXEC_TIMEOUT_SECONDS, HOST_EXEC_OUTPUT_LIMIT_BYTES, HOST_EXEC_POLICY_ENV,
    MAX_HOST_EXEC_TIMEOUT_SECONDS,
};
pub use sessions::{
    default_codex_home, MessagePage, MessageReadProfile, ProjectKind, ProjectSummary,
    ProjectThreadSummary, RolloutOrdinalRepair, SessionStore, ThreadActivity, ThreadMessage,
    ThreadProjectIndex, ThreadSnapshot, ThreadSummary, ThreadToolCall, TokenUsageWindows,
    CHATS_PROJECT_PATH, CODEX_HOME_ENV,
};
pub use write_backend::{
    AppServerRuntimeInfo, BackendFailure, BackendSuccess, CodexCliBackend, NativeQueueReceipt,
    StartedTurnReceipt, ThreadWriterState, APP_SERVER_SOCKET_ENV, CODEX_BIN_ENV,
};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalMode {
    AutoReview,
    FullAccess,
}

impl ApprovalMode {
    pub fn settings(self, thread_id: &str) -> serde_json::Value {
        let (profile, policy, reviewer) = match self {
            Self::AutoReview => (":workspace", "on-request", "auto_review"),
            Self::FullAccess => (":danger-full-access", "never", "user"),
        };
        serde_json::json!({"threadId": thread_id, "permissions": profile,
            "approvalPolicy": policy, "approvalsReviewer": reviewer})
    }

    pub fn from_settings(value: &serde_json::Value) -> Option<Self> {
        let profile = value.pointer("/activePermissionProfile/id")?.as_str()?;
        match (profile, value["approvalPolicy"].as_str()?, value["approvalsReviewer"].as_str()?) {
            (":workspace", "on-request", "auto_review" | "guardian_subagent") => Some(Self::AutoReview),
            (":danger-full-access", "never", _) => Some(Self::FullAccess),
            _ => None,
        }
    }
}

pub const PROTOCOL_VERSION: u32 = 44;
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct PinLayout {
    pub hide_pinned: bool,
    pub show_projects: bool,
    pub show_scheduled: bool,
    pub show_priority: bool,
    pub show_unread: bool,
    pub pinned_projects: Vec<PathBuf>,
}

pub const SOCKET_ENV: &str = "CODEX_BRIDGE_SOCKET";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "command", rename_all = "snake_case")]
pub enum Request {
    TokenUsageWindows,
    ThreadUsage {
        thread_id: String,
        #[serde(default)]
        from: Option<String>,
        #[serde(default)]
        to: Option<String>,
        #[serde(default)]
        offset: u32,
        #[serde(default = "default_thread_usage_limit")]
        limit: u32,
    },
    WeeklyUsageHistory,
    Ls {
        limit: u32,
        include_archived: bool,
    },
    Projects {
        include_archived: bool,
    },
    ProjectCreate {
        path: PathBuf,
        name: Option<String>,
    },
    ProjectThreads {
        project_path: PathBuf,
        include_archived: bool,
        offset: u32,
        limit: u32,
    },
    Messages {
        thread_id: String,
        before: Option<u32>,
        limit: u32,
    },
    SubagentMessages {
        thread_id: String,
        before: Option<u32>,
        limit: u32,
    },
    ClientPerformance {
        samples: Vec<ClientPerformanceSample>,
    },
    TurnMessages {
        thread_id: String,
        turn_id: String,
    },
    MessageContent {
        thread_id: String,
        message_index: u32,
        content_index: u32,
        content_end: Option<u32>,
    },
    ToolContent {
        thread_id: String,
        message_index: u32,
        tool_index: u32,
    },
    ToolGroupSummarize {
        thread_id: String,
        message_index: u32,
    },
    ThreadActivity {
        thread_id: String,
    },
    ThreadWatch {
        thread_id: String,
    },
    ThreadWriterRelease {
        thread_id: String,
    },
    ThreadWriterAcquire {
        thread_id: String,
    },
    ComposerStatus {
        thread_id: String,
    },
    ThreadGoalGet {
        thread_id: String,
    },
    ThreadGoalClear {
        thread_id: String,
    },
    ThreadGoalSet {
        thread_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        objective: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<String>,
    },
    ComposerOptions,
    SkillsList {
        thread_id: String,
    },
    ThreadCompact {
        thread_id: String,
    },
    ThreadCreate {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_path: Option<PathBuf>,
        worktree: bool,
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
    },
    ThreadCreateStart {
        project_path: PathBuf,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
    },
    ThreadCreateStatus {
        job_id: String,
    },
    ThreadFork {
        thread_id: String,
        last_turn_id: String,
        worktree: bool,
    },
    ThreadForkStart {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        worktree: Option<bool>,
        thread_id: String,
        last_turn_id: String,
    },
    ThreadForkStatus {
        job_id: String,
    },
    TemporaryThreadCreate {
        thread_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_turn_id: Option<String>,
    },
    TemporaryTurnStart {
        thread_id: String,
        text: String,
        submission_id: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<ComposerAttachment>,
    },
    TemporaryTurnInterrupt {
        thread_id: String,
        turn_id: String,
    },
    ThreadApprovalMode {
        thread_id: String,
        mode: Option<ApprovalMode>,
    },
    ThreadSettingsUpdate {
        thread_id: String,
        model: String,
        effort: String,
    },
    ThreadCwdUpdate {
        thread_id: String,
        cwd: PathBuf,
    },
    ThreadRename {
        thread_id: String,
        name: String,
    },
    ThreadArchive {
        thread_id: String,
    },
    ThreadRepairOrdinals {
        thread_id: String,
    },
    ManagedAppServerRestart,
    ThreadPins,
    ThreadPriority,
    ThreadMarkRead { thread_id: String, revision: String },
    ProjectPin { project_path: PathBuf, pinned: bool },
    PinLayoutSet { layout: PinLayout },
    ThreadPin {
        thread_id: String,
        pinned: bool,
    },
    WorkspaceDiff {
        thread_id: String,
    },
    Select {
        thread_id: String,
    },
    Current,
    Status,
    Show {
        thread_id: Option<String>,
        last: Option<u32>,
    },
    Tail,
    Send {
        #[serde(flatten)]
        origin: delegation::MessageOrigin,
        thread_id: Option<String>,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        submission_id: Option<String>,
        #[serde(default)]
        ensure_delivery: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<ComposerAttachment>,
    },
    InterruptedTurnEdit {
        thread_id: String,
    },
    InterruptedTurnRetry {
        thread_id: String,
        turn_id: String,
        text: String,
        submission_id: String,
    },
    PromptRerun {
        thread_id: String,
        turn_id: String,
        text: String,
        submission_id: String,
    },
    ThreadLastError {
        thread_id: String,
    },
    Steer {
        #[serde(default)]
        keep_task: bool,
        #[serde(flatten)]
        origin: delegation::MessageOrigin,
        thread_id: Option<String>,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        submission_id: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<ComposerAttachment>,
    },
    AsyncQuestions {
        thread_id: String,
    },
    AsyncQuestionDismiss {
        thread_id: String,
        item_id: String,
    },
    AsyncQuestionReply {
        thread_id: String,
        item_id: String,
        turn_id: String,
        answers: Vec<String>,
        mode: String,
    },
    AudioTranscribe {
        thread_id: String,
        audio: RealtimeAudioChunk,
    },
    AudioBackendSelect {
        backend: String,
    },
    Scroll {
        direction: Option<ScrollDirection>,
        pixels: Option<i64>,
        target: Option<String>,
        message_id: Option<String>,
    },
    Pending,
    PendingMessages {
        thread_id: Option<String>,
    },
    UnifiedStatus,
    UnifiedTasks,
    UnifiedOpen {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workdir: Option<PathBuf>,
    },
    UnifiedEnable {
        enabled: bool,
    },
    UnifiedInbox {
        thread_id: String,
        #[serde(default)]
        limit: u32,
    },
    UnifiedNotify {
        thread_id: String,
        reason: String,
        message: String,
    },
    UnifiedReply {
        thread_id: String,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        update_id: Option<i64>,
    },
    PendingMessageDelete {
        id: String,
        thread_id: String,
        #[serde(default)]
        discard: bool,
    },
    DraftSave {
        thread_id: String,
        submission_id: String,
        text: String,
        #[serde(default)]
        attachments: Vec<ComposerAttachment>,
    },
    DraftSend { thread_id: String, id: String },
    PendingMessagesMerge {
        id: String,
        thread_id: String,
    },
    PendingMessageStart {
        id: String,
        thread_id: String,
    },
    Approve {
        id: u64,
    },
    Decline {
        id: u64,
    },
    Interrupt {
        thread_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    HostExec {
        thread_id: Option<String>,
        argv: Vec<String>,
        timeout_seconds: Option<u64>,
    },
    AppServerRpc {
        method: String,
        params: serde_json::Value,
    },
}

fn default_thread_usage_limit() -> u32 {
    100
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ComposerAttachment {
    UploadedImage {
        id: String,
    },
    Image {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    Audio {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    PastedText {
        id: String,
        text: String,
    },
    File {
        id: String,
        name: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RealtimeAudioChunk {
    pub data: String,
    pub sample_rate: u32,
    pub num_channels: u16,
    pub samples_per_channel: u32,
}

impl Request {
    pub fn name(&self) -> &'static str {
        match self {
            Self::TokenUsageWindows => "token_usage_windows",
            Self::ThreadUsage { .. } => "thread_usage",
            Self::WeeklyUsageHistory => "weekly_usage_history",
            Self::Ls { .. } => "ls",
            Self::Projects { .. } => "projects",
            Self::ProjectCreate { .. } => "project_create",
            Self::ProjectThreads { .. } => "project_threads",
            Self::Messages { .. } => "messages",
            Self::SubagentMessages { .. } => "subagent_messages",
            Self::ClientPerformance { .. } => "client_performance",
            Self::TurnMessages { .. } => "turn_messages",
            Self::MessageContent { .. } => "message_content",
            Self::ToolContent { .. } => "tool_content",
            Self::ToolGroupSummarize { .. } => "tool_group_summarize",
            Self::ThreadActivity { .. } => "thread_activity",
            Self::ThreadWatch { .. } => "thread_watch",
            Self::ThreadWriterRelease { .. } => "thread_writer_release",
            Self::ThreadWriterAcquire { .. } => "thread_writer_acquire",
            Self::ComposerStatus { .. } => "composer_status",
            Self::ThreadGoalGet { .. } => "thread_goal_get",
            Self::ThreadGoalClear { .. } => "thread_goal_clear",
            Self::ThreadGoalSet { .. } => "thread_goal_set",
            Self::ComposerOptions => "composer_options",
            Self::SkillsList { .. } => "skills_list",
            Self::ThreadCompact { .. } => "thread_compact",
            Self::ThreadCreate { .. } => "thread_create",
            Self::ThreadCreateStart { .. } => "thread_create_start",
            Self::ThreadCreateStatus { .. } => "thread_create_status",
            Self::ThreadFork { .. } => "thread_fork",
            Self::ThreadForkStart { .. } => "thread_fork_start",
            Self::ThreadForkStatus { .. } => "thread_fork_status",
            Self::TemporaryThreadCreate { .. } => "temporary_thread_create",
            Self::TemporaryTurnStart { .. } => "temporary_turn_start",
            Self::TemporaryTurnInterrupt { .. } => "temporary_turn_interrupt",
            Self::ThreadApprovalMode { .. } => "thread_approval_mode",
            Self::ThreadSettingsUpdate { .. } => "thread_settings_update",
            Self::ThreadCwdUpdate { .. } => "thread_cwd_update",
            Self::ThreadRename { .. } => "thread_rename",
            Self::ThreadArchive { .. } => "thread_archive",
            Self::ThreadRepairOrdinals { .. } => "thread_repair_ordinals",
            Self::ManagedAppServerRestart => "managed_app_server_restart",
            Self::PinLayoutSet { .. } => "pin_layout_set",
            Self::ThreadMarkRead { .. } => "thread_mark_read",
            Self::ProjectPin { .. } => "project_pin",
            Self::ThreadPriority => "thread_priority",
            Self::ThreadPins => "thread_pins",
            Self::ThreadPin { .. } => "thread_pin",
            Self::WorkspaceDiff { .. } => "workspace_diff",
            Self::Select { .. } => "select",
            Self::Current => "current",
            Self::Status => "status",
            Self::Show { .. } => "show",
            Self::Tail => "tail",
            Self::Send { .. } => "send",
            Self::InterruptedTurnEdit { .. } => "interrupted_turn_edit",
            Self::InterruptedTurnRetry { .. } => "interrupted_turn_retry",
            Self::PromptRerun { .. } => "prompt_rerun",
            Self::ThreadLastError { .. } => "thread_last_error",
            Self::Steer { .. } => "steer",
            Self::AsyncQuestions { .. } => "async_questions",
            Self::AsyncQuestionDismiss { .. } => "async_question_dismiss",
            Self::AsyncQuestionReply { .. } => "async_question_reply",
            Self::AudioTranscribe { .. } => "audio_transcribe",
            Self::AudioBackendSelect { .. } => "audio_backend_select",
            Self::Scroll { .. } => "scroll",
            Self::Pending => "pending",
            Self::PendingMessages { .. } => "pending_messages",
            Self::UnifiedStatus => "unified_status",
            Self::UnifiedTasks => "unified_tasks",
            Self::UnifiedOpen { .. } => "unified_open",
            Self::UnifiedEnable { .. } => "unified_enable",
            Self::UnifiedInbox { .. } => "unified_inbox",
            Self::UnifiedNotify { .. } => "unified_notify",
            Self::UnifiedReply { .. } => "unified_reply",
            Self::PendingMessageDelete { .. } => "pending_message_delete",
            Self::DraftSave { .. } => "draft_save",
            Self::DraftSend { .. } => "draft_send",
            Self::PendingMessagesMerge { .. } => "pending_messages_merge",
            Self::PendingMessageStart { .. } => "pending_message_start",
            Self::Approve { .. } => "approve",
            Self::Decline { .. } => "decline",
            Self::Interrupt { .. } => "interrupt",
            Self::HostExec { .. } => "host_exec",
            Self::AppServerRpc { .. } => "app_server_rpc",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClientPerformanceSample {
    pub metric: String,
    pub count: u32,
    pub total_ms: u64,
    pub max_ms: u64,
    #[serde(default)]
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ScrollDirection {
    Up,
    Down,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Response {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorBody>,
}

impl Response {
    pub fn success(result: serde_json::Value) -> Self {
        Self {
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn error(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            result: None,
            error: Some(ErrorBody {
                code: code.into(),
                message: message.into(),
            }),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
}

pub fn default_socket_path() -> Result<PathBuf> {
    if let Some(path) = env::var_os(SOCKET_ENV).filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(path));
    }

    let home = env::var_os("HOME").context("HOME is not set; pass --socket explicitly")?;
    Ok(PathBuf::from(home)
        .join(".codex-bridge")
        .join("control.sock"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_uses_tagged_json_protocol() {
        let request = Request::Scroll {
            direction: Some(ScrollDirection::Down),
            pixels: None,
            target: None,
            message_id: None,
        };

        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["command"], "scroll");
        assert_eq!(json["direction"], "down");
    }

    #[test]
    fn managed_app_server_restart_is_a_typed_request() {
        let json = serde_json::to_value(Request::ManagedAppServerRestart).unwrap();
        assert_eq!(json["command"], "managed_app_server_restart");
    }

    #[test]
    fn interrupt_accepts_an_observed_turn_but_remains_backward_compatible() {
        let observed = serde_json::from_value::<Request>(serde_json::json!({
            "command": "interrupt",
            "thread_id": "thread-1",
            "turn_id": "turn-live"
        }))
        .unwrap();
        assert_eq!(
            observed,
            Request::Interrupt {
                thread_id: Some("thread-1".into()),
                turn_id: Some("turn-live".into()),
            }
        );

        let legacy = serde_json::from_value::<Request>(serde_json::json!({
            "command": "interrupt",
            "thread_id": "thread-1"
        }))
        .unwrap();
        assert_eq!(
            legacy,
            Request::Interrupt {
                thread_id: Some("thread-1".into()),
                turn_id: None,
            }
        );
    }

    #[test]
    fn error_response_omits_result() {
        let response = Response::error("not_implemented", "later");
        let json = serde_json::to_value(response).unwrap();

        assert_eq!(json["ok"], false);
        assert!(json.get("result").is_none());
        assert_eq!(json["error"]["code"], "not_implemented");
    }

    #[test]
    fn list_request_carries_a_bounded_query() {
        let request = Request::Ls {
            limit: 25,
            include_archived: true,
        };

        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["command"], "ls");
        assert_eq!(json["limit"], 25);
        assert_eq!(json["include_archived"], true);
    }

    #[test]
    fn web_index_and_message_requests_are_separately_pageable() {
        let projects = serde_json::to_value(Request::Projects {
            include_archived: false,
        })
        .unwrap();
        assert_eq!(projects["command"], "projects");

        let threads = serde_json::to_value(Request::ProjectThreads {
            project_path: PathBuf::from("/tmp/project"),
            include_archived: false,
            offset: 50,
            limit: 50,
        })
        .unwrap();
        assert_eq!(threads["command"], "project_threads");
        assert_eq!(threads["offset"], 50);

        let messages = serde_json::to_value(Request::Messages {
            thread_id: "thread-1".into(),
            before: Some(90),
            limit: 30,
        })
        .unwrap();
        assert_eq!(messages["command"], "messages");
        assert_eq!(messages["before"], 90);
        assert_eq!(messages["limit"], 30);

        let subagent_messages = serde_json::to_value(Request::SubagentMessages {
            thread_id: "agent-1".into(),
            before: None,
            limit: 30,
        })
        .unwrap();
        assert_eq!(subagent_messages["command"], "subagent_messages");
        assert_eq!(subagent_messages["thread_id"], "agent-1");

        let performance = serde_json::to_value(Request::ClientPerformance {
            samples: vec![ClientPerformanceSample {
                metric: "messages_visible".into(),
                count: 3,
                total_ms: 120,
                max_ms: 70,
                total_bytes: 4096,
            }],
        })
        .unwrap();
        assert_eq!(performance["command"], "client_performance");
        assert_eq!(performance["samples"][0]["count"], 3);

        let turn = serde_json::to_value(Request::TurnMessages {
            thread_id: "thread-1".into(),
            turn_id: "turn-1".into(),
        })
        .unwrap();
        assert_eq!(turn["command"], "turn_messages");
        assert_eq!(turn["turn_id"], "turn-1");

        let content = serde_json::to_value(Request::MessageContent {
            thread_id: "thread-1".into(),
            message_index: 12,
            content_index: 2,
            content_end: Some(8),
        })
        .unwrap();
        assert_eq!(content["command"], "message_content");
        assert_eq!(content["message_index"], 12);
        assert_eq!(content["content_end"], 8);

        let tool = serde_json::to_value(Request::ToolContent {
            thread_id: "thread-1".into(),
            message_index: 12,
            tool_index: 3,
        })
        .unwrap();
        assert_eq!(tool["command"], "tool_content");
        assert_eq!(tool["tool_index"], 3);

        let activity = serde_json::to_value(Request::ThreadActivity {
            thread_id: "thread-1".into(),
        })
        .unwrap();
        assert_eq!(activity["command"], "thread_activity");
        assert_eq!(activity["thread_id"], "thread-1");

        let composer = serde_json::to_value(Request::ComposerStatus {
            thread_id: "thread-1".into(),
        })
        .unwrap();
        assert_eq!(composer["command"], "composer_status");
        assert_eq!(composer["thread_id"], "thread-1");

        let goal = serde_json::to_value(Request::ThreadGoalSet {
            thread_id: "thread-1".into(),
            objective: Some("Ship the goal panel".into()),
            status: None,
        })
        .unwrap();
        assert_eq!(goal["command"], "thread_goal_set");
        assert_eq!(goal["objective"], "Ship the goal panel");
        assert!(goal.get("status").is_none());

        let create = serde_json::to_value(Request::ThreadCreate {
            project_path: Some(PathBuf::from("/tmp/project")),
            worktree: true,
            model: Some("gpt-test".into()),
            prompt: None,
        })
        .unwrap();
        assert_eq!(create["command"], "thread_create");
        assert_eq!(create["project_path"], "/tmp/project");
        assert_eq!(create["worktree"], true);
        assert_eq!(create["model"], "gpt-test");

        let chat = serde_json::to_value(Request::ThreadCreate {
            project_path: None,
            worktree: false,
            model: None,
            prompt: Some("Explain the release plan".into()),
        })
        .unwrap();
        assert!(chat.get("project_path").is_none());
        assert_eq!(chat["prompt"], "Explain the release plan");

        let create_start = serde_json::to_value(Request::ThreadCreateStart {
            project_path: PathBuf::from("/tmp/project"),
            model: None,
        })
        .unwrap();
        assert_eq!(create_start["command"], "thread_create_start");
        let create_status = serde_json::to_value(Request::ThreadCreateStatus {
            job_id: "job-1".into(),
        })
        .unwrap();
        assert_eq!(create_status["command"], "thread_create_status");

        let fork = serde_json::to_value(Request::ThreadFork {
            thread_id: "thread-1".into(),
            last_turn_id: "turn-7".into(),
            worktree: false,
        })
        .unwrap();
        assert_eq!(fork["command"], "thread_fork");
        assert_eq!(fork["last_turn_id"], "turn-7");
        assert_eq!(fork["worktree"], false);
        assert_eq!(
            serde_json::to_value(Request::ThreadForkStart {
                worktree: None,
                thread_id: "thread-1".into(),
                last_turn_id: "turn-7".into(),
            })
            .unwrap()["command"],
            "thread_fork_start"
        );
        assert_eq!(
            serde_json::to_value(Request::ThreadForkStatus {
                job_id: "job-1".into(),
            })
            .unwrap()["command"],
            "thread_fork_status"
        );

        let temporary = serde_json::to_value(Request::TemporaryThreadCreate {
            thread_id: "thread-1".into(),
            last_turn_id: Some("turn-7".into()),
        })
        .unwrap();
        assert_eq!(temporary["command"], "temporary_thread_create");
        assert_eq!(temporary["last_turn_id"], "turn-7");

        let temporary_turn = serde_json::to_value(Request::TemporaryTurnStart {
            thread_id: "temporary-1".into(),
            text: "Explain this".into(),
            submission_id: "submission-1".into(),
            attachments: Vec::new(),
        })
        .unwrap();
        assert_eq!(temporary_turn["command"], "temporary_turn_start");
        assert_eq!(temporary_turn["submission_id"], "submission-1");

        let settings = serde_json::to_value(Request::ThreadSettingsUpdate {
            thread_id: "thread-1".into(),
            model: "gpt-test".into(),
            effort: "high".into(),
        })
        .unwrap();
        assert_eq!(settings["command"], "thread_settings_update");
        assert_eq!(settings["model"], "gpt-test");
        assert_eq!(settings["effort"], "high");

        let archive = serde_json::to_value(Request::ThreadArchive {
            thread_id: "thread-1".into(),
        })
        .unwrap();
        assert_eq!(archive["command"], "thread_archive");

        let rename = serde_json::to_value(Request::ThreadRename {
            thread_id: "thread-1".into(),
            name: "New name".into(),
        })
        .unwrap();
        assert_eq!(rename["command"], "thread_rename");
        assert_eq!(rename["name"], "New name");

        let pins = serde_json::to_value(Request::ThreadPins).unwrap();
        assert_eq!(pins["command"], "thread_pins");

        let pin = serde_json::to_value(Request::ThreadPin {
            thread_id: "thread-1".into(),
            pinned: true,
        })
        .unwrap();
        assert_eq!(pin["command"], "thread_pin");
        assert_eq!(pin["thread_id"], "thread-1");
        assert_eq!(pin["pinned"], true);

        let diff = serde_json::to_value(Request::WorkspaceDiff {
            thread_id: "thread-1".into(),
        })
        .unwrap();
        assert_eq!(diff["command"], "workspace_diff");
    }

    #[test]
    fn write_requests_carry_optional_thread_targets() {
        let request = Request::Send {
            origin: Default::default(),
            thread_id: Some("thread-1".into()),
            text: "continue".into(),
            submission_id: Some("web-1".into()),
            ensure_delivery: false,
            attachments: Vec::new(),
        };

        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["command"], "send");
        assert_eq!(json["thread_id"], "thread-1");
        assert_eq!(json["text"], "continue");
        assert_eq!(json["submission_id"], "web-1");
    }

    #[test]
    fn audio_transcribe_uses_pcm_metadata() {
        let request = Request::AudioTranscribe {
            thread_id: "thread-1".into(),
            audio: RealtimeAudioChunk {
                data: "AAAAAA==".into(),
                sample_rate: 24_000,
                num_channels: 1,
                samples_per_channel: 2,
            },
        };

        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["command"], "audio_transcribe");
        assert_eq!(json["audio"]["sample_rate"], 24_000);
        assert_eq!(json["audio"]["num_channels"], 1);
    }

    #[test]
    fn audio_backend_selection_uses_typed_command() {
        let request = Request::AudioBackendSelect {
            backend: "whisper_cpp".into(),
        };
        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["command"], "audio_backend_select");
        assert_eq!(json["backend"], "whisper_cpp");
        assert_eq!(
            serde_json::from_value::<Request>(json).unwrap().name(),
            "audio_backend_select"
        );
    }

    #[test]
    fn host_exec_request_uses_an_argv_array_without_a_shell_string() {
        let request = Request::HostExec {
            thread_id: Some("thread-1".into()),
            argv: vec!["wlink".into(), "flash".into(), "firmware.bin".into()],
            timeout_seconds: Some(120),
        };

        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["command"], "host_exec");
        assert_eq!(json["argv"][0], "wlink");
        assert_eq!(json["timeout_seconds"], 120);
    }

    #[test]
    fn native_app_server_request_carries_method_and_params() {
        let request = Request::AppServerRpc {
            method: "thread/read".into(),
            params: serde_json::json!({"threadId": "thread-1"}),
        };
        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["command"], "app_server_rpc");
        assert_eq!(json["method"], "thread/read");
        assert_eq!(json["params"]["threadId"], "thread-1");
    }

    #[test]
    fn pending_message_delete_targets_one_thread_entry() {
        let request = Request::PendingMessageDelete {
            id: "bridge-1".into(),
            thread_id: "thread-1".into(),
            discard: false,
        };
        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["command"], "pending_message_delete");
        assert_eq!(json["id"], "bridge-1");
        assert_eq!(json["thread_id"], "thread-1");
    }

    #[test]
    fn pending_message_start_targets_one_thread_entry() {
        let request = Request::PendingMessageStart {
            id: "bridge-1".into(),
            thread_id: "thread-1".into(),
        };
        let json = serde_json::to_value(request).unwrap();
        assert_eq!(json["command"], "pending_message_start");
        assert_eq!(json["id"], "bridge-1");
        assert_eq!(json["thread_id"], "thread-1");
    }
}
