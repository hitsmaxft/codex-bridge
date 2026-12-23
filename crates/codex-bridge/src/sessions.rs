use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, value::RawValue, Value};

pub const CODEX_HOME_ENV: &str = "CODEX_HOME";
const GIT_BRANCH_CACHE_TTL: Duration = Duration::from_secs(30);
const GIT_BRANCH_PARALLELISM: usize = 16;
const SUMMARY_CACHE_TTL: Duration = Duration::from_secs(3);
const USAGE_CACHE_TTL: Duration = Duration::from_secs(60);
const MESSAGE_CACHE_ENTRIES: usize = 10;
const BACKGROUND_COLD_WARM_MAX_BYTES: u64 = 16 * 1024 * 1024;

type GitBranchCache = Arc<Mutex<HashMap<PathBuf, (Instant, Option<String>)>>>;

#[derive(Debug, Clone)]
struct SummaryCache {
    refreshed_at: Instant,
    threads: Vec<ThreadSummary>,
}

#[derive(Debug, Clone)]
struct CachedMessages {
    modified: Option<SystemTime>,
    file_len: u64,
    processed_len: u64,
    file_identity: Option<(u64, u64)>,
    used_at: Instant,
    messages: Arc<Vec<ThreadMessage>>,
    seen_ids: HashSet<String>,
    tool_locations: HashMap<String, (usize, usize, usize)>,
    tool_records: HashMap<String, ToolRecordLocation>,
    pending_turn: PendingTurnMetadata,
    expected_ordinal: Option<u64>,
    ordinal_repair_required: bool,
    statistics: ThreadStatistics,
}

#[derive(Debug, Clone, Default)]
struct PendingTurnMetadata {
    agent_path: Option<String>,
    parent_prompts: Arc<Vec<Value>>,
    parent_turn_id: Option<String>,
    root_turn_id: Option<String>,
    message_start: usize,
    turn_id: Option<String>,
    usage: Option<Value>,
    usage_baseline: TokenUsageBreakdown,
}

#[derive(Debug, Clone, Default)]
struct ToolRecordLocation {
    output: Option<RecordLocation>,
}

#[derive(Deserialize)]
struct HistoryBase {
    thread_id: String,
    end_ordinal_exclusive: u64,
    end_byte_offset: Option<u64>,
}

fn history_base(path: &Path) -> Option<HistoryBase> {
    let mut header = Vec::new();
    BufReader::new(rollout_reader(path, 0).ok()?).take(4 * 1024 * 1024)
        .read_until(b'\n', &mut header).ok()?;
    #[derive(Deserialize)]
    struct Header {
        #[serde(rename = "type")]
        kind: String,
        payload: Meta,
    }
    #[derive(Deserialize)]
    struct Meta {
        history_base: Option<HistoryBase>,
    }
    let record: Header = serde_json::from_slice(&header).ok()?;
    if record.kind != "session_meta" {
        return None;
    }
    record.payload.history_base
}

#[derive(Debug, Clone)]
struct RecordLocation {
    source: Option<Arc<PathBuf>>,
    offset: u64,
    len: usize,
}

#[derive(Debug, Deserialize)]
struct RawRolloutRecord<'a> {
    timestamp: Option<&'a str>,
    ordinal: Option<u64>,
    #[serde(rename = "type")]
    record_type: &'a str,
    #[serde(borrow)]
    payload: Option<RawPayloadHeader<'a>>,
}

#[derive(Debug, Deserialize)]
struct RawPayloadHeader<'a> {
    #[serde(default, rename = "type")]
    payload_type: &'a str,
    namespace: Option<&'a str>,
    name: Option<&'a str>,
    call_id: Option<&'a str>,
    #[serde(borrow)]
    output: Option<&'a RawValue>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SubagentProgress {
    pub id: String,
    pub name: String,
    pub event_id: String,
    pub status: String,
    pub timestamp: String,
    pub tool: Option<String>,
    pub tool_running: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct DelegationActivity {
    is_child: Option<bool>,
    children: Vec<SubagentProgress>,
    last_tool: Option<(String, String, String)>,
    finished: Option<(String, String)>,
}

impl DelegationActivity {
    fn observe(&mut self, record: &Value) {
        let payload = &record["payload"];
        if record["type"] == "session_meta" {
            // A spawned rollout may include the parent's session_meta after its own.
            self.is_child.get_or_insert_with(|| {
                payload["agent_path"].is_string() || payload["source"].get("subagent").is_some()
            });
            return;
        }
        let Some(ts) = record["timestamp"].as_str() else {
            return;
        };
        match (record["type"].as_str(), payload["type"].as_str()) {
            (Some("event_msg"), Some("task_started")) => {
                self.children
                    .retain(|agent| !matches!(agent.status.as_str(), "completed" | "interrupted"));
                self.finished = None;
                self.last_tool = None;
            }
            (Some("event_msg"), Some(kind @ ("task_complete" | "turn_aborted"))) => {
                self.finished = Some((
                    if kind == "task_complete" {
                        "completed"
                    } else {
                        "interrupted"
                    }
                    .into(),
                    ts.into(),
                ));
            }
            (Some("event_msg"), Some("item_completed"))
                if payload["item"]["type"] == "SubAgentActivity" =>
            {
                let item = &payload["item"];
                let (Some(id), Some(event_id), Some(kind)) = (
                    item["agent_thread_id"].as_str(),
                    item["id"].as_str(),
                    item["kind"].as_str(),
                ) else {
                    return;
                };
                if !matches!(kind, "started" | "interacted" | "completed" | "interrupted") {
                    return;
                }
                let name = item["agent_path"]
                    .as_str()
                    .and_then(|s| s.rsplit('/').find(|p| !p.is_empty()))
                    .unwrap_or(id);
                let next = SubagentProgress {
                    id: id.into(),
                    name: name.into(),
                    event_id: event_id.into(),
                    status: kind.into(),
                    timestamp: ts.into(),
                    tool: None,
                    tool_running: false,
                };
                if let Some(existing) = self.children.iter_mut().find(|child| child.id == id) {
                    *existing = next;
                } else {
                    self.children.push(next);
                }
            }
            (Some("response_item"), Some("custom_tool_call" | "function_call"))
                if self.is_child == Some(true) =>
            {
                let (Some(name), Some(call_id)) =
                    (payload["name"].as_str(), payload["call_id"].as_str())
                else {
                    return;
                };
                let name = if name == "exec" {
                    payload["input"]
                        .as_str()
                        .and_then(|s| parse_wrapped_tool_calls("", "", s))
                        .and_then(|mut calls| calls.pop())
                        .map(|tool| {
                            if tool.name == "write_stdin"
                                && (tool.input["chars"].as_str() == Some("")
                                    || tool.input["request"]
                                        .as_str()
                                        .and_then(|s| js_string_field(s, "chars"))
                                        .as_deref()
                                        == Some(""))
                            {
                                "terminal_wait".into()
                            } else {
                                tool.name
                            }
                        })
                        .unwrap_or_else(|| name.into())
                } else {
                    name.into()
                };
                self.last_tool = Some((name, ts.into(), call_id.into()));
            }
            _ => {}
        }
    }
}

#[derive(Debug, Clone)]
struct CachedActivity {
    delegation: DelegationActivity,
    processed_len: u64,
    active_turn_id: Option<String>,
    active_turn_started_at_ms: Option<u64>,
    active_tools: Vec<(String, String)>,
    total_usage: Option<TokenUsageBreakdown>,
    turn_usage_baseline: TokenUsageBreakdown,
    model_context_window: Option<u64>,
    model: Option<String>,
    reasoning_effort: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SessionStore {
    codex_home: PathBuf,
    git_branch_cache: GitBranchCache,
    summary_cache: Arc<Mutex<Option<SummaryCache>>>,
    ephemeral_threads: Arc<Mutex<HashMap<String, ThreadSummary>>>,
    ephemeral_chat_threads: Arc<Mutex<HashSet<String>>>,
    cwd_overrides: Arc<Mutex<HashMap<String, PathBuf>>>,
    message_cache: Arc<Mutex<HashMap<PathBuf, CachedMessages>>>,
    message_load_locks: Arc<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>>,
    activity_cache: Arc<Mutex<HashMap<PathBuf, CachedActivity>>>,
    usage_cache: Arc<Mutex<Option<(Instant, TokenUsageWindows)>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadSummary {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub cwd: PathBuf,
    pub git_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    pub updated_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub archived: bool,
    pub rollout_path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadSnapshot {
    pub thread: ThreadSummary,
    pub messages: Vec<ThreadMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadMessage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools_completed_at: Option<u64>,
    #[serde(flatten)]
    pub origin: crate::delegation::MessageOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    pub content: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<ThreadToolCall>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ThreadToolCall {
    pub call_id: String,
    pub name: String,
    pub status: String,
    pub input: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
    #[serde(default)]
    pub has_image: bool,
}

impl ThreadToolCall {
    fn decoded_input(&self) -> Value {
        let mut value = self.input.clone();
        if let Some(encoded) = value.as_str() {
            value = serde_json::from_str(encoded).unwrap_or(value);
        }
        if let Some(encoded) = value.get("request").and_then(Value::as_str) {
            if let Ok(decoded) = serde_json::from_str(encoded) {
                value = decoded;
            }
        }
        value
    }

    pub fn activity_thread_ids(&self) -> Vec<String> {
        let input = self.decoded_input();
        if !matches!(self.name.as_str(), "wait" | "wait_agent") {
            return Vec::new();
        }
        let mut targets = input
            .get("receiverThreadIds")
            .or_else(|| input.get("receiver_thread_ids"))
            .or_else(|| input.pointer("/arguments/targets"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if targets.is_empty() {
            targets.extend(
                input
                    .get("agentsStates")
                    .or_else(|| input.get("agents_states"))
                    .and_then(Value::as_object)
                    .into_iter()
                    .flat_map(|states| states.keys().cloned()),
            );
        }
        targets.sort();
        targets.dedup();
        targets
    }

    pub fn activity_key(&self) -> Option<String> {
        match self.name.as_str() {
            "write_stdin" => {
                let input = self.decoded_input();
                let session = input
                    .get("session_id")
                    .or_else(|| input.pointer("/arguments/session_id"))
                    .map(Value::to_string)
                    .unwrap_or_else(|| "default".to_owned());
                Some(format!("write_stdin:{session}"))
            }
            "wait" | "wait_agent" => Some(format!("wait:{}", self.activity_thread_ids().join(","))),
            _ => None,
        }
    }

    pub fn activity_label(&self) -> Option<String> {
        if !matches!(self.name.as_str(), "wait" | "wait_agent") {
            return None;
        }
        let input = self.decoded_input();
        let mut labels = input
            .get("receiverAgents")
            .or_else(|| input.get("receiver_agents"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|agent| {
                agent
                    .get("agentNickname")
                    .or_else(|| agent.get("agent_nickname"))
                    .or_else(|| agent.get("agentRole"))
                    .or_else(|| agent.get("agent_role"))
                    .and_then(Value::as_str)
            })
            .filter(|label| !label.trim().is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if labels.is_empty() {
            labels.extend(
                input
                    .pointer("/arguments/targets")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter(|target| !target.trim().is_empty() && !target.contains('-'))
                    .map(str::to_owned),
            );
        }
        labels.sort();
        labels.dedup();
        (!labels.is_empty()).then(|| labels.join(", "))
    }

    pub fn activity_agents(&self) -> Vec<Value> {
        let input = self.decoded_input();
        let thread_ids = self.activity_thread_ids();
        let single_label = (thread_ids.len() == 1)
            .then(|| self.activity_label())
            .flatten();
        let receiver_agents = input
            .get("receiverAgents")
            .or_else(|| input.get("receiver_agents"))
            .and_then(Value::as_array);
        thread_ids
            .into_iter()
            .map(|thread_id| {
                let name = receiver_agents
                    .into_iter()
                    .flatten()
                    .find(|agent| {
                        agent
                            .get("threadId")
                            .or_else(|| agent.get("thread_id"))
                            .and_then(Value::as_str)
                            == Some(thread_id.as_str())
                    })
                    .and_then(|agent| {
                        agent
                            .get("agentNickname")
                            .or_else(|| agent.get("agent_nickname"))
                            .or_else(|| agent.get("agentRole"))
                            .or_else(|| agent.get("agent_role"))
                            .and_then(Value::as_str)
                    })
                    .filter(|name| !name.trim().is_empty())
                    .map(str::to_owned)
                    .or_else(|| single_label.clone())
                    .unwrap_or_else(|| "subagent".to_owned());
                json!({"thread_id": thread_id, "name": name})
            })
            .collect()
    }

    pub fn activity_sender_id(&self) -> Option<String> {
        let input = self.decoded_input();
        input
            .get("senderThreadId")
            .or_else(|| input.get("sender_thread_id"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    }
}

fn latest_tool_activity_positions(
    all_messages: &[ThreadMessage],
) -> HashMap<String, (usize, usize)> {
    let mut latest = HashMap::<String, (usize, usize)>::new();
    for (message_index, message) in all_messages.iter().enumerate() {
        for (tool_index, tool) in message.tools.iter().enumerate() {
            if let Some(key) = tool.activity_key() {
                latest.insert(key, (message_index, tool_index));
            }
        }
    }
    latest
}

fn retain_message_tool_activities(
    message: &mut ThreadMessage,
    message_index: usize,
    latest: &HashMap<String, (usize, usize)>,
) {
    let mut tool_index = 0;
    message.tools.retain(|tool| {
        let keep = tool
            .activity_key()
            .is_none_or(|key| latest.get(&key) == Some(&(message_index, tool_index)));
        tool_index += 1;
        keep
    });
}

fn retain_latest_tool_activities(
    all_messages: &[ThreadMessage],
    page_messages: &mut [ThreadMessage],
    page_start: usize,
) {
    let latest = latest_tool_activity_positions(all_messages);
    for (offset, message) in page_messages.iter_mut().enumerate() {
        retain_message_tool_activities(message, page_start + offset, &latest);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectSummary {
    pub path: PathBuf,
    pub name: String,
    pub kind: ProjectKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section_path: Option<PathBuf>,
    pub thread_count: usize,
    pub archived_count: usize,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProjectKind {
    Project,
    Chats,
    Section,
}

pub const CHATS_PROJECT_PATH: &str = "codex-bridge://chats";
const SECTION_PATH_PREFIX: &str = "codex-bridge://section/";
const PINNED_SECTION_ID: &str = "01984de2-8f74-7c91-a3b2-5c5e937cf318";

#[derive(Debug, Clone, Default)]
pub struct ThreadProjectIndex {
    projects: HashMap<String, IndexedProject>,
    thread_projects: HashMap<String, Option<String>>,
    thread_cwds: HashMap<String, PathBuf>,
    sections: Vec<(String, String)>,
    thread_sections: HashMap<String, String>,
    section_projects: HashMap<PathBuf, String>,
}

#[derive(Debug, Clone)]
struct IndexedProject {
    name: String,
    roots: Vec<PathBuf>,
    updated_at_ms: u64,
}

impl ThreadProjectIndex {
    pub fn from_app_server(projects: &Value, threads: &[Value]) -> Self {
        Self::from_app_server_with_sections(projects, &json!({"data": []}), threads)
    }

    pub fn from_app_server_with_sections(
        projects: &Value,
        sections: &Value,
        threads: &[Value],
    ) -> Self {
        let projects = projects
            .get("data")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|project| {
                let id = project.get("id")?.as_str()?.to_owned();
                let name = project
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("Project")
                    .to_owned();
                let roots = project
                    .get("roots")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|root| root.get("path").and_then(Value::as_str))
                    .map(PathBuf::from)
                    .collect::<Vec<_>>();
                let updated_at_ms = project
                    .get("recencyAt")
                    .and_then(Value::as_u64)
                    .or_else(|| project.get("updatedAt").and_then(Value::as_u64))
                    .unwrap_or(0)
                    .saturating_mul(1_000);
                (!roots.is_empty()).then_some((
                    id,
                    IndexedProject {
                        name,
                        roots,
                        updated_at_ms,
                    },
                ))
            })
            .collect();
        let thread_projects = threads
            .iter()
            .filter_map(|thread| {
                let id = thread.get("id")?.as_str()?.to_owned();
                if !thread.as_object()?.contains_key("projectId") {
                    return None;
                }
                let project_id = thread
                    .get("projectId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                Some((id, project_id))
            })
            .collect();
        let thread_cwds = threads
            .iter()
            .filter_map(|thread| {
                let cwd = thread.get("cwd")?.as_str()?;
                if !Path::new(cwd).is_absolute() {
                    return None;
                }
                Some((thread.get("id")?.as_str()?.to_owned(), PathBuf::from(cwd)))
            })
            .collect();
        let sections = sections
            .get("data")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|section| {
                let id = section.get("id")?.as_str()?;
                let name = section.get("name")?.as_str()?;
                (id != PINNED_SECTION_ID).then(|| (id.to_owned(), name.to_owned()))
            })
            .collect::<Vec<_>>();
        let thread_sections = threads
            .iter()
            .filter_map(|thread| {
                let id = thread.get("id")?.as_str()?;
                let section_id = thread.pointer("/section/id")?.as_str()?;
                sections
                    .iter()
                    .any(|(known, _)| known == section_id)
                    .then(|| (id.to_owned(), section_id.to_owned()))
            })
            .collect();
        Self {
            projects,
            thread_projects,
            thread_cwds,
            sections,
            thread_sections,
            section_projects: HashMap::new(),
        }
    }

    pub fn apply_desktop_state(&mut self, state: &Value) {
        let Some(local_projects) = state.get("local-projects").and_then(Value::as_object) else {
            return;
        };
        for (id, project) in local_projects {
            let roots = project
                .get("rootPaths")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(PathBuf::from)
                .collect::<Vec<_>>();
            if roots.is_empty() {
                continue;
            }
            self.projects.insert(
                id.clone(),
                IndexedProject {
                    name: project
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("Project")
                        .to_owned(),
                    roots,
                    updated_at_ms: project
                        .get("updatedAt")
                        .and_then(Value::as_u64)
                        .unwrap_or(0),
                },
            );
        }
        if let Some(assignments) = state
            .get("thread-project-assignments")
            .and_then(Value::as_object)
        {
            for (thread_id, assignment) in assignments {
                let Some(project_id) = assignment
                    .get("projectKind")
                    .and_then(Value::as_str)
                    .filter(|kind| *kind == "local")
                    .and_then(|_| assignment.get("projectId"))
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                if self.projects.contains_key(project_id) {
                    self.thread_projects
                        .insert(thread_id.clone(), Some(project_id.to_owned()));
                }
            }
        }
        let Some(accounts) = state
            .pointer("/electron-persisted-atom-state/sidebar-custom-sections-v3")
            .and_then(Value::as_object)
        else {
            return;
        };
        for account in accounts.values() {
            let Some(sections) = account.get("sections").and_then(Value::as_array) else {
                continue;
            };
            for section in sections {
                let Some(section_id) = section
                    .pointer("/hostSectionIds/local")
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                if !self.sections.iter().any(|(id, _)| id == section_id) {
                    continue;
                }
                for key in section
                    .get("itemKeys")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    if let Some(project_id) = key.strip_prefix("codex:project:") {
                        if let Some(project) = self.projects.get(project_id) {
                            for root in &project.roots {
                                self.section_projects
                                    .insert(root.clone(), section_id.to_owned());
                            }
                        }
                    } else if let Some(thread_id) = key.strip_prefix("codex:thread:local:") {
                        self.thread_sections
                            .insert(thread_id.to_owned(), section_id.to_owned());
                    }
                }
            }
        }
    }

    fn section_path_for_project(&self, project_path: &Path) -> Option<PathBuf> {
        let section_id = self.section_projects.get(project_path)?;
        Some(PathBuf::from(format!("{SECTION_PATH_PREFIX}{section_id}")))
    }

    pub fn thread_cwds(&self) -> &HashMap<String, PathBuf> {
        &self.thread_cwds
    }

    fn group_for_thread(&self, thread: &ThreadSummary) -> (PathBuf, String, ProjectKind) {
        if let Some(section_id) = self.thread_sections.get(&thread.id) {
            if let Some((_, name)) = self.sections.iter().find(|(id, _)| id == section_id) {
                return (
                    PathBuf::from(format!("{SECTION_PATH_PREFIX}{section_id}")),
                    name.clone(),
                    ProjectKind::Section,
                );
            }
        }
        if let Some(project_id) = self.thread_projects.get(&thread.id) {
            if let Some(project) = project_id
                .as_ref()
                .and_then(|project_id| self.projects.get(project_id))
            {
                let git_root = project_root_for_cwd(&thread.cwd);
                let moved_to_git_project = git_root.join(".git").exists()
                    && !project.roots.iter().any(|root| root == &git_root);
                if let Some(path) = matching_project_root(project, &thread.cwd).or_else(|| {
                    (!moved_to_git_project)
                        .then(|| project.roots.first().cloned())
                        .flatten()
                }) {
                    return (path, project.name.clone(), ProjectKind::Project);
                }
            }
        }
        if let Some((project, path)) = self
            .projects
            .values()
            .filter_map(|project| {
                matching_project_root(project, &thread.cwd).map(|path| (project, path))
            })
            .max_by_key(|(_, path)| path.as_os_str().len())
        {
            return (path, project.name.clone(), ProjectKind::Project);
        }
        if self.thread_projects.contains_key(&thread.id) {
            let root = project_root_for_cwd(&thread.cwd);
            if root.join(".git").exists() {
                return (root.clone(), project_name(&root), ProjectKind::Project);
            }
            return (
                PathBuf::from(CHATS_PROJECT_PATH),
                "Chats".to_owned(),
                ProjectKind::Chats,
            );
        }
        let path = project_root_for_cwd(&thread.cwd);
        let name = project_name(&path);
        (path, name, ProjectKind::Project)
    }

    pub fn group_path_for_thread(&self, thread: &ThreadSummary) -> PathBuf {
        self.group_for_thread(thread).0
    }
}

fn matching_project_root(project: &IndexedProject, cwd: &Path) -> Option<PathBuf> {
    let repository_root = project_root_for_cwd(cwd);
    let repository_identity = fs::canonicalize(&repository_root).unwrap_or(repository_root);
    project
        .roots
        .iter()
        .filter(|root| {
            cwd == root.as_path()
                || cwd.starts_with(root)
                || fs::canonicalize(project_root_for_cwd(root))
                    .is_ok_and(|root| root == repository_identity)
        })
        .max_by_key(|root| root.as_os_str().len())
        .cloned()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectThreadSummary {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub cwd: PathBuf,
    pub git_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    pub updated_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub archived: bool,
    #[serde(default)]
    pub compressed: bool,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MessagePage {
    pub messages: Vec<ThreadMessage>,
    #[serde(default)]
    pub leading_turn_users: Vec<(usize, ThreadMessage)>,
    pub start: usize,
    pub end: usize,
    pub total: usize,
    pub has_more: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageReadProfile {
    pub parent_prompts: Arc<Vec<Value>>,
    pub cache: &'static str,
    pub rollout_bytes: u64,
    pub ordinal_repair_required: bool,
    pub statistics: ThreadStatistics,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadStatistics {
    pub turns: u64,
    pub completed_turns: u64,
    pub cancelled_turns: u64,
    pub tool_calls: u64,
    pub total_duration_ms: u64,
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_write_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
    #[serde(default)]
    pub model_usage: BTreeMap<String, TokenUsageBreakdown>,
    #[serde(default)]
    pub model_effort_usage: BTreeMap<String, BTreeMap<String, TokenUsageBreakdown>>,
    #[serde(skip)]
    active_model: Option<String>,
    #[serde(skip)]
    active_effort: Option<String>,
    #[serde(skip)]
    response_usage_source: bool,
    #[serde(skip)]
    seen_response_ids: HashSet<String>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct TokenUsageBreakdown {
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_write_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct TokenUsageWindows {
    pub seven_days: TokenUsageBreakdown,
    pub thirty_days: TokenUsageBreakdown,
    pub updated_at: u64,
}

impl TokenUsageBreakdown {
    fn add(&mut self, other: Self) {
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.cached_input_tokens = self
            .cached_input_tokens
            .saturating_add(other.cached_input_tokens);
        self.cache_write_input_tokens = self
            .cache_write_input_tokens
            .saturating_add(other.cache_write_input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.reasoning_output_tokens = self
            .reasoning_output_tokens
            .saturating_add(other.reasoning_output_tokens);
    }
}

impl ThreadStatistics {
    fn record_response_usage(&mut self, response_id: Option<&str>, usage: TokenUsageBreakdown) {
        if let Some(id) = response_id {
            if !self.seen_response_ids.insert(id.to_owned()) {
                return;
            }
        }
        if !self.response_usage_source {
            self.response_usage_source = true;
            self.total_tokens = 0;
            self.input_tokens = 0;
            self.cached_input_tokens = 0;
            self.cache_write_input_tokens = 0;
            self.output_tokens = 0;
            self.reasoning_output_tokens = 0;
            self.model_usage.clear();
            self.model_effort_usage.clear();
        }
        let mut totals = TokenUsageBreakdown {
            total_tokens: self.total_tokens,
            input_tokens: self.input_tokens,
            cached_input_tokens: self.cached_input_tokens,
            cache_write_input_tokens: self.cache_write_input_tokens,
            output_tokens: self.output_tokens,
            reasoning_output_tokens: self.reasoning_output_tokens,
        };
        totals.add(usage);
        self.total_tokens = totals.total_tokens;
        self.input_tokens = totals.input_tokens;
        self.cached_input_tokens = totals.cached_input_tokens;
        self.cache_write_input_tokens = totals.cache_write_input_tokens;
        self.output_tokens = totals.output_tokens;
        self.reasoning_output_tokens = totals.reasoning_output_tokens;
        let model = self
            .active_model
            .clone()
            .unwrap_or_else(|| "unknown".to_owned());
        let effort = self
            .active_effort
            .clone()
            .unwrap_or_else(|| "unknown".to_owned());
        self.model_usage
            .entry(model.clone())
            .or_default()
            .add(usage);
        self.model_effort_usage
            .entry(model)
            .or_default()
            .entry(effort)
            .or_default()
            .add(usage);
    }

    fn record_token_usage(&mut self, current: TokenUsageBreakdown) {
        if self.response_usage_source {
            return;
        }
        let previous = TokenUsageBreakdown {
            total_tokens: self.total_tokens,
            input_tokens: self.input_tokens,
            cached_input_tokens: self.cached_input_tokens,
            cache_write_input_tokens: self.cache_write_input_tokens,
            output_tokens: self.output_tokens,
            reasoning_output_tokens: self.reasoning_output_tokens,
        };
        let delta = if current.total_tokens < previous.total_tokens {
            current
        } else {
            current.since(previous)
        };
        if delta.total_tokens > 0 {
            let model = self
                .active_model
                .clone()
                .unwrap_or_else(|| "unknown".to_owned());
            self.model_usage
                .entry(model.clone())
                .or_default()
                .add(delta);
            self.model_effort_usage
                .entry(model)
                .or_default()
                .entry(
                    self.active_effort
                        .clone()
                        .unwrap_or_else(|| "unknown".to_owned()),
                )
                .or_default()
                .add(delta);
        }
        self.total_tokens = current.total_tokens;
        self.input_tokens = current.input_tokens;
        self.cached_input_tokens = current.cached_input_tokens;
        self.cache_write_input_tokens = current.cache_write_input_tokens;
        self.output_tokens = current.output_tokens;
        self.reasoning_output_tokens = current.reasoning_output_tokens;
    }
}

impl TokenUsageBreakdown {
    fn from_rollout(value: &Value) -> Self {
        Self {
            total_tokens: value
                .get("total_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            input_tokens: value
                .get("input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            cached_input_tokens: value
                .get("cached_input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            cache_write_input_tokens: value
                .get("cache_write_input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            output_tokens: value
                .get("output_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            reasoning_output_tokens: value
                .get("reasoning_output_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        }
    }

    fn since(self, baseline: Self) -> Self {
        Self {
            total_tokens: self.total_tokens.saturating_sub(baseline.total_tokens),
            input_tokens: self.input_tokens.saturating_sub(baseline.input_tokens),
            cached_input_tokens: self
                .cached_input_tokens
                .saturating_sub(baseline.cached_input_tokens),
            cache_write_input_tokens: self
                .cache_write_input_tokens
                .saturating_sub(baseline.cache_write_input_tokens),
            output_tokens: self.output_tokens.saturating_sub(baseline.output_tokens),
            reasoning_output_tokens: self
                .reasoning_output_tokens
                .saturating_sub(baseline.reasoning_output_tokens),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RolloutOrdinalRepair {
    pub scanned_files: usize,
    pub repaired_files: usize,
    pub renumbered_records: usize,
    pub backups: Vec<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadActivity {
    #[serde(skip)]
    delegation: DelegationActivity,
    pub file_len: u64,
    pub updated_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_turn_id: Option<String>,
    #[serde(skip)]
    pub active_turn_started_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_token_usage: Option<TokenUsageBreakdown>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_token_usage: Option<TokenUsageBreakdown>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_context_window: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SessionIndexEntry {
    id: String,
    thread_name: String,
    updated_at: String,
}

pub fn default_codex_home() -> Result<PathBuf> {
    if let Some(path) = env::var_os(CODEX_HOME_ENV).filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(path));
    }

    let home = env::var_os("HOME").context("HOME is not set; pass --codex-home explicitly")?;
    Ok(PathBuf::from(home).join(".codex"))
}

impl SessionStore {
    pub fn new(codex_home: PathBuf) -> Self {
        Self {
            codex_home,
            git_branch_cache: Arc::new(Mutex::new(HashMap::new())),
            summary_cache: Arc::new(Mutex::new(None)),
            ephemeral_threads: Arc::new(Mutex::new(HashMap::new())),
            ephemeral_chat_threads: Arc::new(Mutex::new(HashSet::new())),
            cwd_overrides: Arc::new(Mutex::new(HashMap::new())),
            message_cache: Arc::new(Mutex::new(HashMap::new())),
            message_load_locks: Arc::new(Mutex::new(HashMap::new())),
            activity_cache: Arc::new(Mutex::new(HashMap::new())),
            usage_cache: Arc::new(Mutex::new(None)),
        }
    }

    pub fn home(&self) -> &Path {
        &self.codex_home
    }

    pub fn is_available(&self) -> bool {
        self.codex_home.join("sessions").is_dir()
    }

    pub fn token_usage_windows(&self) -> Result<TokenUsageWindows> {
        if let Ok(cache) = self.usage_cache.lock() {
            if let Some((at, usage)) = *cache {
                if at.elapsed() < USAGE_CACHE_TTL {
                    return Ok(usage);
                }
            }
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let usage = self.scan_token_usage_windows(now)?;
        if let Ok(mut cache) = self.usage_cache.lock() {
            *cache = Some((Instant::now(), usage));
        }
        Ok(usage)
    }

    pub fn thread_usage(
        &self,
        thread_id: &str,
        from: Option<&str>,
        to: Option<&str>,
        offset: u32,
        limit: u32,
    ) -> Result<Option<Value>> {
        let Some(thread) = self.find_thread(thread_id)? else {
            return Ok(None);
        };
        if thread.rollout_path.as_os_str().is_empty() {
            return Err(anyhow!("thread rollout is unavailable"));
        }
        let from_seconds = from.map(parse_usage_boundary).transpose()?;
        let to_seconds = to.map(parse_usage_boundary).transpose()?;
        if from_seconds
            .zip(to_seconds)
            .is_some_and(|(from, to)| from >= to)
        {
            return Err(anyhow!("--from must be earlier than --to"));
        }
        let mut current = TokenUsageBreakdown::default();
        let mut previous_legacy = TokenUsageBreakdown::default();
        let mut selected = TokenUsageBreakdown::default();
        let mut models: BTreeMap<String, BTreeMap<String, TokenUsageBreakdown>> = BTreeMap::new();
        let mut turns: HashMap<String, (String, String)> = HashMap::new();
        let mut active_turn = None::<String>;
        let mut records = Vec::new();
        let mut latest_at = None::<String>;
        let mut relevant = Vec::new();
        for line in BufReader::new(rollout_reader(&thread.rollout_path, 0)?).lines() {
            let line = line?;
            if !line.contains("\"token_usage_record\"")
                && !line.contains("\"token_count\"")
                && !line.contains("\"turn_context\"")
            {
                continue;
            }
            let Ok(record) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            relevant.push(record);
        }
        let has_response_records = relevant.iter().any(|record| {
            record.get("type").and_then(Value::as_str) == Some("token_usage_record")
                && record.pointer("/payload/thread_token_usage").is_some()
        });
        let mut seen_responses = HashSet::new();
        for record in relevant {
            if record.get("type").and_then(Value::as_str) == Some("turn_context") {
                let payload = &record["payload"];
                if let Some(id) = payload.get("turn_id").and_then(Value::as_str) {
                    active_turn = Some(id.to_owned());
                    turns.insert(
                        id.to_owned(),
                        (
                            payload
                                .get("model")
                                .and_then(Value::as_str)
                                .unwrap_or("unknown")
                                .to_owned(),
                            payload
                                .get("effort")
                                .and_then(Value::as_str)
                                .unwrap_or("unknown")
                                .to_owned(),
                        ),
                    );
                }
                continue;
            }
            let payload = &record["payload"];
            let record_type = record.get("type").and_then(Value::as_str);
            if has_response_records && record_type != Some("token_usage_record") {
                continue;
            }
            let cumulative = match record_type {
                Some("token_usage_record") => payload.get("thread_token_usage"),
                Some("event_msg")
                    if payload.get("type").and_then(Value::as_str) == Some("token_count") =>
                {
                    payload.pointer("/info/total_token_usage")
                }
                _ => None,
            };
            let Some(cumulative) = cumulative else {
                continue;
            };
            let Some(timestamp) = record.get("timestamp").and_then(Value::as_str) else {
                continue;
            };
            let Some(at) = rollout_timestamp_seconds(timestamp) else {
                continue;
            };
            if let Some(response_id) = payload.get("response_id").and_then(Value::as_str) {
                if !seen_responses.insert(response_id.to_owned()) {
                    continue;
                }
            }
            let delta = if record_type == Some("token_usage_record") {
                payload
                    .get("usage")
                    .map(TokenUsageBreakdown::from_rollout)
                    .unwrap_or_else(|| {
                        let next = TokenUsageBreakdown::from_rollout(cumulative);
                        let delta = if next.total_tokens < previous_legacy.total_tokens {
                            next
                        } else {
                            next.since(previous_legacy)
                        };
                        previous_legacy = next;
                        delta
                    })
            } else {
                let next = TokenUsageBreakdown::from_rollout(cumulative);
                let delta = if next.total_tokens < previous_legacy.total_tokens {
                    next
                } else {
                    next.since(previous_legacy)
                };
                previous_legacy = next;
                delta
            };
            current.add(delta);
            latest_at = Some(timestamp.to_owned());
            if delta.total_tokens == 0
                || from_seconds.is_some_and(|from| at < from)
                || to_seconds.is_some_and(|to| at >= to)
            {
                continue;
            }
            let turn_id = payload
                .get("turn_id")
                .and_then(Value::as_str)
                .or(active_turn.as_deref());
            let (model, effort) = turn_id
                .and_then(|id| turns.get(id))
                .cloned()
                .unwrap_or_else(|| ("unknown".to_owned(), "unknown".to_owned()));
            selected.add(delta);
            models
                .entry(model.clone())
                .or_default()
                .entry(effort.clone())
                .or_default()
                .add(delta);
            records.push(json!({
                "timestamp": timestamp,
                "turn_id": turn_id,
                "response_id": payload.get("response_id").and_then(Value::as_str),
                "model": model,
                "effort": effort,
                "usage": delta,
            }));
        }
        let total_records = records.len();
        let page = records
            .into_iter()
            .rev()
            .skip(offset as usize)
            .take(limit as usize)
            .collect::<Vec<_>>();
        Ok(Some(json!({
            "thread_id": thread_id,
            "from": from,
            "to": to,
            "range_semantics": "from inclusive, to exclusive",
            "current": current,
            "current_recorded_at": latest_at,
            "current_counter_scope": "thread_ledger",
            "current_counter_epoch": format!("{thread_id}:{}:v1", if has_response_records { "response_usage" } else { "legacy_token_count" }),
            "current_source": if has_response_records { "token_usage_record.usage" } else { "event_msg.token_count.total_token_usage" },
            "selected": selected,
            "model_effort_usage": models,
            "model_effort_attribution": "turn_context_or_unknown",
            "records": page,
            "records_total": total_records,
            "offset": offset,
            "limit": limit,
            "has_more": (offset as usize).saturating_add(limit as usize) < total_records,
        })))
    }

    fn scan_token_usage_windows(&self, now: u64) -> Result<TokenUsageWindows> {
        let seven_cutoff = now.saturating_sub(7 * 86_400);
        let thirty_cutoff = now.saturating_sub(30 * 86_400);
        let mut usage = TokenUsageWindows {
            updated_at: now,
            ..Default::default()
        };
        let mut files = Vec::new();
        collect_rollout_files(&self.codex_home.join("sessions"), false, &mut files)?;
        collect_rollout_files(&self.codex_home.join("archived_sessions"), true, &mut files)?;
        for (path, _) in files {
            if fs::metadata(&path)?
                .modified()?
                .duration_since(UNIX_EPOCH)
                .ok()
                .is_some_and(|modified| modified.as_secs() < thirty_cutoff)
            {
                continue;
            }
            let file = rollout_reader(&path, 0)?;
            let mut previous = TokenUsageBreakdown::default();
            for line in BufReader::new(file).lines() {
                let line = line?;
                if !line.contains("\"token_count\"") {
                    continue;
                }
                let Ok(record) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if record.get("type").and_then(Value::as_str) != Some("event_msg")
                    || record.pointer("/payload/type").and_then(Value::as_str)
                        != Some("token_count")
                {
                    continue;
                }
                let Some(total) = record.pointer("/payload/info/total_token_usage") else {
                    continue;
                };
                let current = TokenUsageBreakdown::from_rollout(total);
                let delta = if current.total_tokens < previous.total_tokens {
                    current
                } else {
                    current.since(previous)
                };
                previous = current;
                let Some(timestamp) = record
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .and_then(rollout_timestamp_seconds)
                else {
                    continue;
                };
                if timestamp >= thirty_cutoff && timestamp <= now {
                    usage.thirty_days.add(delta);
                    if timestamp >= seven_cutoff {
                        usage.seven_days.add(delta);
                    }
                }
            }
        }
        Ok(usage)
    }

    /// Validate and repair one session while its app-server writer is stopped by the caller.
    pub fn repair_thread_ordinals(&self, thread_id: &str) -> Result<RolloutOrdinalRepair> {
        let thread = self
            .find_thread(thread_id)?
            .with_context(|| format!("thread {thread_id} was not found"))?;
        if thread.rollout_path.as_os_str().is_empty() {
            return Ok(RolloutOrdinalRepair {
                scanned_files: 1,
                ..RolloutOrdinalRepair::default()
            });
        }
        let Some(mismatch) = first_ordinal_mismatch(&thread.rollout_path)? else {
            return Ok(RolloutOrdinalRepair {
                scanned_files: 1,
                ..RolloutOrdinalRepair::default()
            });
        };
        if compressed(&thread.rollout_path) {
            anyhow::bail!("Compressed history is read-only. Resume the thread before repairing it.");
        }
        let repaired = repair_rollout_ordinal_file(&thread.rollout_path, mismatch)?;
        self.invalidate_history_cache(&thread.rollout_path);
        Ok(RolloutOrdinalRepair {
            scanned_files: 1,
            repaired_files: 1,
            renumbered_records: repaired.renumbered_records,
            backups: vec![repaired.backup],
        })
    }

    pub fn invalidate_history_cache(&self, path: &Path) {
        self.invalidate_summary_cache();
        if let Ok(mut cache) = self.message_cache.lock() {
            cache.remove(path);
        }
        if let Ok(mut cache) = self.activity_cache.lock() {
            cache.remove(path);
        }
    }

    pub fn invalidate_summary_cache(&self) {
        if let Ok(mut cache) = self.summary_cache.lock() {
            *cache = None;
        }
    }

    pub fn register_ephemeral_thread(
        &self,
        id: String,
        cwd: PathBuf,
        title: Option<String>,
        updated_at_ms: u64,
        is_chat: bool,
    ) {
        if let Ok(mut threads) = self.ephemeral_threads.lock() {
            threads.insert(
                id.clone(),
                ThreadSummary {
                    id: id.clone(),
                    title,
                    cwd,
                    git_branch: None,
                    created_at: None,
                    updated_at_ms,
                    source: Some("app_server".to_owned()),
                    archived: false,
                    rollout_path: PathBuf::new(),
                },
            );
        }
        if is_chat {
            if let Ok(mut threads) = self.ephemeral_chat_threads.lock() {
                threads.insert(id);
            }
        }
    }

    pub fn rename_ephemeral_thread(&self, thread_id: &str, name: &str) {
        if let Ok(mut threads) = self.ephemeral_threads.lock() {
            if let Some(thread) = threads.get_mut(thread_id) {
                thread.title = Some(name.to_owned());
            }
        }
    }

    pub fn set_thread_cwd(&self, thread_id: &str, cwd: PathBuf) {
        if let Ok(mut overrides) = self.cwd_overrides.lock() {
            overrides.insert(thread_id.to_owned(), cwd.clone());
        }
        if let Ok(mut threads) = self.ephemeral_threads.lock() {
            if let Some(thread) = threads.get_mut(thread_id) {
                thread.cwd = cwd;
            }
        }
        if let Ok(mut chats) = self.ephemeral_chat_threads.lock() {
            chats.remove(thread_id);
        }
    }

    pub fn sync_thread_cwds(&self, index: &ThreadProjectIndex) {
        if let Ok(mut overrides) = self.cwd_overrides.lock() {
            overrides.extend(index.thread_cwds().clone());
        }
    }

    fn apply_cwd_overrides(&self, threads: &mut [ThreadSummary]) {
        if let Ok(overrides) = self.cwd_overrides.lock() {
            for thread in threads {
                if let Some(cwd) = overrides.get(&thread.id) {
                    thread.cwd = cwd.clone();
                    thread.git_branch = None;
                }
            }
        }
    }

    pub fn remove_ephemeral_thread(&self, thread_id: &str) {
        if let Ok(mut threads) = self.ephemeral_threads.lock() {
            threads.remove(thread_id);
        }
        if let Ok(mut threads) = self.ephemeral_chat_threads.lock() {
            threads.remove(thread_id);
        }
    }

    pub fn list_threads(&self, include_archived: bool) -> Result<Vec<ThreadSummary>> {
        let mut threads = self.cached_threads(include_archived)?;
        populate_git_branches(&mut threads, &self.git_branch_cache);
        Ok(threads)
    }

    pub fn list_threads_limited(
        &self,
        include_archived: bool,
        limit: usize,
    ) -> Result<(Vec<ThreadSummary>, usize)> {
        let mut threads = self.cached_threads(include_archived)?;
        let available = threads.len();
        threads.truncate(limit);
        populate_git_branches(&mut threads, &self.git_branch_cache);
        Ok((threads, available))
    }

    pub fn current_thread(&self) -> Result<Option<ThreadSummary>> {
        Ok(self.list_threads_limited(false, 1)?.0.into_iter().next())
    }

    pub fn find_thread(&self, thread_id: &str) -> Result<Option<ThreadSummary>> {
        // An exact lookup should not turn an expired list-cache TTL into a full
        // rollout rescan. Thread identity and rollout path are immutable here;
        // app-server cwd changes are overlaid below. Newly started threads are covered by the
        // ephemeral index. On a genuine miss, inspect only rollout filenames
        // matching this id instead of parsing every thread to rebuild the list.
        let mut thread = self.summary_cache.lock().ok().and_then(|cache| {
            cache
                .as_ref()?
                .threads
                .iter()
                .find(|thread| thread.id == thread_id)
                .cloned()
        });
        if thread.is_none() {
            thread = self
                .ephemeral_threads
                .lock()
                .ok()
                .and_then(|threads| threads.get(thread_id).cloned());
        }
        // A newly created thread has no rollout yet. Once the first turn writes
        // one, the cached/ephemeral summary must stop masking its messages.
        if thread
            .as_ref()
            .is_none_or(|summary| !summary.rollout_path.is_file() ||
                (compressed(&summary.rollout_path) && summary.rollout_path.with_extension("").is_file()))
        {
            if let Some(stored) = self.find_rollout_thread(thread_id, false)? {
                if let Ok(mut ephemeral) = self.ephemeral_threads.lock() {
                    ephemeral.remove(thread_id);
                }
                if let Ok(mut cache) = self.summary_cache.lock() {
                    if let Some(cache) = cache.as_mut() {
                        cache.threads.retain(|summary| summary.id != thread_id);
                        cache.threads.push(stored.clone());
                    }
                }
                thread = Some(stored);
            }
        }
        if thread.is_none() {
            // Preserve compatibility with imported or test rollouts whose
            // filename does not contain the thread id. Native Codex rollouts
            // use the id in the filename and stay on the targeted fast path.
            thread = self
                .cached_threads(true)?
                .into_iter()
                .find(|thread| thread.id == thread_id);
        }
        if let Some(thread) = &mut thread {
            self.apply_cwd_overrides(std::slice::from_mut(thread));
            populate_git_branches(std::slice::from_mut(thread), &self.git_branch_cache);
        }
        Ok(thread)
    }

    pub fn find_subagent_thread(&self, thread_id: &str) -> Result<Option<ThreadSummary>> {
        self.find_rollout_thread(thread_id, true)
    }

    fn find_rollout_thread(
        &self,
        thread_id: &str,
        require_subagent: bool,
    ) -> Result<Option<ThreadSummary>> {
        if thread_id.is_empty() || thread_id.len() > 256 {
            return Ok(None);
        }
        let titles = self.read_title_index()?;
        let mut files = Vec::new();
        collect_rollout_files(&self.codex_home.join("sessions"), false, &mut files)?;
        collect_rollout_files(&self.codex_home.join("archived_sessions"), true, &mut files)?;
        let mut found: Option<ThreadSummary> = None;
        let registry = std::cell::LazyCell::new(|| self.rollout_registry());
        for (path, archived) in files.into_iter().filter(|(path, _)| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.contains(thread_id))
        }) {
            if let Some(summary) =
                read_rollout_summary_mode(&path, archived, &titles, require_subagent)?
                    .filter(|summary| summary.id == thread_id)
            {
                if found.as_ref().is_none_or(|existing| {
                    prefer_rollout_summary(&summary, existing, registry.as_ref())
                }) {
                    found = Some(summary);
                }
            }
        }
        Ok(found)
    }

    pub fn composer_settings(&self, thread_id: &str) -> Result<(Option<String>, Option<String>)> {
        let Some(thread) = self.find_thread(thread_id)? else {
            return Ok((None, None));
        };
        if thread.rollout_path.as_os_str().is_empty() {
            return Ok((None, None));
        }
        let file = rollout_reader(&thread.rollout_path, 0)
            .with_context(|| format!("failed to open {}", thread.rollout_path.display()))?;
        let mut model = None;
        let mut effort = None;
        for line in BufReader::new(file).lines() {
            let Ok(line) = line else { continue };
            let Ok(record) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let Some(payload) = record.get("payload") else {
                continue;
            };
            if let Some(value) = payload.get("model").and_then(Value::as_str) {
                model = Some(value.to_owned());
            }
            if let Some(value) = payload.get("effort").and_then(Value::as_str) {
                effort = Some(value.to_owned());
            }
            if let Some(settings) = payload.get("thread_settings") {
                if let Some(value) = settings.get("model").and_then(Value::as_str) {
                    model = Some(value.to_owned());
                }
                if let Some(value) = settings.get("reasoning_effort").and_then(Value::as_str) {
                    effort = Some(value.to_owned());
                }
            }
        }
        Ok((model, effort))
    }

    pub fn list_projects(&self, include_archived: bool) -> Result<Vec<ProjectSummary>> {
        self.list_projects_with_index(include_archived, None)
    }

    pub fn list_projects_with_index(
        &self,
        include_archived: bool,
        project_index: Option<&ThreadProjectIndex>,
    ) -> Result<Vec<ProjectSummary>> {
        let threads = self.cached_threads(include_archived)?;
        let mut projects = HashMap::<PathBuf, ProjectSummary>::new();
        for thread in threads {
            let (path, name, kind) = self.group_for_thread(&thread, project_index);
            let section_path = (kind == ProjectKind::Project)
                .then(|| project_index.and_then(|index| index.section_path_for_project(&path)))
                .flatten();
            let entry = projects
                .entry(path.clone())
                .or_insert_with(|| ProjectSummary {
                    name,
                    path,
                    kind,
                    section_path,
                    thread_count: 0,
                    archived_count: 0,
                    updated_at_ms: 0,
                });
            entry.thread_count += 1;
            entry.archived_count += usize::from(thread.archived);
            entry.updated_at_ms = entry.updated_at_ms.max(thread.updated_at_ms);
        }
        if let Some(project_index) = project_index {
            for (id, name) in &project_index.sections {
                let path = PathBuf::from(format!("{SECTION_PATH_PREFIX}{id}"));
                projects
                    .entry(path.clone())
                    .or_insert_with(|| ProjectSummary {
                        name: name.clone(),
                        path,
                        kind: ProjectKind::Section,
                        section_path: None,
                        thread_count: 0,
                        archived_count: 0,
                        updated_at_ms: 0,
                    });
            }
            for project in project_index.projects.values() {
                for path in &project.roots {
                    let entry = projects
                        .entry(path.clone())
                        .or_insert_with(|| ProjectSummary {
                            name: project.name.clone(),
                            path: path.clone(),
                            kind: ProjectKind::Project,
                            section_path: project_index.section_path_for_project(path),
                            thread_count: 0,
                            archived_count: 0,
                            updated_at_ms: project.updated_at_ms,
                        });
                    entry.updated_at_ms = entry.updated_at_ms.max(project.updated_at_ms);
                    entry.section_path = project_index.section_path_for_project(path);
                }
            }
            projects
                .entry(PathBuf::from(CHATS_PROJECT_PATH))
                .or_insert_with(|| ProjectSummary {
                    name: "Chats".to_owned(),
                    path: PathBuf::from(CHATS_PROJECT_PATH),
                    kind: ProjectKind::Chats,
                    section_path: None,
                    thread_count: 0,
                    archived_count: 0,
                    updated_at_ms: 0,
                });
        }
        let mut projects = projects.into_values().collect::<Vec<_>>();
        projects.sort_by(|left, right| {
            right
                .updated_at_ms
                .cmp(&left.updated_at_ms)
                .then_with(|| left.path.cmp(&right.path))
        });
        Ok(projects)
    }

    pub fn list_project_threads(
        &self,
        project_path: &Path,
        include_archived: bool,
        offset: usize,
        limit: usize,
        pinned_thread_ids: &[String],
    ) -> Result<(Vec<ProjectThreadSummary>, usize)> {
        self.list_project_threads_with_index(
            project_path,
            include_archived,
            offset,
            limit,
            pinned_thread_ids,
            None,
        )
    }

    pub fn list_project_threads_with_index(
        &self,
        project_path: &Path,
        include_archived: bool,
        offset: usize,
        limit: usize,
        pinned_thread_ids: &[String],
        project_index: Option<&ThreadProjectIndex>,
    ) -> Result<(Vec<ProjectThreadSummary>, usize)> {
        let mut threads = self
            .cached_threads(include_archived)?
            .into_iter()
            .filter(|thread| self.group_for_thread(thread, project_index).0 == project_path)
            .collect::<Vec<_>>();
        let pinned_ranks = pinned_thread_ids
            .iter()
            .enumerate()
            .map(|(rank, id)| (id.as_str(), rank))
            .collect::<HashMap<_, _>>();
        threads.sort_by_key(|thread| {
            pinned_ranks
                .get(thread.id.as_str())
                .copied()
                .unwrap_or(usize::MAX)
        });
        let available = threads.len();
        if offset >= available {
            return Ok((Vec::new(), available));
        }
        let end = available.min(offset.saturating_add(limit));
        threads = threads[offset..end].to_vec();
        populate_git_branches(&mut threads, &self.git_branch_cache);
        Ok((
            threads
                .into_iter()
                .map(|thread| {
                    let pinned = pinned_ranks.contains_key(thread.id.as_str());
                    ProjectThreadSummary {
                        pinned,
                        ..ProjectThreadSummary::from(thread)
                    }
                })
                .collect(),
            available,
        ))
    }

    fn cached_threads(&self, include_archived: bool) -> Result<Vec<ThreadSummary>> {
        if let Ok(cache) = self.summary_cache.lock() {
            if let Some(cache) = cache.as_ref() {
                if cache.refreshed_at.elapsed() <= SUMMARY_CACHE_TTL {
                    let mut threads = self.merge_ephemeral_threads(filter_archived(
                        cache.threads.clone(),
                        include_archived,
                    ));
                    self.apply_cwd_overrides(&mut threads);
                    return Ok(threads);
                }
            }
        }

        let threads = self.scan_threads()?;
        if let Ok(mut cache) = self.summary_cache.lock() {
            *cache = Some(SummaryCache {
                refreshed_at: Instant::now(),
                threads: threads.clone(),
            });
        }
        let mut threads = self.merge_ephemeral_threads(filter_archived(threads, include_archived));
        self.apply_cwd_overrides(&mut threads);
        Ok(threads)
    }

    fn merge_ephemeral_threads(&self, mut threads: Vec<ThreadSummary>) -> Vec<ThreadSummary> {
        let existing = threads
            .iter()
            .map(|thread| thread.id.clone())
            .collect::<HashSet<_>>();
        if let Ok(ephemeral) = self.ephemeral_threads.lock() {
            threads.extend(
                ephemeral
                    .values()
                    .filter(|thread| !existing.contains(&thread.id))
                    .cloned(),
            );
        }
        threads.sort_by(|left, right| {
            right
                .updated_at_ms
                .cmp(&left.updated_at_ms)
                .then_with(|| right.id.cmp(&left.id))
        });
        threads
    }

    fn group_for_thread(
        &self,
        thread: &ThreadSummary,
        project_index: Option<&ThreadProjectIndex>,
    ) -> (PathBuf, String, ProjectKind) {
        if self
            .ephemeral_chat_threads
            .lock()
            .is_ok_and(|threads| threads.contains(&thread.id))
        {
            return (
                PathBuf::from(CHATS_PROJECT_PATH),
                "Chats".to_owned(),
                ProjectKind::Chats,
            );
        }
        project_index.map_or_else(
            || {
                let path = project_root_for_cwd(&thread.cwd);
                let name = project_name(&path);
                (path, name, ProjectKind::Project)
            },
            |index| index.group_for_thread(thread),
        )
    }

    // Capture the same opaque revision as thread/list before reading the page.
    // No receipt (older Codex, database busy, already read) means no write.
    pub fn unread_revision(&self, thread_id: &str) -> Option<(String, String)> {
        let db = self.rollout_registry()?;
        db.busy_timeout(Duration::ZERO).ok()?;
        db.query_row(
            "SELECT revision, last_published_turn FROM thread_read_receipts
             WHERE thread_id = ?1 AND first_unread_turn IS NOT NULL",
            [thread_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).ok()
    }

    fn rollout_registry(&self) -> Option<rusqlite::Connection> {
        rusqlite::Connection::open_with_flags(
            self.codex_home.join("state_5.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .ok()
    }

    fn scan_threads(&self) -> Result<Vec<ThreadSummary>> {
        let titles = self.read_title_index()?;
        let mut files = Vec::new();
        collect_rollout_files(&self.codex_home.join("sessions"), false, &mut files)?;
        collect_rollout_files(&self.codex_home.join("archived_sessions"), true, &mut files)?;

        let mut by_id = HashMap::<(String, bool), ThreadSummary>::new();
        let registry = std::cell::LazyCell::new(|| self.rollout_registry());
        for (path, archived) in files {
            let summary = match read_rollout_summary(&path, archived, &titles) {
                Ok(Some(summary)) => summary,
                Ok(None) => continue,
                Err(_) if compressed(&path) || !path.exists() => continue,
                Err(error) => return Err(error),
            };

            let key = (summary.id.clone(), summary.archived);
            match by_id.get(&key) {
                Some(existing)
                    if !prefer_rollout_summary(&summary, existing, registry.as_ref()) => {}
                _ => {
                    by_id.insert(key, summary);
                }
            }
        }

        let mut threads: Vec<_> = by_id.into_values().collect();
        threads.sort_by(|left, right| {
            right
                .updated_at_ms
                .cmp(&left.updated_at_ms)
                .then_with(|| right.id.cmp(&left.id))
        });
        Ok(threads)
    }

    pub fn read_thread(&self, thread_id: &str) -> Result<Option<ThreadSnapshot>> {
        let summary = self.find_thread(thread_id)?;
        let Some(summary) = summary else {
            return Ok(None);
        };
        let messages = if summary.rollout_path.as_os_str().is_empty() {
            Vec::new()
        } else {
            self.hydrated_messages_for_path(&summary.rollout_path)?
        };
        Ok(Some(ThreadSnapshot {
            thread: summary,
            messages,
        }))
    }

    pub fn read_message_page(
        &self,
        thread_id: &str,
        before: Option<usize>,
        limit: usize,
    ) -> Result<Option<(ThreadSummary, MessagePage)>> {
        Ok(self
            .read_message_page_profiled(thread_id, before, limit)?
            .map(|(thread, page, _)| (thread, page)))
    }

    pub fn read_message_page_profiled(
        &self,
        thread_id: &str,
        before: Option<usize>,
        limit: usize,
    ) -> Result<Option<(ThreadSummary, MessagePage, MessageReadProfile)>> {
        let Some(summary) = self.find_thread(thread_id)? else {
            return Ok(None);
        };
        self.read_message_page_for_summary(summary, before, limit)
            .map(Some)
    }

    pub fn read_subagent_message_page_profiled(
        &self,
        thread_id: &str,
        before: Option<usize>,
        limit: usize,
    ) -> Result<Option<(ThreadSummary, MessagePage, MessageReadProfile)>> {
        let Some(summary) = self.find_subagent_thread(thread_id)? else {
            return Ok(None);
        };
        self.read_message_page_for_summary(summary, before, limit)
            .map(Some)
    }

    fn read_message_page_for_summary(
        &self,
        summary: ThreadSummary,
        before: Option<usize>,
        limit: usize,
    ) -> Result<(ThreadSummary, MessagePage, MessageReadProfile)> {
        if summary.rollout_path.as_os_str().is_empty() {
            return Ok((
                summary,
                MessagePage {
                    messages: Vec::new(),
                    leading_turn_users: Vec::new(),
                    start: 0,
                    end: 0,
                    total: 0,
                    has_more: false,
                },
                MessageReadProfile {
                    cache: "empty",
                    parent_prompts: Arc::default(),
                    rollout_bytes: 0,
                    ordinal_repair_required: false,
                    statistics: ThreadStatistics::default(),
                },
            ));
        }
        let (messages, profile) = self.messages_for_path_profiled(&summary.rollout_path)?;
        let total = messages.len();
        let end = before.unwrap_or(total).min(total);
        let start = end.saturating_sub(limit);
        let mut page_messages = messages[start..end].to_vec();
        retain_latest_tool_activities(&messages, &mut page_messages, start);
        let leading_turn_users = if before.is_none() {
            messages
                .last()
                .and_then(|last| last.turn_id.as_deref())
                .map(|turn_id| {
                    messages[..start]
                        .iter()
                        .enumerate()
                        .rev()
                        .take_while(|(_, message)| message.turn_id.as_deref() == Some(turn_id))
                        .filter(|(_, message)| message.role == "user")
                        .map(|(index, message)| (index, message.clone()))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut leading_turn_users = leading_turn_users;
        leading_turn_users.reverse();
        Ok((
            summary,
            MessagePage {
                messages: page_messages,
                leading_turn_users,
                start,
                end,
                total,
                has_more: start > 0,
            },
            profile,
        ))
    }

    pub fn message_cache_mode(&self, thread_id: &str) -> Result<(&'static str, u64)> {
        let Some(summary) = self.find_thread(thread_id)? else {
            return Ok(("missing", 0));
        };
        if summary.rollout_path.as_os_str().is_empty() {
            return Ok(("empty", 0));
        }
        let metadata = fs::metadata(&summary.rollout_path)
            .with_context(|| format!("failed to inspect {}", summary.rollout_path.display()))?;
        let file_len = metadata.len();
        let modified = metadata.modified().ok();
        let identity = file_identity(&metadata);
        let mode = self
            .message_cache
            .lock()
            .ok()
            .and_then(|cache| {
                cache.get(&summary.rollout_path).map(|entry| {
                    if entry.modified == modified && entry.file_len == file_len {
                        "memory_hit"
                    } else if entry.file_identity == identity && file_len > entry.file_len {
                        "incremental"
                    } else {
                        "cold"
                    }
                })
            })
            .unwrap_or("cold");
        Ok((mode, file_len))
    }

    fn message_thread(&self, thread_id: &str) -> Result<Option<ThreadSummary>> {
        match self.find_thread(thread_id)? {
            Some(thread) => Ok(Some(thread)),
            None => self.find_subagent_thread(thread_id),
        }
    }

    pub fn read_message_content(
        &self,
        thread_id: &str,
        message_index: usize,
        content_index: usize,
        content_end: Option<usize>,
    ) -> Result<Option<Value>> {
        let Some(summary) = self.message_thread(thread_id)? else {
            return Ok(None);
        };
        if summary.rollout_path.as_os_str().is_empty() {
            return Ok(None);
        }
        let messages = self.messages_for_path(&summary.rollout_path)?;
        let Some(message) = messages.get(message_index) else {
            return Ok(None);
        };
        if let Some(end) = content_end {
            if content_index >= end || end > message.content.len() {
                return Ok(None);
            }
            return Ok(Some(Value::Array(
                message.content[content_index..end].to_vec(),
            )));
        }
        Ok(message.content.get(content_index).cloned())
    }

    pub fn read_turn_messages(
        &self,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<Option<Vec<(usize, ThreadMessage)>>> {
        let Some(summary) = self.find_thread(thread_id)? else {
            return Ok(None);
        };
        if summary.rollout_path.as_os_str().is_empty() {
            return Ok(Some(Vec::new()));
        }
        let messages = self.messages_for_path(&summary.rollout_path)?;
        let latest = latest_tool_activity_positions(&messages);
        let mut indexed = messages
            .iter()
            .enumerate()
            .filter(|(_, message)| message.turn_id.as_deref() == Some(turn_id))
            .map(|(index, message)| (index, message.clone()))
            .collect::<Vec<_>>();
        for (index, message) in &mut indexed {
            retain_message_tool_activities(message, *index, &latest);
        }
        Ok(Some(indexed))
    }

    pub fn read_message(
        &self,
        thread_id: &str,
        message_index: usize,
    ) -> Result<Option<ThreadMessage>> {
        let Some(summary) = self.message_thread(thread_id)? else {
            return Ok(None);
        };
        if summary.rollout_path.as_os_str().is_empty() {
            return Ok(None);
        }
        let messages = self.messages_for_path(&summary.rollout_path)?;
        let Some(mut message) = messages.get(message_index).cloned() else {
            return Ok(None);
        };
        self.hydrate_tool_outputs(&summary.rollout_path, std::slice::from_mut(&mut message))?;
        Ok(Some(message))
    }

    pub fn message_count(&self, thread_id: &str) -> Result<Option<usize>> {
        let Some(summary) = self.find_thread(thread_id)? else {
            return Ok(None);
        };
        if summary.rollout_path.as_os_str().is_empty() {
            return Ok(Some(0));
        }
        Ok(Some(self.messages_for_path(&summary.rollout_path)?.len()))
    }

    pub fn read_recent_messages(
        &self,
        thread_id: &str,
        limit: usize,
    ) -> Result<Option<(usize, Vec<ThreadMessage>)>> {
        let Some(summary) = self.find_thread(thread_id)? else {
            return Ok(None);
        };
        if summary.rollout_path.as_os_str().is_empty() {
            return Ok(Some((0, Vec::new())));
        }
        let messages = self.messages_for_path(&summary.rollout_path)?;
        let start = messages.len().saturating_sub(limit);
        Ok(Some((start, messages[start..].to_vec())))
    }

    pub fn warm_thread_messages(&self, thread_id: &str) -> Result<bool> {
        let Some(summary) = self.find_thread(thread_id)? else {
            return Ok(false);
        };
        if summary.rollout_path.as_os_str().is_empty() {
            return Ok(true);
        }
        let (mode, rollout_bytes) = self.message_cache_mode(thread_id)?;
        if mode == "cold" && rollout_bytes > BACKGROUND_COLD_WARM_MAX_BYTES {
            return Ok(false);
        }
        self.messages_for_path(&summary.rollout_path)?;
        Ok(true)
    }

    pub fn cache_stats(&self) -> Value {
        let (message_entries, messages, rollout_bytes, tool_records) = self
            .message_cache
            .lock()
            .map(|cache| {
                cache.values().fold(
                    (cache.len(), 0_usize, 0_u64, 0_usize),
                    |(entries, messages, bytes, tools), entry| {
                        (
                            entries,
                            messages.saturating_add(entry.messages.len()),
                            bytes.saturating_add(entry.file_len),
                            tools.saturating_add(entry.tool_records.len()),
                        )
                    },
                )
            })
            .unwrap_or_default();
        let summary_threads = self
            .summary_cache
            .lock()
            .ok()
            .and_then(|cache| cache.as_ref().map(|entry| entry.threads.len()))
            .unwrap_or_default();
        let activity_entries = self
            .activity_cache
            .lock()
            .map(|cache| cache.len())
            .unwrap_or_default();
        json!({
            "message_entries": message_entries,
            "message_capacity": MESSAGE_CACHE_ENTRIES,
            "messages": messages,
            "rollout_bytes": rollout_bytes,
            "tool_records": tool_records,
            "summary_threads": summary_threads,
            "activity_entries": activity_entries,
        })
    }

    fn messages_for_path(&self, path: &Path) -> Result<Arc<Vec<ThreadMessage>>> {
        Ok(self.messages_for_path_profiled(path)?.0)
    }

    // A fork may store only the suffix. Older self-contained forks also
    // have forked_from_id, so only an explicit history_base inherits records.
    fn inherited_segments(&self, path: &Path) -> Vec<(PathBuf, HistoryBase)> {
        let mut segments = Vec::new();
        let mut current = path.to_owned();
        let mut visited = HashSet::new();
        let mut ceiling = u64::MAX;
        while visited.insert(current.clone()) && visited.len() <= 32 {
            let Some(mut base) = history_base(&current) else { break };
            ceiling = ceiling.min(base.end_ordinal_exclusive);
            if ceiling == 0 { break }
            base.end_ordinal_exclusive = ceiling;
            let parent = [false, true].into_iter().find_map(|subagent| {
                self.find_rollout_thread(&base.thread_id, subagent).ok().flatten()
            });
            let Some(parent) = parent else { break };
            current = parent.rollout_path;
            if visited.contains(&current) { break }
            segments.push((current.clone(), base));
        }
        segments.reverse();
        segments
    }

    fn messages_for_path_profiled(
        &self,
        path: &Path,
    ) -> Result<(Arc<Vec<ThreadMessage>>, MessageReadProfile)> {
        let load_lock = {
            let mut locks = self
                .message_load_locks
                .lock()
                .map_err(|_| anyhow!("message load lock registry is poisoned"))?;
            locks.retain(|_, lock| lock.strong_count() > 0);
            if let Some(lock) = locks.get(path).and_then(Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(Mutex::new(()));
                locks.insert(path.to_path_buf(), Arc::downgrade(&lock));
                lock
            }
        };
        let _load_guard = load_lock
            .lock()
            .map_err(|_| anyhow!("message load lock is poisoned"))?;
        let metadata =
            fs::metadata(path).with_context(|| format!("failed to inspect {}", path.display()))?;
        let modified = metadata.modified().ok();
        let file_len = metadata.len();
        let file_identity = file_identity(&metadata);
        let incremental = if let Ok(mut cache) = self.message_cache.lock() {
            if let Some(entry) = cache.get_mut(path) {
                if entry.modified == modified && entry.file_len == file_len {
                    entry.used_at = Instant::now();
                    return Ok((
                        entry.messages.clone(),
                        MessageReadProfile {
                            cache: "memory_hit",
                            parent_prompts: entry.pending_turn.parent_prompts.clone(),
                            rollout_bytes: file_len,
                            ordinal_repair_required: entry.ordinal_repair_required,
                            statistics: entry.statistics.clone(),
                        },
                    ));
                }
                if !compressed(path) && entry.file_identity == file_identity && file_len > entry.file_len {
                    cache.remove(path)
                } else {
                    cache.remove(path);
                    None
                }
            } else {
                None
            }
        } else {
            None
        };

        if let Some(mut entry) = incremental {
            entry.processed_len = read_rollout_messages_from(
                path,
                entry.processed_len,
                None,
                Arc::make_mut(&mut entry.messages),
                &mut entry.seen_ids,
                &mut entry.tool_locations,
                &mut entry.tool_records,
                &mut entry.pending_turn,
                &mut entry.expected_ordinal,
                &mut entry.ordinal_repair_required,
                &mut entry.statistics,
            )?;
            entry.modified = modified;
            entry.file_len = file_len;
            entry.used_at = Instant::now();
            let messages = entry.messages.clone();
            let ordinal_repair_required = entry.ordinal_repair_required;
            let statistics = entry.statistics.clone();
            let parent_prompts = entry.pending_turn.parent_prompts.clone();
            self.insert_message_cache(path, entry);
            return Ok((
                messages,
                MessageReadProfile {
                    cache: "incremental",
                    parent_prompts,
                    rollout_bytes: file_len,
                    ordinal_repair_required,
                    statistics,
                },
            ));
        }

        let mut messages = Vec::new();
        let mut seen_ids = HashSet::new();
        let mut tool_locations = HashMap::new();
        let mut tool_records = HashMap::new();
        let mut pending_turn = PendingTurnMetadata::default();
        let mut expected_ordinal = None;
        let mut ordinal_repair_required = false;
        let mut statistics = ThreadStatistics::default();
        // Keep cursors, repair decisions and usage local to the child.
        for (ancestor, base) in self.inherited_segments(path) {
            read_rollout_messages_from(
                &ancestor, 0, Some(&base), &mut messages, &mut seen_ids,
                &mut tool_locations, &mut tool_records, &mut PendingTurnMetadata::default(),
                &mut None, &mut false, &mut ThreadStatistics::default(),
            )?;
        }
        let processed_len = read_rollout_messages_from(
            path,
            0,
            None,
            &mut messages,
            &mut seen_ids,
            &mut tool_locations,
            &mut tool_records,
            &mut pending_turn,
            &mut expected_ordinal,
            &mut ordinal_repair_required,
            &mut statistics,
        )?;
        let parent_prompts = pending_turn.parent_prompts.clone();
        let messages = Arc::new(messages);
        self.insert_message_cache(
            path,
            CachedMessages {
                modified,
                file_len,
                processed_len,
                file_identity,
                used_at: Instant::now(),
                messages: messages.clone(),
                seen_ids,
                tool_locations,
                tool_records,
                pending_turn,
                expected_ordinal,
                ordinal_repair_required,
                statistics: statistics.clone(),
            },
        );
        Ok((
            messages,
            MessageReadProfile {
                cache: "cold",
                parent_prompts,
                rollout_bytes: file_len,
                ordinal_repair_required,
                statistics,
            },
        ))
    }

    fn insert_message_cache(&self, path: &Path, entry: CachedMessages) {
        if let Ok(mut cache) = self.message_cache.lock() {
            if cache.len() >= MESSAGE_CACHE_ENTRIES && !cache.contains_key(path) {
                let oldest = cache
                    .iter()
                    .min_by_key(|(_, entry)| entry.used_at)
                    .map(|(path, _)| path.clone());
                if let Some(oldest) = oldest {
                    cache.remove(&oldest);
                }
            }
            cache.insert(path.to_path_buf(), entry);
        }
    }

    fn hydrated_messages_for_path(&self, path: &Path) -> Result<Vec<ThreadMessage>> {
        let messages = self.messages_for_path(path)?;
        let mut messages = messages.as_ref().clone();
        self.hydrate_tool_outputs(path, &mut messages)?;
        Ok(messages)
    }

    fn hydrate_tool_outputs(&self, path: &Path, messages: &mut [ThreadMessage]) -> Result<()> {
        let mut records = {
            let cache = self.message_cache.lock().map_err(|_| anyhow!("message cache poisoned"))?;
            let Some(entry) = cache.get(path) else { return Ok(()) };
            messages.iter_mut().flat_map(|message| &mut message.tools)
                .filter_map(|tool| {
                    let location = entry.tool_records.get(&tool.call_id)?.output.clone()?;
                    Some((location, tool))
                })
                .collect::<Vec<_>>()
        };
        // Finish parallel calls in file order so a compressed history only
        // needs one forward pass, even for a full thread export.
        records.sort_unstable_by(|(a, _), (b, _)| {
            (&a.source, a.offset).cmp(&(&b.source, b.offset))
        });
        let mut previous_source = None;
        let mut stream = None;
        let mut position = 0;
        for (location, tool) in records {
            if previous_source != location.source {
                stream = None;
                previous_source = location.source.clone();
            }
            let path = location.source.as_deref().map(PathBuf::as_path).unwrap_or(path);
            let record = if compressed(path) {
                if stream.is_none() || location.offset < position {
                    stream = Some(rollout_reader(path, location.offset)?);
                    position = location.offset;
                }
                let reader = stream.as_mut().unwrap();
                std::io::copy(&mut reader.by_ref().take(location.offset - position), &mut std::io::sink())?;
                position = location.offset + location.len as u64;
                read_json_record(reader, location.len)?
            } else {
                read_json_record(rollout_reader(path, location.offset)?, location.len)?
            };
            tool.output = record.pointer("/payload/output").cloned();
        }
        Ok(())
    }

    pub fn active_turn_id(&self, thread_id: &str) -> Result<Option<String>> {
        Ok(self
            .thread_activity(thread_id)?
            .and_then(|activity| activity.active_turn_id))
    }

    pub fn thread_activity(&self, thread_id: &str) -> Result<Option<ThreadActivity>> {
        let Some(summary) = self.find_thread(thread_id)? else {
            return Ok(None);
        };
        if summary.rollout_path.as_os_str().is_empty() {
            return Ok(Some(ThreadActivity {
                delegation: DelegationActivity::default(),
                file_len: 0,
                updated_at_ms: summary.updated_at_ms,
                active_turn_id: None,
                active_turn_started_at_ms: None,
                phase: None,
                active_tool: None,
                active_tool_call_id: None,
                turn_token_usage: None,
                thread_token_usage: None,
                model_context_window: None,
                model: None,
                reasoning_effort: None,
            }));
        }
        read_thread_activity(&summary.rollout_path, &self.activity_cache).map(Some)
    }

    pub fn subagent_progress(&self, parent: &ThreadActivity) -> Vec<SubagentProgress> {
        let mut children = parent.delegation.children.clone();
        let registry = std::cell::LazyCell::new(|| self.rollout_registry());
        for child in &mut children {
            if matches!(child.status.as_str(), "completed" | "interrupted") {
                continue;
            }
            let path = registry
                .as_ref()
                .and_then(|db| {
                    db.query_row(
                        "SELECT rollout_path FROM threads WHERE id = ?1",
                        [&child.id],
                        |row| row.get::<_, String>(0),
                    )
                    .ok()
                })
                .map(PathBuf::from)
                .filter(|p| p.is_file())
                .or_else(|| {
                    self.find_subagent_thread(&child.id)
                        .ok()
                        .flatten()
                        .map(|thread| thread.rollout_path)
                });
            let Some(path) = path else { continue };
            let Ok(activity) = read_thread_activity(&path, &self.activity_cache) else {
                continue;
            };
            if let Some((outcome, ts)) = &activity.delegation.finished {
                if ts >= &child.timestamp {
                    child.status.clone_from(outcome);
                    child.timestamp.clone_from(ts);
                    continue;
                }
            }
            if activity.active_turn_id.is_some() {
                child.status = "running".into();
                if let Some((name, ts, call_id)) = activity.delegation.last_tool {
                    child.tool = Some(name);
                    child.tool_running =
                        activity.active_tool_call_id.as_deref() == Some(call_id.as_str());
                    if ts > child.timestamp {
                        child.timestamp = ts;
                    }
                }
            }
        }
        children
    }

    fn read_title_index(&self) -> Result<HashMap<String, String>> {
        let path = self.codex_home.join("session_index.jsonl");
        let file = match File::open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(error) => {
                return Err(error).with_context(|| format!("failed to open {}", path.display()));
            }
        };

        let mut latest = HashMap::<String, (String, String)>::new();
        for line in BufReader::new(file).lines() {
            let line = match line {
                Ok(line) => line,
                Err(error) if error.kind() == ErrorKind::InvalidData => continue,
                Err(error) => {
                    return Err(error)
                        .with_context(|| format!("failed to read {}", path.display()));
                }
            };
            let Ok(entry) = serde_json::from_str::<SessionIndexEntry>(&line) else {
                continue;
            };

            match latest.get(&entry.id) {
                Some((updated_at, _)) if updated_at >= &entry.updated_at => {}
                _ => {
                    latest.insert(entry.id, (entry.updated_at, entry.thread_name));
                }
            }
        }

        Ok(latest
            .into_iter()
            .map(|(id, (_, title))| (id, title))
            .collect())
    }
}

fn prefer_rollout_summary(
    candidate: &ThreadSummary,
    existing: &ThreadSummary,
    registry: Option<&rusqlite::Connection>,
) -> bool {
    // Reverting a thread changes its registered path while retaining the
    // original rollout. Other derived files can share the same session_meta.
    if let Some(path) = registry.and_then(|db| {
        db.query_row(
            "SELECT rollout_path FROM threads WHERE id = ?1",
            [&candidate.id],
            |row| row.get::<_, String>(0),
        )
        .ok()
    }) {
        let path = Path::new(&path);
        let matches = |other: &Path| {
            path == other || (compressed(other) && other.with_extension("") == path)
                || fs::canonicalize(other).is_ok_and(|p| p == path)
        };
        let candidate_registered = matches(&candidate.rollout_path);
        if candidate_registered != matches(&existing.rollout_path) {
            return candidate_registered;
        }
    }

    let is_primary = |summary: &ThreadSummary| {
        summary
            .rollout_path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.trim_end_matches(".zst").ends_with(&format!("-{}.jsonl", summary.id)))
    };
    match (is_primary(candidate), is_primary(existing)) {
        (true, false) => true,
        (false, true) => false,
        _ => candidate.updated_at_ms > existing.updated_at_ms,
    }
}

impl From<ThreadSummary> for ProjectThreadSummary {
    fn from(thread: ThreadSummary) -> Self {
        Self {
            id: thread.id,
            title: thread.title,
            cwd: thread.cwd,
            git_branch: thread.git_branch,
            created_at: thread.created_at,
            updated_at_ms: thread.updated_at_ms,
            source: thread.source,
            archived: thread.archived,
            compressed: compressed(&thread.rollout_path),
            pinned: false,
        }
    }
}

fn filter_archived(mut threads: Vec<ThreadSummary>, include_archived: bool) -> Vec<ThreadSummary> {
    if !include_archived {
        threads.retain(|thread| !thread.archived);
    }
    let mut by_id = HashMap::<String, ThreadSummary>::new();
    for thread in threads {
        match by_id.get(&thread.id) {
            Some(existing) if !existing.archived || thread.archived => {}
            _ => {
                by_id.insert(thread.id.clone(), thread);
            }
        }
    }
    let mut threads = by_id.into_values().collect::<Vec<_>>();
    threads.sort_by(|left, right| {
        right
            .updated_at_ms
            .cmp(&left.updated_at_ms)
            .then_with(|| right.id.cmp(&left.id))
    });
    threads
}

fn project_root_for_cwd(cwd: &Path) -> PathBuf {
    for ancestor in cwd.ancestors() {
        let dot_git = ancestor.join(".git");
        if dot_git.is_dir() {
            return ancestor.to_path_buf();
        }
        if dot_git.is_file() {
            return linked_worktree_repository_root(&dot_git)
                .unwrap_or_else(|| ancestor.to_path_buf());
        }
    }
    cwd.to_path_buf()
}

fn linked_worktree_repository_root(dot_git: &Path) -> Option<PathBuf> {
    let dot_git_contents = fs::read_to_string(dot_git).ok()?;
    let git_dir = dot_git_contents
        .lines()
        .find_map(|line| line.trim().strip_prefix("gitdir:"))?
        .trim();
    let git_dir = resolve_relative_path(dot_git.parent()?, Path::new(git_dir));
    let common_dir = fs::read_to_string(git_dir.join("commondir"))
        .ok()?
        .trim()
        .to_owned();
    let common_dir = resolve_relative_path(&git_dir, Path::new(&common_dir));
    let common_dir = fs::canonicalize(common_dir).ok()?;
    (common_dir.file_name().is_some_and(|name| name == ".git"))
        .then(|| common_dir.parent().map(Path::to_path_buf))
        .flatten()
}

fn resolve_relative_path(base: &Path, path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    }
}

fn project_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("Unknown project")
        .to_owned()
}

fn compressed(path: &Path) -> bool {
    path.file_name().and_then(|s| s.to_str()).is_some_and(|s| s.ends_with(".jsonl.zst"))
}

// Record offsets are always in decoded JSONL bytes. Never unpack into Codex's
// session directory: Codex owns the transition back to a writable rollout.
fn rollout_reader(path: &Path, offset: u64) -> Result<Box<dyn Read>> {
    let mut file = File::open(path).with_context(|| format!("failed to open {}", path.display()))?;
    if !compressed(path) {
        if offset != 0 {
            file.seek(SeekFrom::Start(offset))?;
        }
        return Ok(Box::new(file));
    }
    let mut stream = zstd::stream::read::Decoder::new(file)?;
    if offset != 0 && std::io::copy(&mut stream.by_ref().take(offset), &mut std::io::sink())? != offset {
        anyhow::bail!("short compressed rollout at byte {offset}");
    }
    Ok(Box::new(stream))
}

fn collect_rollout_files(
    root: &Path,
    archived: bool,
    output: &mut Vec<(PathBuf, bool)>,
) -> Result<()> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(error).with_context(|| format!("failed to read {}", root.display()));
        }
    };

    for entry in entries {
        let entry = entry.with_context(|| format!("failed to read entry in {}", root.display()))?;
        let file_type = entry
            .file_type()
            .with_context(|| format!("failed to inspect {}", entry.path().display()))?;
        let path = entry.path();
        if file_type.is_dir() {
            collect_rollout_files(&path, archived, output)?;
        } else if file_type.is_file() && (path.extension().is_some_and(|value| value == "jsonl")
            || (compressed(&path) && !path.with_extension("").is_file())) {
            output.push((path, archived));
        }
    }
    Ok(())
}

fn rollout_timestamp_seconds(timestamp: &str) -> Option<u64> {
    let date = timestamp.get(..10)?;
    let time = timestamp.get(11..19)?;
    if timestamp.as_bytes().get(10) != Some(&b'T') {
        return None;
    }
    let year = date.get(..4)?.parse::<i64>().ok()?;
    let month = date.get(5..7)?.parse::<i64>().ok()?;
    let day = date.get(8..10)?.parse::<i64>().ok()?;
    let hour = time.get(..2)?.parse::<i64>().ok()?;
    let minute = time.get(3..5)?.parse::<i64>().ok()?;
    let second = time.get(6..8)?.parse::<i64>().ok()?;
    if date.as_bytes().get(4) != Some(&b'-')
        || date.as_bytes().get(7) != Some(&b'-')
        || time.as_bytes().get(2) != Some(&b':')
        || time.as_bytes().get(5) != Some(&b':')
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let suffix = timestamp
        .get(19..)?
        .trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    let offset = if suffix == "Z" {
        0
    } else {
        let sign = match suffix.as_bytes().first()? {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        if suffix.as_bytes().get(3) != Some(&b':') || suffix.len() != 6 {
            return None;
        }
        let hours = suffix.get(1..3)?.parse::<i64>().ok()?;
        let minutes = suffix.get(4..6)?.parse::<i64>().ok()?;
        if hours > 23 || minutes > 59 {
            return None;
        }
        sign * (hours * 3600 + minutes * 60)
    };
    // Gregorian civil date to days since the Unix epoch.
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(days * 86_400 + hour * 3600 + minute * 60 + second - offset).ok()
}

fn parse_usage_boundary(value: &str) -> Result<u64> {
    rollout_timestamp_seconds(value)
        .ok_or_else(|| anyhow!("time must be RFC 3339, such as 2026-11-16T00:00:00+08:00"))
}

#[derive(Debug, Deserialize)]
struct OrdinalRecord {
    ordinal: u64,
}

#[derive(Debug, Clone, Copy)]
struct OrdinalMismatch {
    line: usize,
    first: u64,
}

struct RepairedOrdinalFile {
    renumbered_records: usize,
    backup: PathBuf,
}

fn first_ordinal_mismatch(path: &Path) -> Result<Option<OrdinalMismatch>> {
    let file = rollout_reader(path, 0)?;
    let mut first = None;
    let mut expected = None;
    for (index, line) in BufReader::new(file).lines().enumerate() {
        let line_number = index + 1;
        let line = line.with_context(|| {
            format!("failed to read line {line_number} from {}", path.display())
        })?;
        let record: OrdinalRecord = serde_json::from_str(&line).with_context(|| {
            format!(
                "invalid rollout record at {}:{line_number}; refusing automatic repair",
                path.display()
            )
        })?;
        let base = *first.get_or_insert(record.ordinal);
        if let Some(wanted) = expected {
            if record.ordinal != wanted {
                return Ok(Some(OrdinalMismatch {
                    line: line_number,
                    first: base,
                }));
            }
        }
        expected = Some(
            record
                .ordinal
                .checked_add(1)
                .context("rollout ordinal overflow")?,
        );
    }
    Ok(None)
}

fn repair_rollout_ordinal_file(
    path: &Path,
    mismatch: OrdinalMismatch,
) -> Result<RepairedOrdinalFile> {
    let parent = path
        .parent()
        .with_context(|| format!("rollout path has no parent: {}", path.display()))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .context("rollout filename is not UTF-8")?;
    let suffix = format!(
        "{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    );
    let temporary = parent.join(format!(".{file_name}.ordinal-repair-{suffix}.tmp"));
    let backup = parent.join(format!(".{file_name}.ordinal-repair-{suffix}.bak"));
    let input = File::open(path).with_context(|| format!("failed to open {}", path.display()))?;
    let permissions = input
        .metadata()
        .with_context(|| format!("failed to inspect {}", path.display()))?
        .permissions();
    let output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .with_context(|| format!("failed to create {}", temporary.display()))?;
    fs::set_permissions(&temporary, permissions)
        .with_context(|| format!("failed to set permissions on {}", temporary.display()))?;
    let result = (|| -> Result<usize> {
        let mut writer = BufWriter::new(output);
        let mut renumbered = 0;
        for (index, line) in BufReader::new(input).lines().enumerate() {
            let line_number = index + 1;
            let line = line.with_context(|| {
                format!("failed to read line {line_number} from {}", path.display())
            })?;
            let mut record: Value = serde_json::from_str(&line).with_context(|| {
                format!("invalid rollout record at {}:{line_number}", path.display())
            })?;
            if line_number >= mismatch.line {
                let ordinal = mismatch
                    .first
                    .checked_add(u64::try_from(index).context("rollout has too many records")?)
                    .context("rollout ordinal overflow")?;
                record["ordinal"] = Value::from(ordinal);
                renumbered += 1;
            }
            serde_json::to_writer(&mut writer, &record)
                .context("failed to encode repaired rollout record")?;
            writer
                .write_all(b"\n")
                .context("failed to write repaired rollout")?;
        }
        writer.flush().context("failed to flush repaired rollout")?;
        writer
            .into_inner()
            .map_err(|error| error.into_error())
            .context("failed to finish repaired rollout")?
            .sync_all()
            .context("failed to sync repaired rollout")?;
        Ok(renumbered)
    })();
    let renumbered_records = match result {
        Ok(count) => count,
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
    };
    fs::hard_link(path, &backup)
        .with_context(|| format!("failed to preserve rollout backup {}", backup.display()))?;
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&backup);
        let _ = fs::remove_file(&temporary);
        return Err(error).with_context(|| format!("failed to replace {}", path.display()));
    }
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .with_context(|| format!("failed to sync rollout directory {}", parent.display()))?;
    Ok(RepairedOrdinalFile {
        renumbered_records,
        backup,
    })
}

fn read_rollout_summary(
    path: &Path,
    archived: bool,
    titles: &HashMap<String, String>,
) -> Result<Option<ThreadSummary>> {
    read_rollout_summary_mode(path, archived, titles, false)
}

fn read_rollout_summary_mode(
    path: &Path,
    archived: bool,
    titles: &HashMap<String, String>,
    require_subagent: bool,
) -> Result<Option<ThreadSummary>> {
    let file = rollout_reader(path, 0)?;
    let mut id = None;
    let mut cwd = None;
    let mut created_at = None;
    let mut source = None;
    let mut fallback_title = None;

    for (line_number, line) in BufReader::new(file).lines().enumerate() {
        if line_number >= 64 {
            break;
        }
        let line = match line {
            Ok(line) => line,
            // A live rollout can end in a partially written UTF-8 sequence. The
            // already completed records remain usable.
            Err(error) if error.kind() == ErrorKind::InvalidData => break,
            Err(error) => {
                return Err(error).with_context(|| format!("failed to read {}", path.display()));
            }
        };
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };

        if record.get("type").and_then(Value::as_str) == Some("session_meta") {
            let payload = &record["payload"];
            let is_subagent = payload.get("source").is_some_and(is_internal_source);
            if is_subagent != require_subagent {
                return Ok(None);
            }
            id = string_field(payload, "id").or_else(|| string_field(payload, "session_id"));
            cwd = string_field(payload, "cwd").map(PathBuf::from);
            created_at =
                string_field(payload, "timestamp").or_else(|| string_field(&record, "timestamp"));
            source = string_field(payload, "source");

            if require_subagent {
                break;
            }

            if id.as_ref().is_some_and(|id| {
                titles
                    .get(id)
                    .is_some_and(|title| real_user_text(title).is_some())
            }) {
                break;
            }
        } else if fallback_title.is_none() {
            fallback_title = first_user_message_title(&record);
        }

        if id.is_some() && fallback_title.is_some() {
            break;
        }
    }

    let Some(id) = id else {
        return Ok(None);
    };
    let Some(cwd) = cwd else {
        return Ok(None);
    };
    let metadata =
        fs::metadata(path).with_context(|| format!("failed to inspect {}", path.display()))?;
    let updated_at_ms = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
        .unwrap_or(0);

    let indexed_title = titles
        .get(&id)
        .and_then(|title| real_user_text(title))
        .map(str::to_owned);
    Ok(Some(ThreadSummary {
        title: indexed_title.or(fallback_title),
        id,
        cwd,
        git_branch: None,
        created_at,
        updated_at_ms,
        source,
        archived,
        rollout_path: path.to_path_buf(),
    }))
}

fn populate_git_branches(threads: &mut [ThreadSummary], cache: &GitBranchCache) {
    let now = Instant::now();
    let mut by_cwd = cache
        .lock()
        .map(|mut cache| {
            cache
                .retain(|_, (cached_at, _)| now.duration_since(*cached_at) <= GIT_BRANCH_CACHE_TTL);
            cache
                .iter()
                .map(|(cwd, (_, branch))| (cwd.clone(), branch.clone()))
                .collect::<HashMap<_, _>>()
        })
        .unwrap_or_default();

    let missing = threads
        .iter()
        .map(|thread| thread.cwd.clone())
        .filter(|cwd| !by_cwd.contains_key(cwd))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();

    let mut resolved = Vec::new();
    for chunk in missing.chunks(GIT_BRANCH_PARALLELISM) {
        let results = std::thread::scope(|scope| {
            chunk
                .iter()
                .map(|cwd| {
                    let cwd = cwd.clone();
                    scope.spawn(move || {
                        let branch = git_branch_for_cwd(&cwd);
                        (cwd, branch)
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .filter_map(|handle| handle.join().ok())
                .collect::<Vec<_>>()
        });
        by_cwd.extend(results.iter().cloned());
        resolved.extend(results);
    }

    if let Ok(mut cache) = cache.lock() {
        for (cwd, branch) in resolved {
            cache.insert(cwd, (now, branch));
        }
    }

    for thread in threads {
        thread.git_branch = by_cwd.get(&thread.cwd).cloned().flatten();
    }
}

fn git_branch_for_cwd(cwd: &Path) -> Option<String> {
    if !cwd.is_dir() {
        return None;
    }
    let mut child = Command::new("git")
        .args(["branch", "--show-current"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .spawn()
        .ok()?;

    // Git on a cloud-synced or offloaded repo (e.g. ~/Documents on iCloud Drive)
    // can block for minutes waiting for file materialization. Bound the wait so a
    // single pathological checkout cannot stall `ls`/`show`/`current` forever.
    let deadline = Instant::now() + Duration::from_secs(2);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    };
    if !status.success() {
        return None;
    }
    let mut stdout = String::new();
    child.stdout.take()?.read_to_string(&mut stdout).ok()?;
    if stdout.len() > 4 * 1024 {
        return None;
    }
    let branch = stdout.trim();
    (!branch.is_empty()).then(|| branch.to_owned())
}

#[allow(clippy::too_many_arguments)]
fn read_rollout_messages_from(
    path: &Path,
    start: u64,
    boundary: Option<&HistoryBase>,
    messages: &mut Vec<ThreadMessage>,
    seen_ids: &mut HashSet<String>,
    tool_locations: &mut HashMap<String, (usize, usize, usize)>,
    tool_records: &mut HashMap<String, ToolRecordLocation>,
    pending_turn: &mut PendingTurnMetadata,
    expected_ordinal: &mut Option<u64>,
    ordinal_repair_required: &mut bool,
    statistics: &mut ThreadStatistics,
) -> Result<u64> {
    let source = boundary.map(|_| Arc::new(path.to_owned()));
    let limit = boundary.and_then(|base| base.end_byte_offset).unwrap_or(u64::MAX);
    let mut reader = BufReader::new(rollout_reader(path, start)?.take(limit));
    let mut processed_len = start;
    loop {
        let mut line = Vec::new();
        let bytes = reader
            .read_until(b'\n', &mut line)
            .with_context(|| format!("failed to read {}", path.display()))?;
        if bytes == 0 || !line.ends_with(b"\n") {
            break;
        }
        let record_offset = processed_len;
        processed_len = processed_len.saturating_add(bytes as u64);
        let Ok(envelope) = serde_json::from_slice::<RawRolloutRecord<'_>>(&line) else {
            continue;
        };
        if let Some(base) = boundary {
            if envelope.ordinal.map_or(base.end_byte_offset.is_none(), |n| n >= base.end_ordinal_exclusive) {
                break;
            }
        }
        if let Some(ordinal) = envelope.ordinal {
            if expected_ordinal.is_some_and(|expected| expected != ordinal) {
                *ordinal_repair_required = true;
            }
            *expected_ordinal = ordinal.checked_add(1);
        }
        if envelope.record_type == "session_meta" {
            if let Ok(record) = serde_json::from_slice::<Value>(&line) {
                let meta = &record["payload"];
                if let Some(spawn) = meta.pointer("/source/subagent/thread_spawn") {
                    pending_turn.agent_path = string_field(meta, "agent_path")
                        .or_else(|| string_field(spawn, "agent_path"));
                }
            }
            continue;
        }
        if envelope.record_type == "turn_context" {
            if let Ok(record) = serde_json::from_slice::<Value>(&line) {
                statistics.active_model = record
                    .pointer("/payload/model")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                statistics.active_effort = record
                    .pointer("/payload/effort")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
            continue;
        }
        if envelope.record_type == "token_usage_record" {
            if let Ok(record) = serde_json::from_slice::<Value>(&line) {
                let payload = &record["payload"];
                if let Some(usage) = payload.get("usage") {
                    if !statistics.response_usage_source {
                        pending_turn.usage_baseline = TokenUsageBreakdown::default();
                    }
                    statistics.record_response_usage(
                        payload.get("response_id").and_then(Value::as_str),
                        TokenUsageBreakdown::from_rollout(usage),
                    );
                    if let Some(total) = payload.get("thread_token_usage") {
                        pending_turn.usage = Some(total.clone());
                    }
                }
            }
            continue;
        }
        if envelope.record_type == "event_msg" {
            if let Ok(record) = serde_json::from_slice::<Value>(&line) {
                update_turn_metadata(&record, messages, pending_turn, statistics);
            }
            continue;
        }
        if envelope.record_type != "response_item" {
            continue;
        }
        let Some(header) = envelope.payload else {
            continue;
        };
        if header.payload_type == "agent_message" {
            if let Some(path) = &pending_turn.agent_path {
                if let Ok(record) = serde_json::from_slice::<Value>(&line) {
                    if let Some(prompt) = parent_agent_prompt(&record, path) {
                        if seen_ids.insert(format!("parent-prompt:{}", prompt["id"])) {
                            Arc::make_mut(&mut pending_turn.parent_prompts).push(prompt);
                        }
                    }
                }
            }
            continue;
        }
        if matches!(
            header.payload_type,
            "custom_tool_call_output" | "function_call_output"
        ) {
            if header.payload_type == "function_call_output"
                && header.namespace == Some("codex_app")
                && header.name == Some("send_message_to_thread")
                && !header
                    .call_id
                    .is_some_and(|id| tool_locations.contains_key(id))
            {
                if let Ok(record) = serde_json::from_slice::<Value>(&line) {
                    if let Some(message) = received_delegation(&record, pending_turn, record_offset)
                    {
                        if message
                            .id
                            .as_ref()
                            .is_none_or(|id| seen_ids.insert(id.clone()))
                        {
                            messages.push(message);
                        }
                        continue;
                    }
                }
            }
            let Some(call_id) = header.call_id else {
                continue;
            };
            append_tool_output(
                call_id,
                envelope.timestamp.and_then(rollout_timestamp_seconds),
                header.output.is_some_and(raw_output_contains_image),
                RecordLocation {
                    source: source.clone(),
                    offset: record_offset,
                    len: bytes,
                },
                messages,
                tool_locations,
                tool_records,
            );
            continue;
        }
        if !matches!(
            header.payload_type,
            "message" | "custom_tool_call" | "function_call"
        ) {
            continue;
        }
        if matches!(header.payload_type, "custom_tool_call" | "function_call") {
            statistics.tool_calls = statistics.tool_calls.saturating_add(1);
        }
        let Ok(record) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        append_rollout_record(record, messages, seen_ids, tool_locations, pending_turn);
    }
    Ok(processed_len)
}

fn update_turn_metadata(
    record: &Value,
    messages: &mut Vec<ThreadMessage>,
    pending: &mut PendingTurnMetadata,
    statistics: &mut ThreadStatistics,
) {
    let payload = &record["payload"];
    match payload.get("type").and_then(Value::as_str) {
        Some("task_started") => {
            statistics.turns = statistics.turns.saturating_add(1);
            pending.parent_turn_id = string_field(payload, "parent_turn_id");
            pending.root_turn_id = string_field(payload, "root_turn_id");
            pending.message_start = messages.len();
            pending.turn_id = string_field(payload, "turn_id");
            pending.usage = None;
            pending.usage_baseline = TokenUsageBreakdown {
                total_tokens: statistics.total_tokens,
                input_tokens: statistics.input_tokens,
                cached_input_tokens: statistics.cached_input_tokens,
                cache_write_input_tokens: statistics.cache_write_input_tokens,
                output_tokens: statistics.output_tokens,
                reasoning_output_tokens: statistics.reasoning_output_tokens,
            };
        }
        Some("token_count") => {
            if let Some(usage) = payload.pointer("/info/total_token_usage") {
                if !statistics.response_usage_source {
                    pending.usage = Some(usage.clone());
                }
                let usage = TokenUsageBreakdown::from_rollout(usage);
                statistics.record_token_usage(usage);
            }
        }
        Some("item_completed")
            if payload
                .pointer("/item/type")
                .and_then(Value::as_str)
                .is_some_and(|item_type| item_type.eq_ignore_ascii_case("contextCompaction")) =>
        {
            let item_id = string_field(&payload["item"], "id");
            if item_id.as_ref().is_some_and(|id| {
                messages
                    .iter()
                    .any(|message| message.id.as_ref() == Some(id))
            }) {
                return;
            }
            messages.push(ThreadMessage {
                tools_completed_at: None,
                origin: Default::default(),
                timestamp: string_field(record, "timestamp"),
                id: item_id,
                turn_id: string_field(payload, "turn_id").or_else(|| pending.turn_id.clone()),
                role: "system".to_owned(),
                phase: Some("context_compaction".to_owned()),
                content: vec![json!({
                    "type": "codex_bridge_context_compaction",
                    "started_at_ms": payload.get("started_at_ms").and_then(Value::as_u64),
                    "completed_at_ms": payload.get("completed_at_ms").and_then(Value::as_u64),
                })],
                tools: Vec::new(),
            });
        }
        Some("task_complete" | "turn_aborted") => {
            if payload.get("type").and_then(Value::as_str) == Some("task_complete") {
                statistics.completed_turns = statistics.completed_turns.saturating_add(1);
            } else {
                statistics.cancelled_turns = statistics.cancelled_turns.saturating_add(1);
            }
            statistics.total_duration_ms = statistics.total_duration_ms.saturating_add(
                payload
                    .get("duration_ms")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
            );
            let Some(usage) = pending.usage.take() else {
                return;
            };
            let usage = TokenUsageBreakdown::from_rollout(&usage).since(pending.usage_baseline);
            let marker = json!({
                "type": "codex_bridge_turn_usage",
                "total_tokens": usage.total_tokens,
                "input_tokens": usage.input_tokens,
                "cached_input_tokens": usage.cached_input_tokens,
                "cache_write_input_tokens": usage.cache_write_input_tokens,
                "output_tokens": usage.output_tokens,
                "reasoning_output_tokens": usage.reasoning_output_tokens,
            });
            let message_start = pending.message_start.min(messages.len());
            if let Some(message) = messages[message_start..]
                .iter_mut()
                .rev()
                .find(|message| message.role == "assistant")
            {
                message.content.push(marker);
            } else {
                messages.push(ThreadMessage {
                    tools_completed_at: None,
                    origin: Default::default(),
                    timestamp: string_field(record, "timestamp"),
                    id: None,
                    turn_id: pending.turn_id.clone(),
                    role: "assistant".to_owned(),
                    phase: Some("turn_metadata".to_owned()),
                    content: vec![marker],
                    tools: Vec::new(),
                });
            }
        }
        _ => {}
    }
}

fn append_tool_output(
    call_id: &str,
    completed_at: Option<u64>,
    has_image: bool,
    location: RecordLocation,
    messages: &mut [ThreadMessage],
    tool_locations: &HashMap<String, (usize, usize, usize)>,
    tool_records: &mut HashMap<String, ToolRecordLocation>,
) {
    let Some(&(message_index, tool_start, tool_end)) = tool_locations.get(call_id) else {
        return;
    };
    let message = &mut messages[message_index];
    message.tools_completed_at = message.tools_completed_at.max(completed_at);
    for tool in &mut message.tools[tool_start..tool_end] {
        if tool.status == "running" {
            tool.status = "completed".to_owned();
        }
    }
    if let Some(tool) = messages[message_index]
        .tools
        .get_mut(tool_end.saturating_sub(1))
    {
        tool.has_image = has_image;
        tool.output = Some(serde_json::json!({
            "_codex_bridge_lazy": true,
            "bytes": location.len,
        }));
        tool_records.entry(tool.call_id.clone()).or_default().output = Some(location);
    }
}

// Every supported image representation contains a JSON object. Skip
// allocating a Value for ordinary terminal text, including large command logs.
fn raw_output_contains_image(output: &RawValue) -> bool {
    let raw = output.get();
    (raw.contains('{') || raw.contains(r"\u"))
        && serde_json::from_str::<Value>(raw).is_ok_and(|value| value_contains_image(&value))
}

fn value_contains_image(value: &Value) -> bool {
    fn contains(value: &Value, depth: usize) -> bool {
        if depth > 8 {
            return false;
        }
        match value {
            Value::Array(values) => values.iter().any(|value| contains(value, depth + 1)),
            Value::Object(fields) => {
                let direct_image =
                    fields
                        .get("image_url")
                        .and_then(Value::as_str)
                        .is_some_and(|url| {
                            url.starts_with("data:image/")
                                || url.starts_with("http://")
                                || url.starts_with("https://")
                        })
                        || (fields.get("type").and_then(Value::as_str) == Some("image")
                            && fields.get("data").and_then(Value::as_str).is_some());
                direct_image || fields.values().any(|value| contains(value, depth + 1))
            }
            Value::String(encoded) => serde_json::from_str::<Value>(encoded)
                .ok()
                .is_some_and(|value| contains(&value, depth + 1)),
            _ => false,
        }
    }
    contains(value, 0)
}

fn read_json_record(mut reader: impl Read, len: usize) -> Result<Value> {
    let mut encoded = vec![0; len];
    reader.read_exact(&mut encoded)?;
    Ok(serde_json::from_slice(&encoded)?)
}

fn parent_agent_prompt(record: &Value, agent_path: &str) -> Option<Value> {
    let payload = &record["payload"];
    let (parent, _) = agent_path.rsplit_once('/')?;
    if payload["author"].as_str()? != parent || payload["recipient"].as_str()? != agent_path {
        return None;
    }
    let parts = payload["content"].as_array()?;
    let text = parts
        .iter()
        .filter(|part| part["type"] == "input_text")
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("");
    let (kind, body) = text
        .strip_prefix("Message Type: ")
        .and_then(|envelope| envelope.split_once("\nPayload:\n"))
        .map(|(header, body)| (header.lines().next().unwrap_or("MESSAGE"), body))
        .unwrap_or(("MESSAGE", text.as_str()));
    let encrypted = parts.iter().any(|part| part["type"] == "encrypted_content");
    Some(
        json!({"id": payload["id"].as_str()?, "sender": parent, "kind": kind,
        "timestamp": record["timestamp"], "text": body, "encrypted": encrypted}),
    )
}

fn received_delegation(
    record: &Value,
    turn: &PendingTurnMetadata,
    offset: u64,
) -> Option<ThreadMessage> {
    let p = &record["payload"];
    let output = &p["output"];
    let mut content = match output.as_str() {
        Some(text) => vec![json!({"type":"input_text","text":text})],
        None => output.as_array()?.clone(),
    };
    let source = content.iter_mut().find_map(|part| {
        if part["type"] != "input_text" {
            return None;
        }
        let (id, body) = crate::delegation::parse(part["text"].as_str()?)?;
        let source = id.to_owned();
        part["text"] = json!(body);
        Some(source)
    })?;
    let id = string_field(p, "id")
        .or_else(|| string_field(p, "call_id"))
        .unwrap_or_else(|| format!("delegation-{offset}"));
    Some(ThreadMessage {
        tools_completed_at: None,
        origin: crate::delegation::MessageOrigin {
            source_thread_id: Some(source),
            priority: None,
            parent_turn_id: turn.parent_turn_id.clone(),
            root_turn_id: turn.root_turn_id.clone(),
        },
        timestamp: string_field(record, "timestamp"),
        id: Some(id),
        turn_id: rollout_turn_id(record).or_else(|| turn.turn_id.clone()),
        role: "user".into(),
        phase: None,
        content,
        tools: Vec::new(),
    })
}

fn append_rollout_record(
    record: Value,
    messages: &mut Vec<ThreadMessage>,
    seen_ids: &mut HashSet<String>,
    tool_locations: &mut HashMap<String, (usize, usize, usize)>,
    turn: &PendingTurnMetadata,
) {
    if record.get("type").and_then(Value::as_str) != Some("response_item") {
        return;
    }

    let payload = &record["payload"];
    let payload_type = payload.get("type").and_then(Value::as_str);
    if matches!(payload_type, Some("custom_tool_call" | "function_call")) {
        let Some(call_id) = payload.get("call_id").and_then(Value::as_str) else {
            return;
        };
        let message_index = messages
            .last()
            .filter(|message| message.role == "assistant")
            .map(|_| messages.len() - 1)
            .unwrap_or_else(|| {
                messages.push(ThreadMessage {
                    tools_completed_at: None,
                    origin: Default::default(),
                    timestamp: string_field(&record, "timestamp"),
                    id: None,
                    turn_id: rollout_turn_id(&record),
                    role: "assistant".to_owned(),
                    phase: Some("tool".to_owned()),
                    content: Vec::new(),
                    tools: Vec::new(),
                });
                messages.len() - 1
            });
        let name = match (
            payload.get("namespace").and_then(Value::as_str),
            payload.get("name").and_then(Value::as_str),
        ) {
            (Some(namespace), Some(name)) => format!("{namespace}.{name}"),
            (_, Some(name)) => name.to_owned(),
            _ => "tool".to_owned(),
        };
        let input = payload
            .get("input")
            .or_else(|| payload.get("arguments"))
            .cloned()
            .unwrap_or(Value::Null);
        let input = normalize_tool_input(&name, input);
        let status = string_field(payload, "status").unwrap_or_else(|| "running".to_owned());
        let tool_start = messages[message_index].tools.len();
        let parsed = (name == "exec")
            .then(|| {
                input
                    .as_str()
                    .and_then(|script| parse_wrapped_tool_calls(call_id, &status, script))
            })
            .flatten();
        if let Some(tools) = parsed {
            messages[message_index].tools.extend(tools);
        } else if !opaque_apply_patch_marker(&name, &input) {
            messages[message_index].tools.push(ThreadToolCall {
                call_id: call_id.to_owned(),
                name,
                status,
                input,
                output: None,
                has_image: false,
            });
        }
        let tool_end = messages[message_index].tools.len();
        tool_locations.insert(call_id.to_owned(), (message_index, tool_start, tool_end));
        return;
    }
    if payload_type != Some("message") {
        return;
    }
    let Some(role) = payload.get("role").and_then(Value::as_str) else {
        return;
    };
    if !matches!(role, "user" | "assistant") {
        return;
    }

    let id = string_field(payload, "id");
    if id.as_ref().is_some_and(|id| !seen_ids.insert(id.clone())) {
        return;
    }
    let Some(content) = payload.get("content").and_then(Value::as_array) else {
        return;
    };
    let mut content = content.clone();
    let mut origin = crate::delegation::MessageOrigin::default();
    if role == "user" {
        for item in &mut content {
            if let Some(body) = item["text"].as_str()
                .and_then(|text| text.strip_prefix(crate::delegation::TASK_NOTICE))
            {
                item["text"] = json!(body);
                continue;
            }
            if let Some((source, text)) = item
                .get("text")
                .and_then(Value::as_str)
                .and_then(crate::delegation::parse)
            {
                origin.source_thread_id = Some(source.to_owned());
                origin.parent_turn_id = turn.parent_turn_id.clone();
                origin.root_turn_id = turn.root_turn_id.clone();
                item["text"] = json!(text);
                break;
            }
        }
    }
    messages.push(ThreadMessage {
        tools_completed_at: None,
        origin,
        timestamp: string_field(&record, "timestamp"),
        id,
        turn_id: rollout_turn_id(&record),
        role: role.to_owned(),
        phase: string_field(payload, "phase"),
        content,
        tools: Vec::new(),
    });
}

fn rollout_turn_id(record: &Value) -> Option<String> {
    record
        .pointer("/payload/internal_chat_message_metadata_passthrough/turn_id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            record
                .pointer("/internal_chat_message_metadata_passthrough/turn_id")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
}

fn opaque_apply_patch_marker(name: &str, input: &Value) -> bool {
    if name != "apply_patch" {
        return false;
    }
    match input {
        Value::String(marker) => marker == "patch",
        Value::Object(fields) if fields.len() == 1 => {
            fields.get("request").and_then(Value::as_str) == Some("patch")
        }
        _ => false,
    }
}

fn normalize_tool_input(name: &str, mut input: Value) -> Value {
    if name == "apply_patch" {
        let patch = match &input {
            Value::String(patch) => Some(patch.as_str()),
            Value::Object(fields) => fields.get("request").and_then(Value::as_str),
            _ => None,
        };
        if let Some(patch) = patch.filter(|patch| patch.trim_start().starts_with("*** Begin Patch"))
        {
            return serde_json::json!({
                "operation": "apply_patch",
                "patch": patch,
            });
        }
        return input;
    }

    // Rollout and WebSocket transports can serialize any tool's argument
    // object into a JSON string, and the bridge transport may wrap that string
    // in `{ "request": "..." }`. Normalize those representations before
    // deriving previews so historical and live tools expose the same fields.
    for _ in 0..2 {
        let encoded = match &input {
            Value::String(encoded) => Some(encoded.as_str()),
            Value::Object(fields) if fields.len() == 1 => {
                fields.get("request").and_then(Value::as_str)
            }
            _ => None,
        };
        let Some(encoded) = encoded else {
            break;
        };
        let Ok(parsed @ Value::Object(_)) = serde_json::from_str::<Value>(encoded) else {
            break;
        };
        input = parsed;
    }

    if !matches!(name, "exec" | "exec_command") {
        return input;
    }

    let Value::Object(mut fields) = input else {
        return input;
    };
    if !fields.contains_key("command") {
        if let Some(command) = fields.remove("cmd") {
            fields.insert("command".to_owned(), command);
        }
    }
    if !fields.contains_key("cwd") {
        if let Some(cwd) = fields.remove("workdir") {
            fields.insert("cwd".to_owned(), cwd);
        }
    }
    Value::Object(fields)
}

fn parse_wrapped_tool_calls(
    outer_call_id: &str,
    status: &str,
    script: &str,
) -> Option<Vec<ThreadToolCall>> {
    let mut tools = Vec::new();
    let mut search_from = 0;
    while let Some(relative) = script[search_from..].find("await tools.") {
        let name_start = search_from + relative + "await tools.".len();
        let name_end = script[name_start..]
            .find(|character: char| !(character.is_ascii_alphanumeric() || character == '_'))
            .map(|offset| name_start + offset)?;
        if script.as_bytes().get(name_end) != Some(&b'(') {
            search_from = name_end;
            continue;
        }
        let (argument, end) = balanced_call_argument(script, name_end)?;
        let raw_name = &script[name_start..name_end];
        let name = match raw_name {
            "web__run" => "web_search",
            "write_stdin" => "write_stdin",
            "exec_command" => "exec_command",
            other => other,
        };
        let decoded_argument = serde_json::from_str::<Value>(argument).ok();
        let input = match name {
            "exec_command" => decoded_argument.clone().unwrap_or_else(|| {
                js_string_field(argument, "cmd")
                    .map(|command| serde_json::json!({"command": command}))
                    .unwrap_or_else(|| serde_json::json!({"request": argument.trim()}))
            }),
            "web_search" => decoded_argument
                .clone()
                .and_then(|decoded| {
                    let query = decoded
                        .pointer("/search_query/0/q")
                        .or_else(|| decoded.get("q"))?
                        .as_str()?;
                    Some(serde_json::json!({"query": query, "request": decoded}))
                })
                .or_else(|| {
                    js_string_field(argument, "q").map(
                        |query| serde_json::json!({"query": query, "request": argument.trim()}),
                    )
                })
                .unwrap_or_else(|| serde_json::json!({"request": argument.trim()})),
            "view_image" => decoded_argument.unwrap_or_else(|| {
                js_string_field(argument, "path")
                    .map(|path| serde_json::json!({"path": path}))
                    .unwrap_or_else(|| serde_json::json!({"request": argument.trim()}))
            }),
            _ => {
                decoded_argument.unwrap_or_else(|| serde_json::json!({"request": argument.trim()}))
            }
        };
        let input = normalize_tool_input(name, input);
        tools.push(ThreadToolCall {
            call_id: format!("{outer_call_id}:{}", tools.len()),
            name: name.to_owned(),
            status: status.to_owned(),
            input,
            output: None,
            has_image: false,
        });
        search_from = end;
    }
    (!tools.is_empty()).then_some(tools)
}

fn balanced_call_argument(script: &str, open_paren: usize) -> Option<(&str, usize)> {
    let bytes = script.as_bytes();
    let mut depth = 0_u32;
    let mut quote = None::<u8>;
    let mut escaped = false;
    for index in open_paren..bytes.len() {
        let byte = bytes[index];
        if let Some(active_quote) = quote {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == active_quote {
                quote = None;
            }
            continue;
        }
        if matches!(byte, b'\'' | b'"' | b'`') {
            quote = Some(byte);
        } else if byte == b'(' {
            depth = depth.saturating_add(1);
        } else if byte == b')' {
            depth = depth.checked_sub(1)?;
            if depth == 0 {
                return Some((&script[open_paren + 1..index], index + 1));
            }
        }
    }
    None
}

fn js_string_field(input: &str, field: &str) -> Option<String> {
    let mut search_from = 0;
    while let Some(relative) = input[search_from..].find(field) {
        let start = search_from + relative;
        let before_ok = start == 0
            || !input.as_bytes()[start - 1].is_ascii_alphanumeric()
                && input.as_bytes()[start - 1] != b'_';
        let mut cursor = start + field.len();
        let after_ok = input
            .as_bytes()
            .get(cursor)
            .is_none_or(|byte| !byte.is_ascii_alphanumeric() && *byte != b'_');
        if !before_ok || !after_ok {
            search_from = cursor;
            continue;
        }
        while input
            .as_bytes()
            .get(cursor)
            .is_some_and(u8::is_ascii_whitespace)
        {
            cursor += 1;
        }
        if input.as_bytes().get(cursor) != Some(&b':') {
            search_from = cursor;
            continue;
        }
        cursor += 1;
        while input
            .as_bytes()
            .get(cursor)
            .is_some_and(u8::is_ascii_whitespace)
        {
            cursor += 1;
        }
        let quote = *input.as_bytes().get(cursor)?;
        if !matches!(quote, b'\'' | b'"' | b'`') {
            return None;
        }
        let value_start = cursor;
        cursor += 1;
        let mut escaped = false;
        while let Some(&byte) = input.as_bytes().get(cursor) {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == quote {
                let encoded = &input[value_start..=cursor];
                if quote == b'"' {
                    return serde_json::from_str(encoded).ok();
                }
                return Some(
                    encoded[1..encoded.len() - 1]
                        .replace("\\'", "'")
                        .replace("\\`", "`"),
                );
            }
            cursor += 1;
        }
        return None;
    }
    None
}

#[cfg(unix)]
fn file_identity(metadata: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Some((metadata.dev(), metadata.ino()))
}

#[cfg(not(unix))]
fn file_identity(_metadata: &fs::Metadata) -> Option<(u64, u64)> {
    None
}

fn read_thread_activity(
    path: &Path,
    cache: &Arc<Mutex<HashMap<PathBuf, CachedActivity>>>,
) -> Result<ThreadActivity> {
    let metadata =
        fs::metadata(path).with_context(|| format!("failed to inspect {}", path.display()))?;
    let file_len = metadata.len();
    let updated_at_ms = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
        .unwrap_or(0);
    let cached = cache.lock().ok().and_then(|cache| cache.get(path).cloned());
    if let Some(cached) = cached
        .as_ref()
        .filter(|cached| cached.processed_len == file_len)
    {
        return Ok(ThreadActivity {
            delegation: cached.delegation.clone(),
            file_len,
            updated_at_ms,
            active_turn_id: cached.active_turn_id.clone(),
            active_turn_started_at_ms: cached.active_turn_started_at_ms,
            phase: activity_phase(&cached.active_turn_id, &cached.active_tools),
            active_tool: cached.active_tools.last().map(|(_, name)| name.clone()),
            active_tool_call_id: cached
                .active_tools
                .last()
                .map(|(call_id, _)| call_id.clone()),
            turn_token_usage: cached
                .active_turn_id
                .as_ref()
                .and(cached.total_usage)
                .map(|usage| usage.since(cached.turn_usage_baseline)),
            thread_token_usage: cached.total_usage,
            model_context_window: cached.model_context_window,
            model: cached.model.clone(),
            reasoning_effort: cached.reasoning_effort.clone(),
        });
    }

    let cached = cached.filter(|_| !compressed(path));
    let mut delegation = cached
        .as_ref()
        .filter(|c| c.processed_len <= file_len)
        .map(|c| c.delegation.clone())
        .unwrap_or_default();
    let (
        start,
        mut active_turn_id,
        mut active_turn_started_at_ms,
        mut active_tools,
        mut total_usage,
        mut turn_usage_baseline,
        mut model_context_window,
        mut model,
        mut reasoning_effort,
    ) = cached
        .filter(|cached| cached.processed_len <= file_len)
        .map(|cached| {
            (
                cached.processed_len,
                cached.active_turn_id,
                cached.active_turn_started_at_ms,
                cached.active_tools,
                cached.total_usage,
                cached.turn_usage_baseline,
                cached.model_context_window,
                cached.model,
                cached.reasoning_effort,
            )
        })
        .unwrap_or((
            0,
            None,
            None,
            Vec::new(),
            None,
            TokenUsageBreakdown::default(),
            None,
            None,
            None,
        ));
    let mut reader = BufReader::new(rollout_reader(path, start)?);
    let mut processed_len = start;
    loop {
        let mut line = String::new();
        let bytes = match reader.read_line(&mut line) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::InvalidData => break,
            Err(error) => {
                return Err(error).with_context(|| format!("failed to read {}", path.display()));
            }
        };
        if bytes == 0 || !line.ends_with('\n') {
            break;
        }
        processed_len = processed_len.saturating_add(bytes as u64);
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        delegation.observe(&record);
        update_activity(
            &record,
            &mut active_turn_id,
            &mut active_turn_started_at_ms,
            &mut active_tools,
            &mut total_usage,
            &mut turn_usage_baseline,
            &mut model_context_window,
            &mut model,
            &mut reasoning_effort,
        );
    }
    if let Ok(mut cache) = cache.lock() {
        cache.insert(
            path.to_path_buf(),
            CachedActivity {
                delegation: delegation.clone(),
                processed_len: if compressed(path) { file_len } else { processed_len },
                active_turn_id: active_turn_id.clone(),
                active_turn_started_at_ms,
                active_tools: active_tools.clone(),
                total_usage,
                turn_usage_baseline,
                model_context_window,
                model: model.clone(),
                reasoning_effort: reasoning_effort.clone(),
            },
        );
    }
    Ok(ThreadActivity {
        delegation,
        file_len,
        updated_at_ms,
        phase: activity_phase(&active_turn_id, &active_tools),
        active_tool: active_tools.last().map(|(_, name)| name.clone()),
        active_tool_call_id: active_tools.last().map(|(call_id, _)| call_id.clone()),
        turn_token_usage: active_turn_id
            .as_ref()
            .and(total_usage)
            .map(|usage| usage.since(turn_usage_baseline)),
        thread_token_usage: total_usage,
        model_context_window,
        model,
        reasoning_effort,
        active_turn_id,
        active_turn_started_at_ms,
    })
}

fn activity_phase(
    active_turn_id: &Option<String>,
    active_tools: &[(String, String)],
) -> Option<String> {
    active_turn_id.as_ref()?;
    Some(if active_tools.is_empty() {
        "model".to_owned()
    } else {
        "tool".to_owned()
    })
}

fn update_activity(
    record: &Value,
    active_turn_id: &mut Option<String>,
    active_turn_started_at_ms: &mut Option<u64>,
    active_tools: &mut Vec<(String, String)>,
    total_usage: &mut Option<TokenUsageBreakdown>,
    turn_usage_baseline: &mut TokenUsageBreakdown,
    model_context_window: &mut Option<u64>,
    model: &mut Option<String>,
    reasoning_effort: &mut Option<String>,
) {
    if record.get("type").and_then(Value::as_str) == Some("turn_context") {
        if let Some(value) = record.pointer("/payload/model").and_then(Value::as_str) {
            *model = Some(value.to_owned());
            *reasoning_effort = record
                .pointer("/payload/effort")
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
        return;
    }
    if record.get("type").and_then(Value::as_str) == Some("response_item") {
        let payload = &record["payload"];
        let payload_type = payload.get("type").and_then(Value::as_str);
        let call_id = payload
            .get("call_id")
            .or_else(|| payload.get("id"))
            .and_then(Value::as_str);
        match payload_type {
            // A committed input starts another model step within the same turn.
            Some("message") if payload["role"] == "user" => active_tools.clear(),
            Some("custom_tool_call" | "function_call") => {
                if let Some(call_id) = call_id {
                    active_tools.retain(|(existing, _)| existing != call_id);
                    active_tools.push((
                        call_id.to_owned(),
                        payload
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_owned(),
                    ));
                }
            }
            Some("custom_tool_call_output" | "function_call_output") => {
                if let Some(call_id) = call_id {
                    active_tools.retain(|(existing, _)| existing != call_id);
                }
            }
            _ => {}
        }
        return;
    }
    if record.get("type").and_then(Value::as_str) != Some("event_msg") {
        return;
    }
    let payload = &record["payload"];
    let event_type = payload.get("type").and_then(Value::as_str);
    let turn_id = payload.get("turn_id").and_then(Value::as_str);
    match event_type {
        Some("task_started") => {
            *active_turn_id = turn_id.map(str::to_owned);
            *active_turn_started_at_ms = record
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(|timestamp| {
                    time::OffsetDateTime::parse(
                        timestamp,
                        &time::format_description::well_known::Rfc3339,
                    )
                    .ok()
                })
                .and_then(|timestamp| {
                    u64::try_from(timestamp.unix_timestamp_nanos() / 1_000_000).ok()
                });
            active_tools.clear();
            *turn_usage_baseline = total_usage.unwrap_or_default();
        }
        Some("token_count") => {
            if let Some(usage) = payload.pointer("/info/total_token_usage") {
                *total_usage = Some(TokenUsageBreakdown::from_rollout(usage));
            }
            *model_context_window = payload
                .pointer("/info/model_context_window")
                .and_then(Value::as_u64)
                .or(*model_context_window);
        }
        Some("task_complete" | "turn_aborted")
            if turn_id.is_none() || turn_id == active_turn_id.as_deref() =>
        {
            *active_turn_id = None;
            *active_turn_started_at_ms = None;
            active_tools.clear();
        }
        _ => {}
    }
}

fn first_user_message_title(record: &Value) -> Option<String> {
    if record.get("type").and_then(Value::as_str) != Some("response_item") {
        return None;
    }
    let payload = &record["payload"];
    if payload.get("type").and_then(Value::as_str) != Some("message")
        || payload.get("role").and_then(Value::as_str) != Some("user")
    {
        return None;
    }

    let text = payload
        .get("content")?
        .as_array()?
        .iter()
        .filter_map(|item| item.get("text").and_then(Value::as_str))
        .filter_map(real_user_text)
        .collect::<Vec<_>>()
        .join(" ");
    let title = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if title.is_empty() {
        None
    } else {
        Some(title.chars().take(120).collect())
    }
}

fn real_user_text(text: &str) -> Option<&str> {
    let text = text.strip_prefix(crate::delegation::TASK_NOTICE).unwrap_or(text);
    let trimmed = text.trim();
    if trimmed.starts_with("# Files mentioned by the user:") {
        return text
            .split_once("## My request:")
            .map(|(_, request)| request.trim())
            .filter(|request| !request.is_empty());
    }
    if trimmed.starts_with(
        "The following is the Codex agent history whose request action you are assessing.",
    ) {
        return text
            .split_once("\n[1] user:")
            .map(|(_, transcript)| transcript)
            .and_then(|transcript| transcript.split_once("\n\n[2]").map(|(request, _)| request))
            .map(str::trim)
            .filter(|request| !request.is_empty());
    }
    if let Some(request) = trimmed.strip_prefix("[1] user:") {
        return (!request.trim().is_empty()).then_some(request.trim());
    }
    let injected = trimmed.starts_with(">>> TRANSCRIPT DELTA START")
        || trimmed.starts_with(">>> TRANSCRIPT START")
        || trimmed.starts_with("<recommended_plugins>")
        || trimmed.starts_with("# AGENTS.md instructions")
        || trimmed.starts_with("<environment_context>")
        || trimmed.starts_with("<permissions instructions>")
        || trimmed.starts_with("<skills_instructions>")
        || trimmed.starts_with("<collaboration_mode>")
        || trimmed.starts_with("<multi_agent_mode>")
        || trimmed.starts_with("<image name=")
        || trimmed == "</image>";
    (!injected && !trimmed.is_empty()).then_some(trimmed)
}

fn string_field(value: &Value, name: &str) -> Option<String> {
    value.get(name).and_then(Value::as_str).map(str::to_owned)
}

fn is_internal_source(source: &Value) -> bool {
    source
        .as_object()
        .is_some_and(|source| source.contains_key("subagent"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static FIXTURE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn thread_usage_deduplicates_new_and_legacy_records_and_filters_time() {
        let fixture = Fixture::new();
        fixture.write_rollout("rollout-thread-usage.jsonl", &[
            r#"{"type":"session_meta","payload":{"id":"thread-usage","cwd":"/tmp/project"}}"#,
            r#"{"type":"turn_context","payload":{"turn_id":"turn-a","model":"gpt-6-luna","effort":"medium"}}"#,
            r#"{"timestamp":"2026-08-30T00:00:01Z","type":"token_usage_record","payload":{"turn_id":"turn-a","response_id":"r1","thread_token_usage":{"total_tokens":100,"input_tokens":80,"output_tokens":20}}}"#,
            r#"{"timestamp":"2026-08-30T00:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":100,"input_tokens":80,"output_tokens":20}}}}"#,
            r#"{"timestamp":"2026-08-30T00:00:02Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":130,"input_tokens":105,"output_tokens":25}}}}"#,
            r#"{"type":"turn_context","payload":{"turn_id":"turn-b","model":"gpt-6.1-sol","effort":"high"}}"#,
            r#"{"timestamp":"2026-08-30T00:00:03Z","type":"token_usage_record","payload":{"turn_id":"turn-b","response_id":"r2","thread_token_usage":{"total_tokens":180,"input_tokens":145,"output_tokens":35}}}"#,
            r#"{"timestamp":"2026-08-30T00:00:03Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":180,"input_tokens":145,"output_tokens":35}}}}"#,
        ]);
        let store = SessionStore::new(fixture.path.clone());
        let usage = store
            .thread_usage(
                "thread-usage",
                Some("2026-08-30T00:00:02Z"),
                Some("2026-08-30T00:00:04Z"),
                0,
                1,
            )
            .unwrap()
            .unwrap();
        assert_eq!(usage["current"]["total_tokens"], 180);
        assert_eq!(usage["selected"]["total_tokens"], 80);
        assert_eq!(usage["records_total"], 1);
        assert_eq!(usage["records"][0]["response_id"], "r2");
        assert!(usage["model_effort_usage"].get("gpt-6-luna").is_none());
        assert_eq!(
            usage["model_effort_usage"]["gpt-6.1-sol"]["high"]["total_tokens"],
            80
        );
        assert_eq!(usage["has_more"], false);
        let second_page = store
            .thread_usage(
                "thread-usage",
                Some("2026-08-30T00:00:02Z"),
                Some("2026-08-30T00:00:04Z"),
                1,
                1,
            )
            .unwrap()
            .unwrap();
        assert_eq!(second_page["records"].as_array().unwrap().len(), 0);
        assert_eq!(second_page["selected"]["total_tokens"], 80);
        assert_eq!(second_page["has_more"], false);
        assert!(store
            .thread_usage(
                "thread-usage",
                Some("2026-08-30T00:00:04Z"),
                Some("2026-08-30T00:00:02Z"),
                0,
                1
            )
            .is_err());
    }

    #[test]
    fn thread_usage_ignores_offset_legacy_counters_and_deduplicates_responses() {
        let fixture = Fixture::new();
        fixture.write_rollout("rollout-offset-usage.jsonl", &[
            r#"{"type":"session_meta","payload":{"id":"offset-usage","cwd":"/tmp/project"}}"#,
            r#"{"type":"turn_context","payload":{"turn_id":"turn-a","model":"gpt-6-luna","effort":"medium"}}"#,
            r#"{"timestamp":"2026-08-30T00:00:01Z","type":"token_usage_record","payload":{"turn_id":"turn-a","response_id":"r1","usage":{"total_tokens":100,"input_tokens":80,"output_tokens":20},"thread_token_usage":{"total_tokens":100,"input_tokens":80,"output_tokens":20}}}"#,
            r#"{"timestamp":"2026-08-30T00:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":90}}}}"#,
            r#"{"timestamp":"2026-08-30T00:00:02Z","type":"token_usage_record","payload":{"turn_id":"turn-a","response_id":"r2","usage":{"total_tokens":50,"input_tokens":40,"output_tokens":10},"thread_token_usage":{"total_tokens":150,"input_tokens":120,"output_tokens":30}}}"#,
            r#"{"timestamp":"2026-08-30T00:00:02Z","type":"token_usage_record","payload":{"turn_id":"turn-a","response_id":"r2","usage":{"total_tokens":50,"input_tokens":40,"output_tokens":10},"thread_token_usage":{"total_tokens":150,"input_tokens":120,"output_tokens":30}}}"#,
            r#"{"timestamp":"2026-08-30T00:00:02Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":140}}}}"#,
        ]);
        let usage = SessionStore::new(fixture.path.clone())
            .thread_usage("offset-usage", None, None, 0, 10)
            .unwrap()
            .unwrap();
        assert_eq!(usage["current"]["total_tokens"], 150);
        assert_eq!(
            usage["model_effort_usage"]["gpt-6-luna"]["medium"]["total_tokens"],
            150
        );
        assert_eq!(usage["records_total"], 2);
        assert_eq!(usage["current_source"], "token_usage_record.usage");
    }

    #[test]
    fn thread_statistics_uses_response_usage_once_after_legacy_events() {
        let mut statistics = ThreadStatistics {
            active_model: Some("gpt-6-luna".to_owned()),
            active_effort: Some("medium".to_owned()),
            ..ThreadStatistics::default()
        };
        statistics.record_token_usage(TokenUsageBreakdown {
            total_tokens: 90,
            ..Default::default()
        });
        let usage = TokenUsageBreakdown {
            total_tokens: 100,
            ..Default::default()
        };
        statistics.record_response_usage(Some("r1"), usage);
        statistics.record_token_usage(TokenUsageBreakdown {
            total_tokens: 90,
            ..Default::default()
        });
        statistics.record_response_usage(Some("r1"), usage);
        statistics.record_response_usage(
            Some("r2"),
            TokenUsageBreakdown {
                total_tokens: 50,
                ..Default::default()
            },
        );
        assert_eq!(statistics.total_tokens, 150);
        assert_eq!(
            statistics.model_effort_usage["gpt-6-luna"]["medium"].total_tokens,
            150
        );
    }

    #[test]
    fn session_statistics_attribute_token_deltas_to_each_model() {
        let fixture = Fixture::new();
        let path = fixture.write_rollout(
            "rollout-model-usage.jsonl",
            &[
                r#"{"type":"session_meta","payload":{"id":"thread-model-usage","cwd":"/tmp/project"}}"#,
                r#"{"type":"turn_context","payload":{"model":"model-a"}}"#,
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":100,"input_tokens":80,"output_tokens":20}}}}"#,
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":100,"input_tokens":80,"output_tokens":20}}}}"#,
                r#"{"type":"turn_context","payload":{"model":"model-b"}}"#,
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":160,"input_tokens":130,"output_tokens":30}}}}"#,
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":200,"input_tokens":165,"output_tokens":35}}}}"#,
                r#"{"type":"turn_context","payload":{"model":"model-a"}}"#,
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":230,"input_tokens":190,"output_tokens":40}}}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        let (_, _, first) = store
            .read_message_page_profiled("thread-model-usage", None, 10)
            .unwrap()
            .unwrap();
        assert_eq!(first.statistics.total_tokens, 230);
        assert_eq!(first.statistics.model_usage["model-a"].total_tokens, 130);
        assert_eq!(first.statistics.model_usage["model-b"].total_tokens, 100);
        assert_eq!(first.statistics.model_usage["model-b"].input_tokens, 85);
        let (_, _, cached) = store
            .read_message_page_profiled("thread-model-usage", None, 10)
            .unwrap()
            .unwrap();
        assert_eq!(cached.statistics.model_usage, first.statistics.model_usage);
        writeln!(
            OpenOptions::new().append(true).open(path).unwrap(),
            "{}",
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":250,"input_tokens":205,"output_tokens":45}}}}"#
        )
        .unwrap();
        let (_, _, updated) = store
            .read_message_page_profiled("thread-model-usage", None, 10)
            .unwrap()
            .unwrap();
        assert_eq!(updated.statistics.model_usage["model-a"].total_tokens, 150);
        assert_eq!(updated.statistics.model_usage["model-b"].total_tokens, 100);
    }

    #[test]
    fn session_statistics_attribute_token_deltas_to_model_and_effort() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-model-effort-usage.jsonl",
            &[
                r#"{"type":"session_meta","payload":{"id":"thread-model-effort","cwd":"/tmp/project"}}"#,
                r#"{"type":"turn_context","payload":{"model":"model-a","effort":"medium"}}"#,
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":100,"input_tokens":80,"output_tokens":20}}}}"#,
                r#"{"type":"turn_context","payload":{"model":"model-a","effort":"high"}}"#,
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":160,"input_tokens":130,"output_tokens":30}}}}"#,
                r#"{"type":"turn_context","payload":{"model":"model-a"}}"#,
                r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":180,"input_tokens":145,"output_tokens":35}}}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        let (_, _, page) = store
            .read_message_page_profiled("thread-model-effort", None, 10)
            .unwrap()
            .unwrap();
        assert_eq!(page.statistics.model_usage["model-a"].total_tokens, 180);
        let efforts = &page.statistics.model_effort_usage["model-a"];
        assert_eq!(efforts["medium"].total_tokens, 100);
        assert_eq!(efforts["high"].total_tokens, 60);
        assert_eq!(efforts["unknown"].total_tokens, 20);
    }

    #[test]
    fn token_usage_windows_count_deltas_once_in_their_event_window() {
        let fixture = Fixture::new();
        fixture.write_rollout("rollout-usage.jsonl", &[
            r#"{"timestamp":"2026-09-01T00:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":100,"input_tokens":80,"output_tokens":20}}}}"#,
            r#"{"timestamp":"2026-09-25T00:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":180,"input_tokens":140,"output_tokens":40}}}}"#,
            r#"{"timestamp":"2026-10-08T00:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":210,"input_tokens":160,"output_tokens":50}}}}"#,
            r#"{"timestamp":"2026-10-08T00:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":210,"input_tokens":160,"output_tokens":50}}}}"#,
            r#"{"timestamp":"2026-10-09T00:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":5,"input_tokens":4,"output_tokens":1}}}}"#,
        ]);
        let now = rollout_timestamp_seconds("2026-10-10T12:00:00Z").unwrap();
        let usage = SessionStore::new(fixture.path.clone())
            .scan_token_usage_windows(now)
            .unwrap();
        assert_eq!(usage.thirty_days.total_tokens, 115);
        assert_eq!(usage.seven_days.total_tokens, 35);
        assert_eq!(usage.seven_days.input_tokens, 24);
        assert_eq!(
            rollout_timestamp_seconds("1970-01-01T01:00:00+01:00"),
            Some(0)
        );
    }

    #[test]
    fn repairs_a_duplicate_rollout_ordinal_without_dropping_events() {
        let fixture = Fixture::new();
        let path = fixture.write_rollout(
            "rollout-ordinal.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","ordinal":0,"type":"session_meta","payload":{"id":"thread-ordinal","cwd":"/tmp/project"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","ordinal":1,"type":"event_msg","payload":{"type":"token_count"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","ordinal":1,"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:03Z","ordinal":2,"type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1"}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        let (_, _, profile) = store
            .read_message_page_profiled("thread-ordinal", None, 30)
            .unwrap()
            .unwrap();
        assert!(profile.ordinal_repair_required);
        let report = store.repair_thread_ordinals("thread-ordinal").unwrap();
        assert_eq!(report.repaired_files, 1);
        assert_eq!(report.renumbered_records, 2);
        assert_eq!(report.backups.len(), 1);
        assert!(report.backups[0].exists());
        let records = BufReader::new(File::open(&path).unwrap())
            .lines()
            .map(|line| serde_json::from_str::<Value>(&line.unwrap()).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            records
                .iter()
                .map(|record| record["ordinal"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            [0, 1, 2, 3]
        );
        assert_eq!(records[2]["payload"]["type"], "task_started");
        let (_, _, profile) = store
            .read_message_page_profiled("thread-ordinal", None, 30)
            .unwrap()
            .unwrap();
        assert!(!profile.ordinal_repair_required);
    }

    #[test]
    fn completed_turn_attaches_usage_since_the_turn_started() {
        let mut messages = Vec::new();
        let mut pending = PendingTurnMetadata::default();
        let mut statistics = ThreadStatistics {
            total_tokens: 1050,
            input_tokens: 1000,
            cached_input_tokens: 800,
            output_tokens: 50,
            ..ThreadStatistics::default()
        };
        update_turn_metadata(
            &json!({"payload":{"type":"task_started", "turn_id":"turn-1"}}),
            &mut messages,
            &mut pending,
            &mut statistics,
        );
        messages.push(ThreadMessage {
            tools_completed_at: None,
            origin: Default::default(),
            timestamp: None,
            id: Some("answer".to_owned()),
            turn_id: Some("turn-1".to_owned()),
            role: "assistant".to_owned(),
            phase: Some("final_answer".to_owned()),
            content: vec![json!({"type":"output_text", "text":"done"})],
            tools: Vec::new(),
        });
        update_turn_metadata(
            &json!({"payload":{"type":"token_count", "info":{"total_token_usage":{
                "input_tokens":1200,
                "cached_input_tokens":900,
                "output_tokens":80,
                "reasoning_output_tokens":20,
                "total_tokens":1280
            }}}}),
            &mut messages,
            &mut pending,
            &mut statistics,
        );
        update_turn_metadata(
            &json!({"timestamp":"2026-09-09T00:00:00Z", "payload":{"type":"task_complete", "turn_id":"turn-1"}}),
            &mut messages,
            &mut pending,
            &mut statistics,
        );

        let usage = messages[0].content.last().unwrap();
        assert_eq!(usage["type"], "codex_bridge_turn_usage");
        assert_eq!(usage["total_tokens"], 230);
        assert_eq!(usage["input_tokens"], 200);
        assert_eq!(usage["cached_input_tokens"], 100);
        assert_eq!(usage["output_tokens"], 30);
        assert!(pending.usage.is_none());
        assert_eq!(statistics.turns, 1);
        assert_eq!(statistics.completed_turns, 1);
        assert_eq!(statistics.total_tokens, 1280);
    }

    #[test]
    fn parent_progress_follows_the_child_without_a_parent_wait() {
        let fixture = Fixture::new();
        let path = fixture.write_rollout("rollout-parent.jsonl", &[
            r#"{"type":"session_meta","payload":{"id":"parent","cwd":"/tmp/project"}}"#,
            r#"{"timestamp":"2026-08-30T01:00:01Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"SubAgentActivity","kind":"interacted","id":"event1","agent_thread_id":"worker","agent_path":"/root/worker"}}}"#,
        ]);
        let child = fixture.write_rollout("rollout-worker.jsonl", &[
            r#"{"type":"session_meta","payload":{"id":"worker","cwd":"/tmp/project","agent_path":"/root/worker","source":{"subagent":{"thread_spawn":{"parent_thread_id":"parent"}}}}}"#,
            r#"{"type":"session_meta","payload":{"id":"parent","cwd":"/tmp/project","source":"vscode"}}"#,
            r#"{"timestamp":"2026-08-30T01:00:02Z","type":"event_msg","payload":{"type":"task_started","turn_id":"t"}}"#,
            r#"{"timestamp":"2026-08-30T01:00:03Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"shell","input":"await tools.write_stdin({session_id:1,chars:\"\"})"}}"#,
        ]);
        let store = SessionStore::new(fixture.path.clone());
        let parent = read_thread_activity(&path, &store.activity_cache).unwrap();
        let agents = store.subagent_progress(&parent);
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].status, "running");
        assert_eq!(agents[0].tool.as_deref(), Some("terminal_wait"));
        assert!(agents[0].tool_running);
        writeln!(OpenOptions::new().append(true).open(child).unwrap(), "{}", json!({
            "type":"event_msg","timestamp":"2026-08-30T01:00:04Z","payload":{"type":"task_complete","turn_id":"t"}
        })).unwrap();
        assert_eq!(store.subagent_progress(&parent)[0].status, "completed");
    }

    #[test]
    fn committed_steer_retires_tools_without_ending_turn() {
        let mut turn = Some("same-turn".to_owned());
        let mut tools = vec![("old".to_owned(), "exec_command".to_owned())];
        update_activity(
            &json!({"type":"response_item","payload":{"type":"message","role":"user"}}),
            &mut turn, &mut None, &mut tools, &mut None, &mut TokenUsageBreakdown::default(),
            &mut None, &mut None, &mut None,
        );
        assert_eq!(turn.as_deref(), Some("same-turn"));
        assert!(tools.is_empty());
    }

    #[test]
    fn activity_recovers_live_turn_and_thread_token_usage() {
        let mut active_turn_id = None;
        let mut active_turn_started_at_ms = None;
        let mut active_tools = Vec::new();
        let mut total_usage = None;
        let mut baseline = TokenUsageBreakdown::default();
        let mut model_context_window = None;
        let mut model = None;
        let mut reasoning_effort = None;
        {
            let mut apply = |record: Value| {
                update_activity(
                    &record,
                    &mut active_turn_id,
                    &mut active_turn_started_at_ms,
                    &mut active_tools,
                    &mut total_usage,
                    &mut baseline,
                    &mut model_context_window,
                    &mut model,
                    &mut reasoning_effort,
                );
            };
            apply(
                json!({"type":"event_msg","payload":{"type":"token_count","info":{
                    "total_token_usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":50,"total_tokens":1050},
                    "model_context_window":258400
                }}}),
            );
            apply(
                json!({"timestamp":"2026-08-30T01:00:02Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-2"}}),
            );
            apply(json!({"type":"response_item","payload":{
                "type":"custom_tool_call","call_id":"call-live","name":"exec_command"
            }}));
            apply(
                json!({"type":"event_msg","payload":{"type":"token_count","info":{
                    "total_token_usage":{"input_tokens":1200,"cached_input_tokens":900,"cache_write_input_tokens":12,"output_tokens":80,"reasoning_output_tokens":20,"total_tokens":1280},
                    "model_context_window":258400
                }}}),
            );
        }

        assert_eq!(active_turn_id.as_deref(), Some("turn-2"));
        assert_eq!(active_turn_started_at_ms, Some(1_788_051_602_000));
        assert_eq!(
            active_tools.last(),
            Some(&("call-live".to_owned(), "exec_command".to_owned()))
        );
        assert_eq!(total_usage.unwrap().total_tokens, 1280);
        assert_eq!(total_usage.unwrap().since(baseline).total_tokens, 230);
        assert_eq!(
            total_usage.unwrap().since(baseline).cached_input_tokens,
            100
        );
        assert_eq!(model_context_window, Some(258400));
    }

    #[test]
    fn completed_context_compaction_becomes_a_special_turn_message() {
        let mut messages = Vec::new();
        let mut pending = PendingTurnMetadata {
            turn_id: Some("turn-compact".to_owned()),
            ..PendingTurnMetadata::default()
        };
        update_turn_metadata(
            &json!({
                "timestamp":"2026-09-14T00:00:10Z",
                "payload":{
                    "type":"item_completed",
                    "turn_id":"turn-compact",
                    "item":{"type":"ContextCompaction","id":"compact-1"},
                    "started_at_ms":1_000,
                    "completed_at_ms":10_000
                }
            }),
            &mut messages,
            &mut pending,
            &mut ThreadStatistics::default(),
        );

        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].id.as_deref(), Some("compact-1"));
        assert_eq!(messages[0].turn_id.as_deref(), Some("turn-compact"));
        assert_eq!(messages[0].phase.as_deref(), Some("context_compaction"));
        assert_eq!(
            messages[0].content[0]["type"],
            "codex_bridge_context_compaction"
        );
        assert_eq!(messages[0].content[0]["completed_at_ms"], 10_000);
    }

    struct Fixture {
        path: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = env::temp_dir().join(format!(
                "codex-bridge-session-test-{}-{nonce}-{}",
                std::process::id(),
                FIXTURE_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(path.join("sessions/2026/08/30")).unwrap();
            Self { path }
        }

        fn write_rollout(&self, name: &str, records: &[&str]) -> PathBuf {
            let path = self.path.join("sessions/2026/08/30").join(name);
            let mut file = File::create(&path).unwrap();
            for record in records {
                writeln!(file, "{record}").unwrap();
            }
            path
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn init_git_repo(path: &Path, branch: &str) {
        fs::create_dir_all(path).unwrap();
        let status = Command::new("git")
            .args(["init", "--quiet", "--initial-branch", branch])
            .current_dir(path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn parent_prompts_survive_incremental_reads_and_exclude_other_agents() {
        let fixture = Fixture::new();
        let store = SessionStore::new(fixture.path.clone());
        let path = fixture.write_rollout("child.jsonl", &[
            r#"{"type":"session_meta","payload":{"source":{"subagent":{"thread_spawn":{"agent_path":"/root/worker"}}}}}"#,
        ]);
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let incoming = |id, author, content: Value| json!({"type":"response_item","payload":{
            "type":"agent_message","id":id,"author":author,"recipient":"/root/worker","content":content
        }});
        let text = json!([{"type":"input_text","text":"Message Type: NEW_TASK\nSender: /root\nPayload:\nfirst\nsecond"}]);
        let task = incoming("initial", "/root", text.clone());
        writeln!(file, "{task}").unwrap();
        writeln!(file, "{}", incoming("sibling", "/root/other", text)).unwrap();
        let (_, initial) = store.messages_for_path_profiled(&path).unwrap();
        assert_eq!(initial.parent_prompts.len(), 1);
        assert_eq!(initial.parent_prompts[0]["text"], "first\nsecond");
        assert_eq!(initial.parent_prompts[0]["kind"], "NEW_TASK");

        writeln!(file, "{task}").unwrap();
        let followup = incoming("next", "/root", json!([
            {"type":"input_text","text":"Message Type: MESSAGE\nPayload:\n"},
            {"type":"encrypted_content","encrypted_content":"opaque test fixture"}
        ]));
        writeln!(file, "{followup}").unwrap();
        for expected_cache in ["incremental", "memory_hit"] {
            let (_, updated) = store.messages_for_path_profiled(&path).unwrap();
            assert_eq!(updated.cache, expected_cache);
            assert_eq!(updated.parent_prompts.len(), 2);
            let prompt = &updated.parent_prompts[1];
            assert_eq!(prompt["encrypted"], true);
            assert_eq!(prompt["text"], "");
            assert!(!prompt.to_string().contains("opaque"));
        }
    }

    #[test]
    fn delegation_native_and_text_history_survive_incremental_reads() {
        let fixture = Fixture::new();
        let store = SessionStore::new(fixture.path.clone());
        let source = "00000000-0000-4000-8000-000000000001";
        let wire = crate::delegation::envelope(source, "a < b & c");
        let native = json!({"type":"response_item","payload":{"type":"function_call_output","namespace":"codex_app","name":"send_message_to_thread","output":wire,"id":"delivery"}});
        let path = fixture.write_rollout("delivered.jsonl",&[
            &json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn","root_turn_id":"root","parent_turn_id":"parent"}}).to_string(),
            &native.to_string(),
        ]);
        let first = store.messages_for_path(&path).unwrap();
        assert_eq!(first.len(), 1);
        let m = &first[0];
        assert_eq!(m.origin.source_thread_id.as_deref(), Some(source));
        assert_eq!(m.origin.parent_turn_id.as_deref(), Some("parent"));
        assert_eq!(m.origin.root_turn_id.as_deref(), Some("root"));
        assert_eq!(m.turn_id.as_deref(), Some("turn"));
        assert_eq!(m.content[0]["text"], "a < b & c");
        let mut writer = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(writer, "{native}").unwrap();
        let mut other = native.clone();
        other["payload"]["id"] = json!("ignored");
        other["payload"]["namespace"] = json!("other");
        writeln!(writer, "{other}").unwrap();
        writeln!(writer,"{}",json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":wire}]}})).unwrap();
        let messages = store.messages_for_path(&path).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].origin, m.origin);
        assert_eq!(messages[1].content[0]["text"], "a < b & c");
    }

    #[test]
    fn fork_reads_only_inherited_prefix_and_appends_child_once() {
        let fixture = Fixture::new();
        let parent = fixture.write_rollout("rollout-parent.jsonl", &[
            r#"{"ordinal":0,"type":"session_meta","payload":{"id":"parent","cwd":"/tmp/project","source":"vscode"}}"#,
            r#"{"ordinal":1,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"before"}]}}"#,
            r#"{"ordinal":2,"type":"response_item","payload":{"type":"function_call","call_id":"call","name":"exec_command","arguments":"{}"}}"#,
            r#"{"ordinal":3,"type":"response_item","payload":{"type":"function_call_output","call_id":"call","output":"ok"}}"#,
            r#"{"ordinal":4,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"excluded"}]}}"#,
        ]);
        let bytes = fs::read(&parent).unwrap();
        fs::write(parent.with_extension("jsonl.zst"), zstd::encode_all(&bytes[..], 1).unwrap()).unwrap();
        fs::remove_file(parent).unwrap();
        let child = fixture.write_rollout("rollout-child.jsonl", &[
            r#"{"ordinal":4,"type":"session_meta","payload":{"id":"child","cwd":"/tmp/project","source":"vscode","history_base":{"thread_id":"parent","end_ordinal_exclusive":4}}}"#,
            r#"{"ordinal":5,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"child"}]}}"#,
        ]);
        let store = SessionStore::new(fixture.path.clone());
        let snapshot = store.read_thread("child").unwrap().unwrap();
        assert_eq!(snapshot.messages.len(), 3);
        assert_eq!(snapshot.messages[1].tools[0].output, Some(json!("ok")));
        let mut file = fs::OpenOptions::new().append(true).open(child).unwrap();
        std::io::Write::write_all(&mut file, br#"{"ordinal":6,"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"}]}}
"#).unwrap();
        let (_, page, _) = store.read_message_page_profiled("child", None, 2).unwrap().unwrap();
        assert_eq!((page.total, page.start), (4, 2));
        assert_eq!(page.messages[1].role, "assistant");
    }

    #[test]
    fn compressed_history_is_read_only_and_yields_to_resumed_rollout() {
        let fixture = Fixture::new();
        let plain = fixture.write_rollout("rollout-cold.jsonl", &[
            r#"{"type":"session_meta","payload":{"id":"cold","cwd":"/tmp/project","source":"vscode"}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"test"}]}}"#,
            r#"{"type":"response_item","payload":{"type":"function_call","call_id":"call","name":"exec_command","arguments":"{}"}}"#,
            r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"call","output":"ok"}}"#,
        ]);
        let bytes = fs::read(&plain).unwrap();
        let packed = plain.with_extension("jsonl.zst");
        fs::write(&packed, zstd::encode_all(&bytes[..], 1).unwrap()).unwrap();
        fs::remove_file(&plain).unwrap();
        let store = SessionStore::new(fixture.path.clone());
        assert_eq!(store.list_threads(false).unwrap().len(), 1);
        let thread = store.read_thread("cold").unwrap().unwrap();
        assert_eq!(thread.thread.rollout_path, packed);
        assert!(ProjectThreadSummary::from(thread.thread).compressed);
        assert_eq!(thread.messages[0].role, "user");
        assert_eq!(thread.messages.last().unwrap().tools[0].output, Some(json!("ok")));
        assert!(store.thread_activity("cold").unwrap().unwrap().active_turn_id.is_none());
        assert!(!plain.exists());
        fs::write(&plain, bytes).unwrap();
        let resumed = store.find_thread("cold").unwrap().unwrap();
        assert_eq!(resumed.rollout_path, plain);
        assert!(!ProjectThreadSummary::from(resumed).compressed);
        assert_eq!(store.scan_threads().unwrap().len(), 1);
        fs::remove_file(&plain).unwrap();
        assert_eq!(store.find_thread("cold").unwrap().unwrap().rollout_path, packed);
        let archive = fixture.path.join("archived_sessions");
        fs::create_dir_all(&archive).unwrap();
        fs::rename(packed, archive.join("rollout-cold.jsonl.zst")).unwrap();
        let fresh = SessionStore::new(fixture.path.clone());
        assert!(fresh.list_threads(false).unwrap().is_empty());
        assert!(fresh.list_threads(true).unwrap()[0].archived);
    }

    #[test]
    fn reads_titles_and_user_assistant_messages_without_internal_records() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-example.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-1","timestamp":"2026-08-30T01:00:00Z","cwd":"/tmp/project","source":"vscode"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"developer-1","role":"developer","content":[{"type":"input_text","text":"internal"}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"message","id":"user-1","role":"user","content":[{"type":"input_text","text":"hello world"}],"internal_chat_message_metadata_passthrough":{"turn_id":"turn-1"}}}"#,
                r#"{"timestamp":"2026-08-30T01:00:03Z","type":"response_item","payload":{"type":"message","id":"assistant-1","role":"assistant","phase":"final","content":[{"type":"output_text","text":"done"}],"internal_chat_message_metadata_passthrough":{"turn_id":"turn-1"}}}"#,
                "{incomplete",
            ],
        );
        fs::write(
            fixture.path.join("session_index.jsonl"),
            concat!(
                r#"{"id":"thread-1","thread_name":"Old title","updated_at":"2026-08-30T01:00:00Z"}"#,
                "\n",
                r#"{"id":"thread-1","thread_name":"Latest title","updated_at":"2026-08-30T02:00:00Z"}"#,
                "\n"
            ),
        )
        .unwrap();

        let store = SessionStore::new(fixture.path.clone());
        let threads = store.list_threads(false).unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0].title.as_deref(), Some("Latest title"));
        assert_eq!(threads[0].cwd, Path::new("/tmp/project"));
        assert_eq!(threads[0].git_branch, None);
        let thread_json = serde_json::to_value(&threads[0]).unwrap();
        assert_eq!(thread_json["cwd"], "/tmp/project");
        assert!(thread_json["git_branch"].is_null());

        let snapshot = store.read_thread("thread-1").unwrap().unwrap();
        assert_eq!(snapshot.messages.len(), 2);
        assert_eq!(snapshot.messages[0].role, "user");
        assert_eq!(snapshot.messages[1].role, "assistant");
        assert_eq!(snapshot.messages[0].turn_id.as_deref(), Some("turn-1"));
        assert_eq!(snapshot.messages[1].turn_id.as_deref(), Some("turn-1"));
        assert_eq!(snapshot.thread.cwd, Path::new("/tmp/project"));
        assert_eq!(snapshot.thread.git_branch, None);
    }

    #[test]
    fn exact_thread_lookup_reuses_an_expired_summary_entry() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-cached.jsonl",
            &[r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-cached","cwd":"/tmp/project","source":"fixture"}}"#],
        );
        let store = SessionStore::new(fixture.path.clone());
        assert_eq!(store.list_threads(false).unwrap().len(), 1);

        let expired_at = Instant::now() - SUMMARY_CACHE_TTL - Duration::from_secs(1);
        store
            .summary_cache
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .refreshed_at = expired_at;

        let thread = store.find_thread("thread-cached").unwrap().unwrap();
        assert_eq!(thread.id, "thread-cached");
        assert_eq!(
            store
                .summary_cache
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .refreshed_at,
            expired_at
        );
    }

    #[test]
    fn exact_thread_lookup_reads_only_the_matching_rollout_on_a_cold_cache() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-thread-direct.jsonl",
            &[r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-direct","cwd":"/tmp/project","source":"fixture"}}"#],
        );
        fixture.write_rollout(
            "rollout-unrelated.jsonl",
            &[r#"{"timestamp":"2026-08-30T02:00:00Z","type":"session_meta","payload":{"id":"thread-unrelated","cwd":"/tmp/other","source":"fixture"}}"#],
        );
        let store = SessionStore::new(fixture.path.clone());

        let thread = store.find_thread("thread-direct").unwrap().unwrap();
        assert_eq!(thread.id, "thread-direct");
        assert!(store.summary_cache.lock().unwrap().is_none());
    }

    #[test]
    fn derived_rollout_with_parent_id_does_not_replace_primary_thread() {
        let fixture = Fixture::new();
        let primary = fixture.write_rollout(
            "rollout-2026-11-12T19-08-42-thread-parent.jsonl",
            &[
                r#"{"type":"session_meta","payload":{"id":"thread-parent","cwd":"/tmp/project"}}"#,
                r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"original"}]}}"#,
            ],
        );
        let derived = fixture.write_rollout(
            "rollout-2026-11-20T12-08-49-thread-parent_thread-child.jsonl",
            &[r#"{"type":"session_meta","payload":{"id":"thread-parent","cwd":"/tmp/project"}}"#],
        );
        let store = SessionStore::new(fixture.path.clone());
        let listed = store.list_threads(false).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].rollout_path, primary);
        let (summary, page) = store
            .read_message_page("thread-parent", None, 10)
            .unwrap()
            .unwrap();
        assert_eq!(summary.rollout_path, primary);
        assert_eq!(page.total, 1);

        let cold_store = SessionStore::new(fixture.path.clone());
        assert_eq!(
            cold_store
                .find_thread("thread-parent")
                .unwrap()
                .unwrap()
                .rollout_path,
            primary
        );

        let db = rusqlite::Connection::open(fixture.path.join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)")
            .unwrap();
        db.execute(
            "INSERT INTO threads VALUES (?1, ?2)",
            ["thread-parent", derived.to_str().unwrap()],
        )
        .unwrap();
        store.invalidate_history_cache(&primary);
        assert_eq!(
            store
                .find_thread("thread-parent")
                .unwrap()
                .unwrap()
                .rollout_path,
            derived
        );
        assert_eq!(store.list_threads(false).unwrap()[0].rollout_path, derived);
        assert_eq!(
            store
                .read_message_page("thread-parent", None, 10)
                .unwrap()
                .unwrap()
                .1
                .total,
            0
        );
    }

    #[test]
    fn reads_latest_composer_settings_from_rollout_records() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-settings.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-settings","cwd":"/tmp/project","model":"gpt-old","effort":"low"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"event_msg","payload":{"thread_settings":{"model":"gpt-new","reasoning_effort":"high"}}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"turn_context","payload":{"model":"gpt-new","effort":"medium"}}"#,
                "{incomplete",
            ],
        );

        let store = SessionStore::new(fixture.path.clone());
        assert_eq!(
            store.composer_settings("thread-settings").unwrap(),
            (Some("gpt-new".to_owned()), Some("medium".to_owned()))
        );
    }

    #[test]
    fn groups_nested_session_directories_under_the_repository_root() {
        let fixture = Fixture::new();
        let workspace = fixture.path.join("workspace");
        init_git_repo(&workspace, "main");
        let first_cwd = workspace.join("crates/one");
        let second_cwd = workspace.join("examples/two");
        fs::create_dir_all(&first_cwd).unwrap();
        fs::create_dir_all(&second_cwd).unwrap();
        let first = format!(
            r#"{{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{{"id":"thread-one","cwd":{},"source":"fixture"}}}}"#,
            serde_json::to_string(&first_cwd).unwrap()
        );
        let second = format!(
            r#"{{"timestamp":"2026-08-30T02:00:00Z","type":"session_meta","payload":{{"id":"thread-two","cwd":{},"source":"fixture"}}}}"#,
            serde_json::to_string(&second_cwd).unwrap()
        );
        fixture.write_rollout("rollout-one.jsonl", &[&first]);
        fixture.write_rollout("rollout-two.jsonl", &[&second]);

        let store = SessionStore::new(fixture.path.clone());
        let projects = store.list_projects(false).unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].path, workspace);
        assert_eq!(projects[0].thread_count, 2);

        let (threads, available) = store
            .list_project_threads(&projects[0].path, false, 0, 1, &["thread-one".to_owned()])
            .unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(available, 2);
        assert_eq!(threads[0].id, "thread-one");
        assert!(threads[0].pinned);
        assert_ne!(threads[0].cwd, projects[0].path);
    }

    #[test]
    fn linked_worktree_sessions_group_under_the_primary_desktop_project() {
        let fixture = Fixture::new();
        let workspace = fixture.path.join("workspace/codexapp-cli");
        let worktree = fixture.path.join("worktrees/allocation/codexapp-cli");
        init_git_repo(&workspace, "main");
        let commit = Command::new("git")
            .args([
                "-c",
                "user.name=Codex Bridge Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "fixture",
            ])
            .current_dir(&workspace)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .status()
            .unwrap();
        assert!(commit.success());
        fs::create_dir_all(worktree.parent().unwrap()).unwrap();
        let added = Command::new("git")
            .args(["worktree", "add", "--quiet", "--detach"])
            .arg(&worktree)
            .arg("HEAD")
            .current_dir(&workspace)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .status()
            .unwrap();
        assert!(added.success());

        let primary = format!(
            r#"{{"timestamp":"2026-09-10T01:00:00Z","type":"session_meta","payload":{{"id":"thread-primary","cwd":{}}}}}"#,
            serde_json::to_string(&workspace).unwrap()
        );
        let linked = format!(
            r#"{{"timestamp":"2026-09-10T02:00:00Z","type":"session_meta","payload":{{"id":"thread-worktree","cwd":{}}}}}"#,
            serde_json::to_string(&worktree).unwrap()
        );
        fixture.write_rollout("rollout-primary.jsonl", &[&primary]);
        fixture.write_rollout("rollout-worktree.jsonl", &[&linked]);
        assert_eq!(
            project_root_for_cwd(&worktree),
            fs::canonicalize(&workspace).unwrap()
        );
        let index = ThreadProjectIndex::from_app_server(
            &serde_json::json!({"data":[{
                "id":"project-1",
                "name":"codexapp-cli",
                "roots":[{"path": workspace}],
            }]}),
            &[
                serde_json::json!({"id":"thread-primary","projectId":"project-1"}),
                serde_json::json!({"id":"thread-worktree","projectId":null}),
            ],
        );
        let projects = SessionStore::new(fixture.path.clone())
            .list_projects_with_index(false, Some(&index))
            .unwrap();
        assert_eq!(projects.len(), 2);
        let project = projects
            .iter()
            .find(|project| project.kind == ProjectKind::Project)
            .unwrap();
        assert_eq!(project.path, workspace);
        assert_eq!(project.thread_count, 2);
        let chats = projects
            .iter()
            .find(|project| project.kind == ProjectKind::Chats)
            .unwrap();
        assert_eq!(chats.path, Path::new(CHATS_PROJECT_PATH));
        assert_eq!(chats.thread_count, 0);
    }

    #[test]
    fn app_server_project_roots_separate_project_threads_from_chats() {
        let fixture = Fixture::new();
        let workspace = fixture.path.join("workspace");
        let chat_workspace = fixture.path.join("temporary-chat");
        init_git_repo(&workspace, "main");
        fs::create_dir_all(&chat_workspace).unwrap();
        let project_thread = format!(
            r#"{{"timestamp":"2026-09-09T01:00:00Z","type":"session_meta","payload":{{"id":"thread-project","cwd":{},"source":"vscode"}}}}"#,
            serde_json::to_string(&workspace).unwrap()
        );
        let legacy_project_thread = format!(
            r#"{{"timestamp":"2026-09-09T01:30:00Z","type":"session_meta","payload":{{"id":"thread-legacy-project","cwd":{},"source":"vscode"}}}}"#,
            serde_json::to_string(&workspace).unwrap()
        );
        let chat_thread = format!(
            r#"{{"timestamp":"2026-09-09T02:00:00Z","type":"session_meta","payload":{{"id":"thread-chat","cwd":{},"source":"vscode"}}}}"#,
            serde_json::to_string(&chat_workspace).unwrap()
        );
        fixture.write_rollout("rollout-project.jsonl", &[&project_thread]);
        fixture.write_rollout("rollout-legacy-project.jsonl", &[&legacy_project_thread]);
        fixture.write_rollout("rollout-chat.jsonl", &[&chat_thread]);

        let project_index = ThreadProjectIndex::from_app_server(
            &serde_json::json!({
                "data": [{
                    "id": "project-1",
                    "name": "Workspace",
                    "roots": [{"path": workspace}],
                }]
            }),
            &[
                serde_json::json!({"id": "thread-project", "projectId": "project-1"}),
                serde_json::json!({"id": "thread-legacy-project", "projectId": null}),
                serde_json::json!({"id": "thread-chat", "projectId": null}),
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        let projects = store
            .list_projects_with_index(false, Some(&project_index))
            .unwrap();
        assert_eq!(projects.len(), 2);
        let chats = projects
            .iter()
            .find(|project| project.kind == ProjectKind::Chats)
            .unwrap();
        assert_eq!(chats.path, Path::new(CHATS_PROJECT_PATH));
        assert_eq!(chats.thread_count, 1);
        let project = projects
            .iter()
            .find(|project| project.kind == ProjectKind::Project)
            .unwrap();
        assert_eq!(project.path, workspace);
        assert_eq!(project.thread_count, 2);

        let (threads, available) = store
            .list_project_threads_with_index(
                Path::new(CHATS_PROJECT_PATH),
                false,
                0,
                10,
                &[],
                Some(&project_index),
            )
            .unwrap();
        assert_eq!(available, 1);
        assert_eq!(threads[0].id, "thread-chat");
    }

    #[test]
    fn app_server_projects_remain_visible_without_current_threads() {
        let fixture = Fixture::new();
        let recent = fixture.path.join("recent-project");
        let empty = fixture.path.join("historical-project");
        fs::create_dir_all(&recent).unwrap();
        fs::create_dir_all(&empty).unwrap();
        let rollout = format!(
            r#"{{"timestamp":"2026-09-09T01:00:00Z","type":"session_meta","payload":{{"id":"thread-recent","cwd":{}}}}}"#,
            serde_json::to_string(&recent).unwrap()
        );
        fixture.write_rollout("rollout-recent.jsonl", &[&rollout]);
        let project_index = ThreadProjectIndex::from_app_server(
            &serde_json::json!({"data":[
                {"id":"project-recent","name":"Recent","roots":[{"path":recent}],"recencyAt":1_788_767_500_u64,"updatedAt":1_788_767_400_u64},
                {"id":"project-empty","name":"Historical","roots":[{"path":empty}],"recencyAt":null,"updatedAt":1_788_760_000_u64}
            ]}),
            &[serde_json::json!({"id":"thread-recent","projectId":"project-recent"})],
        );

        let projects = SessionStore::new(fixture.path.clone())
            .list_projects_with_index(false, Some(&project_index))
            .unwrap();
        let historical = projects
            .iter()
            .find(|project| project.path == empty)
            .expect("historical project should remain in the sidebar");
        assert_eq!(historical.name, "Historical");
        assert_eq!(historical.thread_count, 0);
        assert_eq!(historical.updated_at_ms, 1_788_760_000_000);
    }

    #[test]
    fn custom_section_groups_its_threads_above_project_history() {
        let fixture = Fixture::new();
        let workspace = fixture.path.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        for id in ["section-thread", "project-thread"] {
            let record = format!(
                r#"{{"timestamp":"2026-09-09T01:00:00Z","type":"session_meta","payload":{{"id":{},"cwd":{},"source":"vscode"}}}}"#,
                serde_json::to_string(id).unwrap(),
                serde_json::to_string(&workspace).unwrap()
            );
            fixture.write_rollout(&format!("rollout-{id}.jsonl"), &[&record]);
        }
        let index = ThreadProjectIndex::from_app_server_with_sections(
            &json!({"data":[{"id":"project-1","name":"Workspace","roots":[{"path":workspace}]}]}),
            &json!({"data":[
                {"id":PINNED_SECTION_ID,"name":"Pinned"},
                {"id":"section-1","name":"Keyboard design"}
            ]}),
            &[
                json!({"id":"section-thread","projectId":"project-1","section":{"id":"section-1","name":"Keyboard design"}}),
                json!({"id":"project-thread","projectId":"project-1"}),
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        let projects = store.list_projects_with_index(false, Some(&index)).unwrap();
        let section = projects
            .iter()
            .find(|project| project.kind == ProjectKind::Section)
            .unwrap();
        assert_eq!(section.name, "Keyboard design");
        assert_eq!(section.thread_count, 1);
        assert_eq!(section.path, Path::new("codex-bridge://section/section-1"));
        let (section_threads, available) = store
            .list_project_threads_with_index(&section.path, false, 0, 10, &[], Some(&index))
            .unwrap();
        assert_eq!(available, 1);
        assert_eq!(section_threads[0].id, "section-thread");
        let workspace_project = projects
            .iter()
            .find(|project| project.path == workspace)
            .unwrap();
        assert_eq!(workspace_project.thread_count, 1);
        assert!(projects.iter().all(|project| project.name != "Pinned"));
    }

    #[test]
    fn desktop_project_assignment_keeps_a_moved_thread_inside_a_section_project() {
        let fixture = Fixture::new();
        let old_workspace = fixture.path.join("old-workspace");
        let project_root = fixture.path.join("velvet-design");
        fs::create_dir_all(&old_workspace).unwrap();
        fs::create_dir_all(&project_root).unwrap();
        let record = format!(
            r#"{{"timestamp":"2026-09-09T01:00:00Z","type":"session_meta","payload":{{"id":"moved-thread","cwd":{},"source":"vscode"}}}}"#,
            serde_json::to_string(&old_workspace).unwrap()
        );
        fixture.write_rollout("rollout-moved.jsonl", &[&record]);
        let mut index = ThreadProjectIndex::from_app_server_with_sections(
            &json!({"data":[{"id":"server-project","name":"Velvet","roots":[{"path":project_root}]}]}),
            &json!({"data":[{"id":"custom-section","name":"Keyboard design"}]}),
            &[json!({"id":"moved-thread","projectId":null,"section":null})],
        );
        index.apply_desktop_state(&json!({
            "local-projects": {
                "local-project": {"name":"Velvet","rootPaths":[project_root],"updatedAt":1000}
            },
            "thread-project-assignments": {
                "moved-thread": {"projectKind":"local","projectId":"local-project"}
            },
            "electron-persisted-atom-state": {
                "sidebar-custom-sections-v3": {
                    "account": {"sections":[{
                        "name":"Keyboard design",
                        "hostSectionIds":{"local":"custom-section"},
                        "itemKeys":["codex:project:local-project"]
                    }]}
                }
            }
        }));
        let store = SessionStore::new(fixture.path.clone());
        let projects = store.list_projects_with_index(false, Some(&index)).unwrap();
        let project = projects.iter().find(|p| p.path == project_root).unwrap();
        assert_eq!(project.thread_count, 1);
        assert_eq!(
            project.section_path.as_deref(),
            Some(Path::new("codex-bridge://section/custom-section"))
        );
        let (threads, available) = store
            .list_project_threads_with_index(&project_root, false, 0, 10, &[], Some(&index))
            .unwrap();
        assert_eq!(available, 1);
        assert_eq!(threads[0].id, "moved-thread");
    }

    #[test]
    fn app_server_cwd_moves_chat_into_new_git_project_without_rewriting_rollout() {
        let fixture = Fixture::new();
        let chat = fixture.path.join("chat");
        let project = fixture.path.join("projects/new-project");
        fs::create_dir_all(&chat).unwrap();
        init_git_repo(&project, "main");
        let record = format!(
            r#"{{"timestamp":"2026-09-09T01:00:00Z","type":"session_meta","payload":{{"id":"relocated-thread","cwd":{}}}}}"#,
            serde_json::to_string(&chat).unwrap()
        );
        let rollout = fixture.write_rollout("rollout-relocated.jsonl", &[&record]);
        let index = ThreadProjectIndex::from_app_server(
            &json!({"data":[]}),
            &[json!({"id":"relocated-thread","cwd":project,"projectId":null})],
        );
        let store = SessionStore::new(fixture.path.clone());
        store.sync_thread_cwds(&index);
        let summary = store.find_thread("relocated-thread").unwrap().unwrap();
        assert_eq!(summary.cwd, project);
        let projects = store.list_projects_with_index(false, Some(&index)).unwrap();
        assert_eq!(
            projects
                .iter()
                .find(|entry| entry.path == project)
                .unwrap()
                .thread_count,
            1
        );
        assert_eq!(fs::read_to_string(rollout).unwrap().trim(), record);
    }

    #[test]
    fn message_pages_only_return_the_requested_slice() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-page.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-page","cwd":"/tmp/project"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"m1","role":"user","content":[{"text":"one"}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"message","id":"m2","role":"assistant","content":[{"text":"two"}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:03Z","type":"response_item","payload":{"type":"message","id":"m3","role":"user","content":[{"text":"three"}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:04Z","type":"response_item","payload":{"type":"message","id":"m4","role":"assistant","content":[{"text":"four"}]}}"#,
            ],
        );
        fs::write(
            fixture.path.join("session_index.jsonl"),
            r#"{"id":"thread-title","thread_name":"<environment_context>automatic</environment_context>","updated_at":"2026-08-30T01:00:03Z"}
"#,
        )
        .unwrap();
        let store = SessionStore::new(fixture.path.clone());

        let (_, latest) = store
            .read_message_page("thread-page", None, 2)
            .unwrap()
            .unwrap();
        assert_eq!((latest.start, latest.end, latest.total), (2, 4, 4));
        assert!(latest.has_more);
        assert_eq!(latest.messages[0].id.as_deref(), Some("m3"));

        let (_, older) = store
            .read_message_page("thread-page", Some(latest.start), 2)
            .unwrap()
            .unwrap();
        assert_eq!((older.start, older.end), (0, 2));
        assert!(!older.has_more);
        assert_eq!(older.messages[1].id.as_deref(), Some("m2"));
    }

    #[test]
    fn first_prompt_promotes_an_ephemeral_thread_when_its_rollout_appears() {
        let fixture = Fixture::new();
        let store = SessionStore::new(fixture.path.clone());
        store.register_ephemeral_thread(
            "thread-first-prompt".to_owned(),
            PathBuf::from("/tmp/project"),
            None,
            1,
            false,
        );
        // Populate the list cache before the app-server creates the rollout.
        assert_eq!(store.list_threads(false).unwrap().len(), 1);
        let (_, empty) = store
            .read_message_page("thread-first-prompt", None, 8)
            .unwrap()
            .unwrap();
        assert!(empty.messages.is_empty());

        fixture.write_rollout(
            "rollout-2026-08-30T01-00-00-thread-first-prompt.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-first-prompt","cwd":"/tmp/project"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"first-prompt","role":"user","content":[{"type":"input_text","text":"hello"}]}}"#,
            ],
        );

        let (summary, page) = store
            .read_message_page("thread-first-prompt", None, 8)
            .unwrap()
            .unwrap();
        assert!(!summary.rollout_path.as_os_str().is_empty());
        assert_eq!(page.messages[0].id.as_deref(), Some("first-prompt"));
        let listed = store.list_threads(false).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].rollout_path.as_os_str().is_empty());
    }

    #[test]
    fn latest_page_keeps_the_running_turn_prompt_separate_from_its_bounded_slice() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-turn-prompt.jsonl",
            &[
                r#"{"type":"session_meta","payload":{"id":"thread-turn-prompt","cwd":"/tmp/project"}}"#,
                r#"{"type":"response_item","payload":{"type":"message","id":"prompt","role":"user","content":[{"type":"input_text","text":"start"}],"internal_chat_message_metadata_passthrough":{"turn_id":"turn-active"}}}"#,
                r#"{"type":"response_item","payload":{"type":"message","id":"tool-one","role":"assistant","content":[{"type":"output_text","text":"working"}],"internal_chat_message_metadata_passthrough":{"turn_id":"turn-active"}}}"#,
                r#"{"type":"response_item","payload":{"type":"message","id":"steer","role":"user","content":[{"type":"input_text","text":"more"}],"internal_chat_message_metadata_passthrough":{"turn_id":"turn-active"}}}"#,
                r#"{"type":"response_item","payload":{"type":"message","id":"tool-two","role":"assistant","content":[{"type":"output_text","text":"still working"}],"internal_chat_message_metadata_passthrough":{"turn_id":"turn-active"}}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        let (_, latest) = store
            .read_message_page("thread-turn-prompt", None, 1)
            .unwrap()
            .unwrap();
        assert_eq!((latest.start, latest.end), (3, 4));
        assert_eq!(
            latest
                .leading_turn_users
                .iter()
                .map(|(index, message)| (*index, message.id.as_deref()))
                .collect::<Vec<_>>(),
            vec![(0, Some("prompt")), (2, Some("steer"))]
        );
        let (_, older) = store
            .read_message_page("thread-turn-prompt", Some(latest.start), 1)
            .unwrap()
            .unwrap();
        assert!(older.leading_turn_users.is_empty());
    }

    #[test]
    fn large_session_first_message_page_stays_within_the_cold_load_baseline() {
        const TURNS: usize = 512;
        const TOOL_OUTPUT_BYTES: usize = 40 * 1024;
        const COLD_BASELINE: Duration = Duration::from_millis(2_500);
        const WARM_BASELINE: Duration = Duration::from_millis(150);

        let fixture = Fixture::new();
        let path = fixture
            .path
            .join("sessions/2026/08/30/rollout-large-session.jsonl");
        let mut file = std::io::BufWriter::new(File::create(&path).unwrap());
        writeln!(
            file,
            r#"{{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{{"id":"thread-large-session","cwd":"/tmp/project"}}}}"#
        )
        .unwrap();
        let large_output = "x".repeat(TOOL_OUTPUT_BYTES);
        for turn in 0..TURNS {
            let turn_id = format!("turn-{turn}");
            writeln!(
                file,
                "{}",
                json!({
                    "timestamp": "2026-08-30T01:00:01Z",
                    "type": "event_msg",
                    "payload": {"type": "task_started", "turn_id": turn_id},
                })
            )
            .unwrap();
            writeln!(
                file,
                "{}",
                json!({
                    "timestamp": "2026-08-30T01:00:02Z",
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "id": format!("user-{turn}"),
                        "role": "user",
                        "content": [{"type": "input_text", "text": format!("request {turn}")}],
                        "internal_chat_message_metadata_passthrough": {"turn_id": turn_id},
                    },
                })
            )
            .unwrap();
            writeln!(
                file,
                "{}",
                json!({
                    "timestamp": "2026-08-30T01:00:03Z",
                    "type": "response_item",
                    "payload": {
                        "type": "function_call",
                        "name": "exec_command",
                        "call_id": format!("call-{turn}"),
                        "arguments": format!(r#"{{"cmd":"large fixture {turn}"}}"#),
                    },
                })
            )
            .unwrap();
            writeln!(
                file,
                "{}",
                json!({
                    "timestamp": "2026-08-30T01:00:04Z",
                    "type": "response_item",
                    "payload": {
                        "type": "function_call_output",
                        "call_id": format!("call-{turn}"),
                        "output": large_output.as_str(),
                    },
                })
            )
            .unwrap();
            writeln!(
                file,
                "{}",
                json!({
                    "timestamp": "2026-08-30T01:00:05Z",
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "id": format!("answer-{turn}"),
                        "role": "assistant",
                        "phase": "final_answer",
                        "content": [{"type": "output_text", "text": format!("done {turn}")}],
                        "internal_chat_message_metadata_passthrough": {"turn_id": turn_id},
                    },
                })
            )
            .unwrap();
        }
        file.flush().unwrap();
        assert!(fs::metadata(&path).unwrap().len() > 16 * 1024 * 1024);

        let store = SessionStore::new(fixture.path.clone());
        let cold_started = Instant::now();
        let (_, cold_page) = store
            .read_message_page("thread-large-session", None, 30)
            .unwrap()
            .unwrap();
        let cold_elapsed = cold_started.elapsed();
        assert_eq!(cold_page.messages.len(), 30);
        assert_eq!(cold_page.end, cold_page.total);
        assert!(cold_page.has_more);
        let page_bytes = serde_json::to_vec(&cold_page).unwrap().len();
        assert!(
            page_bytes <= 256 * 1024,
            "large-session first-page payload is {page_bytes} bytes"
        );
        assert!(
            cold_elapsed <= COLD_BASELINE,
            "large-session cold first page took {cold_elapsed:?}, baseline is {COLD_BASELINE:?}"
        );

        let warm_started = Instant::now();
        let (_, warm_page) = store
            .read_message_page("thread-large-session", None, 30)
            .unwrap()
            .unwrap();
        let warm_elapsed = warm_started.elapsed();
        assert_eq!(warm_page.total, cold_page.total);
        eprintln!(
            "large-session baseline: bytes={}, messages={}, page_bytes={page_bytes}, cold={cold_elapsed:?}, warm={warm_elapsed:?}",
            fs::metadata(&path).unwrap().len(),
            cold_page.total,
        );
        assert!(
            warm_elapsed <= WARM_BASELINE,
            "large-session cached first page took {warm_elapsed:?}, baseline is {WARM_BASELINE:?}"
        );
    }

    #[test]
    fn newly_started_thread_is_readable_before_its_rollout_exists() {
        let fixture = Fixture::new();
        let workspace = fixture.path.join("project");
        fs::create_dir_all(&workspace).unwrap();
        let store = SessionStore::new(fixture.path.clone());
        store.register_ephemeral_thread(
            "thread-empty".to_owned(),
            workspace.clone(),
            None,
            42,
            false,
        );

        let (thread, page) = store
            .read_message_page("thread-empty", None, 30)
            .unwrap()
            .unwrap();
        assert_eq!(thread.id, "thread-empty");
        assert_eq!(thread.cwd, workspace);
        assert_eq!(page.total, 0);
        assert!(page.messages.is_empty());
        assert!(!page.has_more);
        assert!(store
            .list_projects(false)
            .unwrap()
            .iter()
            .any(|project| project.path == thread.cwd));
    }

    #[test]
    fn newly_started_chat_stays_in_chats_before_its_rollout_exists() {
        let fixture = Fixture::new();
        let workspace = fixture.path.join("chat-cwd");
        fs::create_dir_all(&workspace).unwrap();
        let store = SessionStore::new(fixture.path.clone());
        store.register_ephemeral_thread("thread-empty-chat".to_owned(), workspace, None, 42, true);

        let projects = store.list_projects(false).unwrap();
        let chats = projects
            .iter()
            .find(|project| project.kind == ProjectKind::Chats)
            .unwrap();
        assert_eq!(chats.path, Path::new(CHATS_PROJECT_PATH));
        assert_eq!(chats.thread_count, 1);

        let (threads, available) = store
            .list_project_threads(Path::new(CHATS_PROJECT_PATH), false, 0, 10, &[])
            .unwrap();
        assert_eq!(available, 1);
        assert_eq!(threads[0].id, "thread-empty-chat");
        assert!(!threads[0].archived);
    }

    #[test]
    fn message_cache_parses_only_new_complete_lines() {
        let fixture = Fixture::new();
        let path = fixture.write_rollout(
            "rollout-incremental.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-incremental","cwd":"/tmp/project"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"m1","role":"user","content":[{"text":"one"}]}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        assert_eq!(
            store.message_cache_mode("thread-incremental").unwrap().0,
            "cold"
        );
        assert_eq!(
            store
                .read_thread("thread-incremental")
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
        assert_eq!(
            store.message_cache_mode("thread-incremental").unwrap().0,
            "memory_hit"
        );

        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(br#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"message","id":"m2","role":"assistant","content":[{"text":"tw"#).unwrap();
        drop(file);
        assert_eq!(
            store.message_cache_mode("thread-incremental").unwrap().0,
            "incremental"
        );
        assert_eq!(
            store
                .read_thread("thread-incremental")
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );

        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"o\"}]}}\n").unwrap();
        drop(file);
        let snapshot = store.read_thread("thread-incremental").unwrap().unwrap();
        assert_eq!(snapshot.messages.len(), 2);
        assert_eq!(snapshot.messages[1].id.as_deref(), Some("m2"));

        let cache = store.message_cache.lock().unwrap();
        let cached = cache.get(&path).unwrap();
        assert_eq!(cached.processed_len, fs::metadata(path).unwrap().len());
    }

    #[test]
    fn concurrent_message_reads_parse_a_session_only_once() {
        let fixture = Fixture::new();
        let path = fixture.write_rollout(
            "rollout-single-flight.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-single-flight","cwd":"/tmp/project"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"m1","role":"user","content":[{"text":"one"}]}}"#,
            ],
        );
        let store = Arc::new(SessionStore::new(fixture.path.clone()));
        let barrier = Arc::new(std::sync::Barrier::new(5));
        let readers = (0..4)
            .map(|_| {
                let store = Arc::clone(&store);
                let path = path.clone();
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    store.messages_for_path_profiled(&path).unwrap().1.cache
                })
            })
            .collect::<Vec<_>>();
        barrier.wait();
        let modes = readers
            .into_iter()
            .map(|reader| reader.join().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(modes.iter().filter(|mode| **mode == "cold").count(), 1);
        assert_eq!(
            modes.iter().filter(|mode| **mode == "memory_hit").count(),
            3
        );
    }

    #[test]
    fn activity_tools_keep_only_the_latest_snapshot_across_message_pages() {
        let activity = |call_id: &str, name: &str, input: Value| ThreadToolCall {
            call_id: call_id.to_owned(),
            name: name.to_owned(),
            status: "completed".to_owned(),
            input,
            output: None,
            has_image: false,
        };
        let mut messages = vec![
            ThreadMessage {
                tools_completed_at: None,
                origin: Default::default(),
                timestamp: None,
                id: Some("old".into()),
                turn_id: Some("turn-1".into()),
                role: "assistant".into(),
                phase: Some("commentary".into()),
                content: Vec::new(),
                tools: vec![
                    activity("wait-old", "wait", json!({"receiverThreadIds":["agent-a"]})),
                    activity("stdin-old", "write_stdin", json!({"session_id":7})),
                ],
            },
            ThreadMessage {
                tools_completed_at: None,
                origin: Default::default(),
                timestamp: None,
                id: Some("new".into()),
                turn_id: Some("turn-2".into()),
                role: "assistant".into(),
                phase: Some("commentary".into()),
                content: Vec::new(),
                tools: vec![
                    activity("wait-new", "wait", json!({"receiverThreadIds":["agent-a"]})),
                    activity("stdin-new", "write_stdin", json!({"session_id":7})),
                    activity("stdin-other", "write_stdin", json!({"session_id":9})),
                ],
            },
        ];

        let all_messages = messages.clone();
        let mut older_page = vec![messages[0].clone()];
        retain_latest_tool_activities(&all_messages, &mut older_page, 0);
        assert!(older_page[0].tools.is_empty());

        retain_latest_tool_activities(&all_messages, &mut messages, 0);
        assert!(messages[0].tools.is_empty());
        assert_eq!(messages[1].tools.len(), 3);
        assert_eq!(
            messages[1].tools[0].activity_key().as_deref(),
            Some("wait:agent-a")
        );
        assert_eq!(
            messages[1].tools[1].activity_key().as_deref(),
            Some("write_stdin:7")
        );
    }

    #[test]
    fn background_warming_skips_a_large_cold_rollout() {
        let fixture = Fixture::new();
        let path = fixture.write_rollout(
            "rollout-large-cold.jsonl",
            &[r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-large-cold","cwd":"/tmp/project"}}"#],
        );
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(BACKGROUND_COLD_WARM_MAX_BYTES + 1)
            .unwrap();
        let store = SessionStore::new(fixture.path.clone());
        assert!(!store.warm_thread_messages("thread-large-cold").unwrap());
        assert!(store.message_cache.lock().unwrap().is_empty());
    }

    #[test]
    fn message_cache_rebuilds_after_rollout_truncation() {
        let fixture = Fixture::new();
        let path = fixture.write_rollout(
            "rollout-truncated.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-truncated","cwd":"/tmp/project"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"old-1","role":"user","content":[{"text":"old one"}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"message","id":"old-2","role":"assistant","content":[{"text":"old two"}]}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        assert_eq!(
            store
                .read_thread("thread-truncated")
                .unwrap()
                .unwrap()
                .messages
                .len(),
            2
        );

        let replacement = concat!(
            r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-truncated","cwd":"/tmp/project"}}"#,
            "\n",
            r#"{"timestamp":"2026-08-30T01:00:03Z","type":"response_item","payload":{"type":"message","id":"new-1","role":"user","content":[{"text":"new"}]}}"#,
            "\n"
        );
        fs::write(path, replacement).unwrap();

        let snapshot = store.read_thread("thread-truncated").unwrap().unwrap();
        assert_eq!(snapshot.messages.len(), 1);
        assert_eq!(snapshot.messages[0].id.as_deref(), Some("new-1"));
    }

    #[cfg(unix)]
    #[test]
    fn message_cache_rebuilds_after_rollout_replacement() {
        let fixture = Fixture::new();
        let path = fixture.write_rollout(
            "rollout-replaced.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-replaced","cwd":"/tmp/project"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"old","role":"user","content":[{"text":"old"}]}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        assert_eq!(
            store
                .read_thread("thread-replaced")
                .unwrap()
                .unwrap()
                .messages[0]
                .id
                .as_deref(),
            Some("old")
        );

        let replacement_path = path.with_extension("replacement");
        fs::write(
            &replacement_path,
            concat!(
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-replaced","cwd":"/tmp/project"}}"#,
                "\n",
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"message","id":"new","role":"assistant","content":[{"text":"replacement content is deliberately longer"}]}}"#,
                "\n"
            ),
        )
        .unwrap();
        fs::rename(replacement_path, &path).unwrap();

        let snapshot = store.read_thread("thread-replaced").unwrap().unwrap();
        assert_eq!(snapshot.messages.len(), 1);
        assert_eq!(snapshot.messages[0].id.as_deref(), Some("new"));
    }

    #[test]
    fn tool_calls_and_outputs_attach_to_the_preceding_assistant_message() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-tools.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-tools","cwd":"/tmp/project","source":"vscode"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"a1","role":"assistant","content":[{"type":"output_text","text":"I will inspect it."}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"call-1","name":"exec","status":"completed","input":"{\"cmd\":\"git status --short\"}"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:03Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call-1","output":"clean"}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        let snapshot = store.read_thread("thread-tools").unwrap().unwrap();
        assert_eq!(snapshot.messages.len(), 1);
        assert_eq!(snapshot.messages[0].tools.len(), 1);
        assert_eq!(snapshot.messages[0].tools[0].name, "exec");
        assert_eq!(
            snapshot.messages[0].tools[0]
                .output
                .as_ref()
                .and_then(Value::as_str),
            Some("clean")
        );
        assert_eq!(
            store
                .read_message("thread-tools", 0)
                .unwrap()
                .unwrap()
                .tools[0]
                .call_id,
            "call-1"
        );
    }

    #[test]
    fn wrapped_exec_command_request_is_normalized_to_structured_input() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-wrapped-exec-command.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-wrapped-exec","cwd":"/workspace","source":"vscode"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"a1","role":"assistant","content":[{"type":"output_text","text":"Inspecting."}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"call-wrapped-exec","name":"exec_command","status":"completed","input":{"request":"{\"cmd\":\"git status --short --branch\\ngit worktree list --porcelain\",\"workdir\":\"/workspace\",\"yield_time_ms\":30000,\"max_output_tokens\":40000}"}}}"#,
            ],
        );

        let store = SessionStore::new(fixture.path.clone());
        let snapshot = store.read_thread("thread-wrapped-exec").unwrap().unwrap();
        let tool = &snapshot.messages[0].tools[0];
        assert_eq!(tool.name, "exec_command");
        assert_eq!(
            tool.input["command"],
            "git status --short --branch\ngit worktree list --porcelain"
        );
        assert_eq!(tool.input["cwd"], "/workspace");
        assert_eq!(tool.input["yield_time_ms"], 30000);
        assert_eq!(tool.input["max_output_tokens"], 40000);
        assert!(tool.input.get("request").is_none());
        assert!(tool.input.get("cmd").is_none());
        assert!(tool.input.get("workdir").is_none());
    }

    #[test]
    fn apply_patch_request_is_normalized_for_diff_rendering() {
        let input = normalize_tool_input(
            "apply_patch",
            serde_json::json!({
                "request": "*** Begin Patch\n*** Update File: src/main.rs\n@@\n-old\n+new\n*** End Patch"
            }),
        );
        assert_eq!(input["operation"], "apply_patch");
        assert!(input["patch"]
            .as_str()
            .is_some_and(|patch| patch.contains("*** Update File: src/main.rs")));
        assert!(input.get("request").is_none());
    }

    #[test]
    fn opaque_apply_patch_marker_is_not_exposed_as_a_tool() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-opaque-patch.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-opaque-patch","cwd":"/workspace","source":"vscode"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"a1","role":"assistant","content":[{"type":"output_text","text":"Editing."}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"call-opaque-patch","name":"apply_patch","status":"completed","input":{"request":"patch"}}}"#,
                r#"{"timestamp":"2026-08-30T01:00:03Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call-opaque-patch","output":"{}"}}"#,
            ],
        );

        let store = SessionStore::new(fixture.path.clone());
        let snapshot = store.read_thread("thread-opaque-patch").unwrap().unwrap();
        assert!(snapshot.messages[0].tools.is_empty());
    }

    #[test]
    fn message_pages_index_tool_outputs_and_hydrate_them_on_demand() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-lazy-tools.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-lazy-tools","cwd":"/tmp/project","source":"vscode"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","id":"a1","role":"assistant","content":[{"type":"output_text","text":"Inspecting."}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"call-lazy","name":"exec","status":"running","input":"{\"cmd\":\"status\"}"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:03Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call-lazy","output":"a deliberately large output would remain in the rollout"}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        let (_, page) = store
            .read_message_page("thread-lazy-tools", None, 30)
            .unwrap()
            .unwrap();
        assert_eq!(page.messages[0].tools_completed_at, rollout_timestamp_seconds("2026-08-30T01:00:03Z"));
        assert_eq!(page.messages[0].tools[0].status, "completed");
        assert_eq!(
            page.messages[0].tools[0].output.as_ref().unwrap()["_codex_bridge_lazy"],
            true
        );

        let message = store.read_message("thread-lazy-tools", 0).unwrap().unwrap();
        assert_eq!(
            message.tools[0].output.as_ref().and_then(Value::as_str),
            Some("a deliberately large output would remain in the rollout")
        );
    }

    #[test]
    fn fixed_tool_wrapper_is_split_into_structured_calls() {
        let script = r#"text(await tools.exec_command({cmd:"rg -n 'CRC|crc' header.h | tail -60; python3 - <<'PY'\nprint('ok)')\nPY",max_output_tokens:1800}));
text(await tools.web__run({search_query:[{q:"Codex app-server"}],response_length:"short"}));"#;
        let tools = parse_wrapped_tool_calls("call-wrapper", "completed", script).unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0].name, "exec_command");
        assert_eq!(
            tools[0].input["command"],
            "rg -n 'CRC|crc' header.h | tail -60; python3 - <<'PY'\nprint('ok)')\nPY"
        );
        assert_eq!(tools[1].name, "web_search");
        assert_eq!(tools[1].input["query"], "Codex app-server");
        assert_eq!(tools[0].call_id, "call-wrapper:0");
        assert_eq!(tools[1].call_id, "call-wrapper:1");
    }

    #[test]
    fn image_index_recognizes_encoded_objects_and_skips_plain_text() {
        for (raw, image) in [
            (r#""plain output""#, false),
            (r#"[{"image_url":"data:image/png;base64,AA=="}]"#, true),
            (r#""\u007b\"type\":\"image\",\"data\":\"AA==\"}""#, true),
        ] {
            let output: &RawValue = serde_json::from_str(raw).unwrap();
            assert_eq!(raw_output_contains_image(output), image);
        }
    }

    #[test]
    fn wrapped_view_image_keeps_its_specific_tool_name() {
        let script = r#"const r = await tools.view_image({path:"/workspace/board.png",detail:"original"}); image(r.image_url);"#;
        let tools = parse_wrapped_tool_calls("call-image", "completed", script).unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "view_image");
        assert_eq!(tools[0].input["path"], "/workspace/board.png");
    }

    #[test]
    fn wrapped_exec_command_with_json_keys_is_normalized() {
        let script = r#"const r = await tools.exec_command({"cmd":"sed -n '1,20p' src/main.rs\nrg -n title src","workdir":"/workspace","yield_time_ms":10000,"max_output_tokens":14000}); text(r.output);"#;
        let tools = parse_wrapped_tool_calls("call-json-wrapper", "completed", script).unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "exec_command");
        assert_eq!(
            tools[0].input["command"],
            "sed -n '1,20p' src/main.rs\nrg -n title src"
        );
        assert_eq!(tools[0].input["cwd"], "/workspace");
        assert_eq!(tools[0].input["yield_time_ms"], 10000);
        assert!(tools[0].input.get("request").is_none());
    }

    #[test]
    fn fallback_title_skips_injected_user_context() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-title.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-title","cwd":"/tmp/project"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":">>> TRANSCRIPT DELTA START\nautomatic\n>>> TRANSCRIPT DELTA END"},{"type":"input_text","text":"<environment_context>automatic</environment_context>"}]}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"real user request"}]}}"#,
            ],
        );
        let store = SessionStore::new(fixture.path.clone());
        let threads = store.list_threads(false).unwrap();
        assert_eq!(threads[0].title.as_deref(), Some("real user request"));
        assert_eq!(
            real_user_text(
                "The following is the Codex agent history whose request action you are assessing.\n\n>>> TRANSCRIPT START\n\n[1] user: original request\n\n[2] assistant: working"
            ),
            Some("original request")
        );
    }

    #[test]
    fn internal_subagent_rollouts_are_not_user_threads() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-user.jsonl",
            &[r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-user","cwd":"/tmp/project","source":"vscode"}}"#],
        );
        fixture.write_rollout(
            "rollout-thread-guardian.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"session_meta","payload":{"id":"thread-guardian","cwd":"/tmp/project","source":{"subagent":{"other":"guardian"}}}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"The following is the Codex agent history whose request action you are assessing."}]}}"#,
            ],
        );
        fixture.write_rollout(
            "rollout-worker.jsonl",
            &[r#"{"timestamp":"2026-08-30T01:00:03Z","type":"session_meta","payload":{"id":"thread-worker","cwd":"/tmp/project","source":{"subagent":{"thread_spawn":{"parent_thread_id":"thread-user","depth":1}}}}}"#],
        );

        let store = SessionStore::new(fixture.path.clone());
        let threads = store.list_threads(false).unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0].id, "thread-user");
        assert_eq!(store.list_projects(false).unwrap()[0].thread_count, 1);
        assert!(store.find_thread("thread-guardian").unwrap().is_none());
        let (subagent, page, _) = store
            .read_subagent_message_page_profiled("thread-guardian", None, 30)
            .unwrap()
            .unwrap();
        assert!(store.read_message("thread-guardian", 0).unwrap().is_some());
        assert!(store
            .read_message_content("thread-guardian", 0, 0, None)
            .unwrap()
            .is_some());
        assert_eq!(subagent.id, "thread-guardian");
        assert_eq!(page.messages.len(), 1);
        assert!(store
            .read_subagent_message_page_profiled("thread-user", None, 30)
            .unwrap()
            .is_none());
    }

    #[test]
    fn session_list_and_detail_include_the_branch_from_the_rollout_cwd() {
        let fixture = Fixture::new();
        let workspace = fixture.path.join("workspace");
        init_git_repo(&workspace, "fixture-branch");
        let cwd = serde_json::to_string(&workspace).unwrap();
        let session_meta = format!(
            r#"{{"timestamp":"2026-08-31T01:00:00Z","type":"session_meta","payload":{{"id":"thread-git","timestamp":"2026-08-31T01:00:00Z","cwd":{cwd},"source":"fixture"}}}}"#
        );
        fixture.write_rollout("rollout-git.jsonl", &[&session_meta]);

        let store = SessionStore::new(fixture.path.clone());
        let (threads, available) = store.list_threads_limited(false, 1).unwrap();
        assert_eq!(available, 1);
        assert_eq!(threads[0].cwd, workspace);
        assert_eq!(threads[0].git_branch.as_deref(), Some("fixture-branch"));
        let thread_json = serde_json::to_value(&threads[0]).unwrap();
        assert_eq!(thread_json["git_branch"], "fixture-branch");

        let snapshot = store.read_thread("thread-git").unwrap().unwrap();
        assert_eq!(snapshot.thread.cwd, threads[0].cwd);
        assert_eq!(
            snapshot.thread.git_branch.as_deref(),
            Some("fixture-branch")
        );
    }

    #[test]
    fn git_branch_is_null_for_non_git_or_deleted_workspaces() {
        let fixture = Fixture::new();
        let non_git = fixture.path.join("non-git");
        fs::create_dir_all(&non_git).unwrap();

        assert_eq!(git_branch_for_cwd(&non_git), None);
        assert_eq!(git_branch_for_cwd(&fixture.path.join("deleted")), None);
    }

    #[test]
    fn missing_store_is_an_empty_read_only_source() {
        let fixture = Fixture::new();
        let missing = fixture.path.join("does-not-exist");
        let store = SessionStore::new(missing);

        assert!(!store.is_available());
        assert!(store.list_threads(false).unwrap().is_empty());
        assert!(store.current_thread().unwrap().is_none());
    }

    #[test]
    fn tracks_only_an_unfinished_latest_turn_as_active() {
        let fixture = Fixture::new();
        fixture.write_rollout(
            "rollout-active.jsonl",
            &[
                r#"{"timestamp":"2026-08-30T01:00:00Z","type":"session_meta","payload":{"id":"thread-active","timestamp":"2026-08-30T01:00:00Z","cwd":"/tmp/project","source":"vscode"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:01Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-old"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:02Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-old"}}"#,
                r#"{"timestamp":"2026-08-30T01:00:03Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-active"}}"#,
            ],
        );

        let store = SessionStore::new(fixture.path.clone());
        assert_eq!(
            store.active_turn_id("thread-active").unwrap().as_deref(),
            Some("turn-active")
        );
        assert_eq!(
            store
                .thread_activity("thread-active")
                .unwrap()
                .unwrap()
                .phase,
            Some("model".to_owned())
        );

        let path = fixture
            .path
            .join("sessions/2026/08/30/rollout-active.jsonl");
        let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
        file.write_all(
            br#"{"timestamp":"2026-08-30T01:00:04Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"call-1","name":"exec","status":"completed","input":"{}"}}
"#,
        )
        .unwrap();
        let activity = store.thread_activity("thread-active").unwrap().unwrap();
        assert_eq!(activity.phase, Some("tool".to_owned()));
        assert_eq!(activity.active_tool, Some("exec".to_owned()));

        file.write_all(
            br#"{"timestamp":"2026-08-30T01:00:05Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call-1","output":"done"}}
"#,
        )
        .unwrap();
        let activity = store.thread_activity("thread-active").unwrap().unwrap();
        assert_eq!(activity.phase, Some("model".to_owned()));
        assert_eq!(activity.active_tool, None);

        file.write_all(
            br#"{"timestamp":"2026-08-30T01:00:06Z","type":"event_msg","payload":{"type":"turn_aborted","turn_id":"turn-active"}}
"#,
        )
        .unwrap();
        assert_eq!(store.active_turn_id("thread-active").unwrap(), None);

        file.write_all(
            br#"{"timestamp":"2026-08-30T01:00:07Z","type":"turn_context","payload":{"model":"model-a","effort":"low"}}
"#,
        )
        .unwrap();
        let activity = store.thread_activity("thread-active").unwrap().unwrap();
        assert_eq!(activity.model.as_deref(), Some("model-a"));
        assert_eq!(activity.reasoning_effort.as_deref(), Some("low"));
        file.write_all(
            br#"{"timestamp":"2026-08-30T01:00:08Z","type":"turn_context","payload":{"model":"model-b","effort":"high"}}
"#,
        )
        .unwrap();
        let activity = store.thread_activity("thread-active").unwrap().unwrap();
        assert_eq!(activity.model.as_deref(), Some("model-b"));
        assert_eq!(activity.reasoning_effort.as_deref(), Some("high"));
    }
}
