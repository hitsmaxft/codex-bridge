use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;

const PRIMARY_THREAD: &str = "demo-thread-web-ui";
const SECONDARY_THREAD: &str = "demo-thread-protocol";
const PROJECT_PATH: &str = "/Users/demo/projects/codex-bridge";
const HISTORICAL_PROJECT_PATH: &str = "/Users/demo/projects/previous-project";
const CHATS_PROJECT_PATH: &str = "codex-bridge://chats";

thread_local! {
    static STATE: RefCell<DemoState> = RefCell::new(DemoState::new());
}

#[derive(Clone)]
struct PendingMessage {
    id: String,
    thread_id: String,
    text: String,
    prompt: String,
    action: String,
    status: String,
    polls: u8,
    attachments: Vec<Value>,
}

struct DemoState {
    messages: Vec<Value>,
    pending: Vec<PendingMessage>,
    completed_submissions: HashMap<String, PendingMessage>,
    active_thread: Option<String>,
    active_ticks: u8,
    active_scenario: Option<u8>,
    active_variant: u8,
    active_prompt: String,
    active_steers: Vec<String>,
    active_tool_message: Option<usize>,
    next_pending: u32,
    next_temporary: u32,
    file_len: u64,
    model: String,
    effort: String,
    pin_layout: Value,
    pinned_thread: Option<String>,
    approvals: HashMap<String, String>,
    renamed_threads: HashMap<String, String>,
    worktree_job_polled: bool,
    app_server_restart_count: u64,
    goal: Value,
}

impl DemoState {
    fn new() -> Self {
        Self {
            messages: seed_messages(),
            pending: Vec::new(),
            completed_submissions: HashMap::new(),
            active_thread: None,
            active_ticks: 0,
            active_scenario: None,
            active_variant: 0,
            active_prompt: String::new(),
            active_steers: Vec::new(),
            active_tool_message: None,
            next_pending: 1,
            next_temporary: 1,
            file_len: 48_320,
            model: "gpt-5.6-sol".to_owned(),
            effort: "medium".to_owned(),
            pin_layout: json!({}),
            pinned_thread: Some(PRIMARY_THREAD.to_owned()),
            approvals: HashMap::new(),
            renamed_threads: HashMap::new(),
            worktree_job_polled: false,
            app_server_restart_count: 0,
            goal: json!({
                "threadId": PRIMARY_THREAD,
                "objective": "Ship the interactive Web UI demo with typed protocol coverage.",
                "status": "active",
                "tokenBudget": 50_000,
                "tokensUsed": 12_480,
                "timeUsedSeconds": 2_765,
                "createdAt": 1_788_767_500_u64,
                "updatedAt": 1_788_767_541_u64
            }),
        }
    }

    fn thread(&self, id: &str) -> Value {
        let (default_title, created_at) = if id == SECONDARY_THREAD {
            ("Typed app-server tool items", "2026-09-06T09:38:46.147Z")
        } else {
            (
                "Build an interactive Pages demo",
                "2026-09-07T06:30:15.726Z",
            )
        };
        let title = self
            .renamed_threads
            .get(id)
            .map(String::as_str)
            .unwrap_or(default_title);
        json!({
            "id": id,
            "title": title,
            "cwd": PROJECT_PATH,
            "git_branch": "main",
            "created_at": created_at,
            "updated_at_ms": 1_788_767_541_844_u64,
            "source": "demo",
            "archived": false,
            "pinned": self.pinned_thread.as_deref() == Some(id),
        })
    }

    fn append_user_message(
        &mut self,
        id: String,
        text: String,
        attachments: Vec<Value>,
        action: &str,
    ) {
        let mut content = Vec::new();
        if !text.trim().is_empty() {
            content.push(json!({"kind": "text", "text": text}));
        }
        for attachment in attachments {
            if attachment.get("type").and_then(Value::as_str) == Some("pasted_text") {
                let text = attachment
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                content.push(json!({"kind": "pasted_text", "text": text}));
                continue;
            }
            if attachment.get("type").and_then(Value::as_str) == Some("file") {
                content.push(json!({
                    "kind": "context",
                    "label": attachment.get("name").and_then(Value::as_str).unwrap_or("File attachment"),
                }));
                continue;
            }
            let url = attachment
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or_default();
            content.push(json!({
                "kind": "context",
                "label": "Demo image attachment",
                "bytes": url.len(),
                "content": {"type": "input_image", "image_url": url},
            }));
        }
        self.messages.push(json!({
            "timestamp": "2026-09-08T08:00:00.000Z",
            "id": id,
            "turn_id": "demo-turn-processing",
            "role": "user",
            "phase": null,
            "category": "user",
            "content": content,
            "tools": [],
            "demo_action": action,
        }));
    }

    fn scenario_for(text: &str, salt: u32) -> u8 {
        let lower = text.to_ascii_lowercase();
        if lower.contains("screenshot") || lower.contains("截图") {
            return 3;
        }
        if lower.contains("search") || lower.contains("research") || lower.contains("查找") {
            return 1;
        }
        if lower.contains("code") || lower.contains("fix") || lower.contains("代码") {
            return 2;
        }
        text.bytes()
            .fold(salt, |hash, byte| {
                hash.wrapping_mul(33).wrapping_add(byte as u32)
            })
            .wrapping_rem(3) as u8
    }

    fn behavior_for(text: &str, salt: u32) -> u8 {
        text.bytes()
            .fold(salt ^ 0x9e37_79b9, |hash, byte| {
                hash.rotate_left(5) ^ u32::from(byte)
            })
            .wrapping_rem(16) as u8
    }

    fn scenario_tool(scenario: u8) -> &'static str {
        match scenario {
            3 => "mcp__cua_repl__js",
            1 => "web_search",
            2 => "apply_patch",
            _ => "exec_command",
        }
    }

    fn start_run(&mut self, pending: PendingMessage) {
        let mut completed = pending.clone();
        completed.status = "applied".to_owned();
        let scenario = Self::scenario_for(&pending.text, self.next_pending);
        self.append_user_message(
            pending.id,
            pending.prompt.clone(),
            pending.attachments,
            "queue",
        );
        self.active_thread = Some(pending.thread_id);
        self.active_ticks = 40;
        self.active_scenario = Some(scenario);
        self.active_variant = Self::behavior_for(&pending.text, self.next_pending);
        self.active_prompt = pending.text;
        self.active_steers.clear();
        self.active_tool_message = None;
        self.file_len += 1;
        self.completed_submissions
            .insert(completed.id.clone(), completed);
    }

    fn apply_steer(&mut self, pending: PendingMessage) {
        let mut completed = pending.clone();
        completed.status = "applied".to_owned();
        self.append_user_message(
            pending.id,
            pending.prompt.clone(),
            pending.attachments,
            "steer",
        );
        if !pending.text.trim().is_empty() {
            self.active_steers.push(pending.text);
        }
        self.active_ticks = self.active_ticks.max(18);
        self.file_len += 1;
        self.completed_submissions
            .insert(completed.id.clone(), completed);
    }

    fn append_progress(&mut self) {
        let scenario = self.active_scenario.unwrap_or_default();
        let (text, preview) = match scenario {
            3 => (
                "I’m taking a simulated computer-use screenshot.",
                "Capture the demo browser",
            ),
            1 => (
                "I’m checking a few simulated sources and comparing the useful details.",
                "Search the demo knowledge index",
            ),
            2 => (
                "I found the relevant demo module and I’m preparing a small simulated patch.",
                "Update the live demo state machine",
            ),
            _ => (
                "I’m inspecting the simulated workspace before choosing the next step.",
                "Inspect the demo workspace",
            ),
        };
        let tool_name = Self::scenario_tool(scenario);
        let message_index = self.messages.len();
        self.messages.push(json!({
            "timestamp": "2026-09-08T08:00:02.000Z",
            "id": format!("demo-progress-{message_index}"),
            "turn_id": "demo-turn-processing",
            "role": "assistant",
            "phase": "commentary",
            "category": "assistant",
            "content": [{"kind": "text", "text": text}],
            "tools": [{
                "tool_index": 0,
                "call_id": format!("demo-live-{message_index}"),
                "name": tool_name,
                "status": "running",
                "preview": preview,
                "has_output": true,
                "bytes": 184,
                "additions": if scenario == 2 { 24 } else { 0 },
                "deletions": if scenario == 2 { 3 } else { 0 },
                "file_count": if scenario == 2 { 2 } else { 0 },
                "detail": {
                    "display_input": {"type": "demoAction", "title": preview, "prompt": self.active_prompt},
                    "tool": {"call_id": format!("demo-live-{message_index}"), "name": tool_name, "status": "running", "input": {"prompt": self.active_prompt}, "output": null}
                }
            }],
        }));
        self.active_tool_message = Some(message_index);
        self.file_len += 1;
    }

    fn finish_progress_tool(&mut self) {
        let Some(message_index) = self.active_tool_message else {
            return;
        };
        let Some(tool) = self.messages[message_index]["tools"]
            .as_array_mut()
            .and_then(|tools| tools.first_mut())
        else {
            return;
        };
        tool["status"] = json!("completed");
        tool["detail"]["tool"]["status"] = json!("completed");
        if self.active_scenario == Some(3) {
            tool["has_image"] = json!(true);
            tool["detail"]["tool"]["output"] = json!({
                "result": {"contentItems": [{
                    "type": "image",
                    "mimeType": "image/png",
                    "data": "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAkCAIAAAC2bqvFAAAAT0lEQVR42u3YoQ0AIBAEQUpCUsLXR4GUgMBg6QBHCGGSdafGXsolni4BAPwO6GM+HQAAwHaO2q4HAAAAAAAAAAAAAAAAAHAD4JUAAAA43AKdQgTO9qSzVQAAAABJRU5ErkJggg=="
                }, {
                    "type": "image",
                    "mimeType": "image/png",
                    "data": "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAkCAIAAAC2bqvFAAAAQklEQVR4nO3PMQ0AMAgAMDzsRcGczNCkogcNHHxNaqCRv1ad+1aFgICAgICAgICAgICAgICAgICAgICAgICAgMBMA1QMr3k7iCm2AAAAAElFTkSuQmCC"
                }]}
            });
        } else {
            tool["detail"]["tool"]["output"] = json!({
                "result": "Simulated locally by the in-browser WASM demo server."
            });
        }
        self.active_tool_message = None;
        self.file_len += 1;
    }

    fn append_intermediate_update(&mut self, slot: usize) {
        const UPDATES: [&str; 6] = [
            "I found another relevant detail and I’m checking it against the current result.",
            "The first pass is consistent; I’m narrowing the response to the useful part.",
            "I’m validating the simulated output before wrapping up this run.",
            "One more simulated check is running so the conclusion matches the evidence.",
            "The working result looks good; I’m organizing the final answer now.",
            "I’ve incorporated the latest simulated context and am finishing the response.",
        ];
        let message_index = self.messages.len();
        let text = UPDATES[(usize::from(self.active_variant) + slot) % UPDATES.len()];
        self.messages.push(json!({
            "timestamp": "2026-09-08T08:00:04.000Z",
            "id": format!("demo-analysis-{message_index}"),
            "turn_id": "demo-turn-processing",
            "role": "assistant",
            "phase": "commentary",
            "category": "assistant",
            "content": [{"kind": "text", "text": text}],
            "tools": [],
        }));
        self.file_len += 1;
    }

    fn cancel_progress_tool(&mut self) {
        let Some(message_index) = self.active_tool_message else {
            return;
        };
        let Some(tool) = self.messages[message_index]["tools"]
            .as_array_mut()
            .and_then(|tools| tools.first_mut())
        else {
            return;
        };
        tool["status"] = json!("cancelled");
        tool["detail"]["tool"]["status"] = json!("cancelled");
        tool["detail"]["tool"]["output"] = json!({
            "result": "Cancelled by the visitor in the live demo."
        });
        self.active_tool_message = None;
        self.file_len += 1;
    }

    fn append_demo_reply(&mut self) {
        let scenario = self.active_scenario.unwrap_or_default();
        let variant = self.active_variant;
        let steer_note = if self.active_steers.is_empty() {
            String::new()
        } else {
            format!(
                " I also applied {} follow-up instruction{} while the run was active.",
                self.active_steers.len(),
                if self.active_steers.len() == 1 {
                    ""
                } else {
                    "s"
                }
            )
        };
        let reply = match scenario {
            1 => "The simulated research pass is complete. The live demo selected a source-review template from your prompt and exercised the same progress refresh used by a real session.",
            2 => "The simulated code change is complete. The live demo selected an edit template, rendered a structured tool call, and refreshed this conclusion into the conversation.",
            _ => "The simulated workspace check is complete. This response was selected from a local template and no message or attachment left your browser.",
        };
        let mut content = vec![json!({
            "kind": "text",
            "text": format!("{reply}{steer_note}")
        })];
        if !variant.is_multiple_of(3) {
            content.push(json!({
                "kind": "memory_citation",
                "source": "MEMORY.md:47-70",
                "note": "demo workflow"
            }));
            content.push(json!({
                "kind": "memory_citation",
                "source": "MEMORY.md:88-96",
                "note": "browser behavior"
            }));
            if variant & 4 != 0 {
                content.push(json!({
                    "kind": "memory_citation",
                    "source": "skills/demo/SKILL.md:1-12",
                    "note": "demo rendering rules"
                }));
            }
        }
        if !variant.is_multiple_of(4) {
            let total_tokens = 14_000_u64 + u64::from(variant) * 713;
            let output_tokens = 420_u64 + u64::from(variant) * 29;
            content.push(json!({
                "kind": "turn_usage",
                "total_tokens": total_tokens,
                "input_tokens": total_tokens - output_tokens,
                "cached_input_tokens": 8_192_u64 + u64::from(variant) * 384,
                "output_tokens": output_tokens
            }));
        }
        self.messages.push(json!({
            "timestamp": "2026-09-08T08:00:06.000Z",
            "id": format!("demo-assistant-{}", self.messages.len()),
            "turn_id": "demo-turn-processing",
            "role": "assistant",
            "phase": "final_answer",
            "category": "assistant",
            "content": content,
            "tools": [],
        }));
    }

    fn pending_messages(&mut self) -> Value {
        for pending in &mut self.pending {
            if pending.action == "draft" { continue; }
            pending.polls += 1;
            if pending.polls == 1 {
                pending.status = if pending.action == "steer" {
                    "steered".to_owned()
                } else {
                    "queued".to_owned()
                };
            }
        }

        let ready_index = self
            .pending
            .iter()
            .position(|pending| {
                pending.polls >= 2
                    && pending.action == "steer"
                    && self.active_thread.as_deref() == Some(pending.thread_id.as_str())
            })
            .or_else(|| {
                if self.active_thread.is_none() {
                    self.pending
                        .iter()
                        .position(|pending| pending.polls >= 3 && pending.action == "queue")
                } else {
                    None
                }
            });
        if let Some(index) = ready_index {
            let pending = self.pending.remove(index);
            if pending.action == "steer" {
                self.apply_steer(pending);
            } else {
                self.start_run(pending);
            }
        }
        json!({"messages": self.pending.iter().map(|pending| json!({
            "id": pending.id,
            "thread_id": pending.thread_id,
            "text": pending.text,
            "action": pending.action,
            "status": pending.status,
            "source": "demo_wasm",
        })).collect::<Vec<_>>()})
    }

    fn activity(&mut self, thread_id: &str) -> Value {
        let active_here = self.active_thread.as_deref() == Some(thread_id) && self.active_ticks > 0;
        if active_here {
            self.active_ticks -= 1;
            match self.active_ticks {
                38 => self.append_progress(),
                31 if self.active_variant & 1 != 0 => self.append_intermediate_update(0),
                24 => self.finish_progress_tool(),
                17 if self.active_variant & 2 != 0 => self.append_intermediate_update(1),
                10 => self.append_intermediate_update(2),
                _ => {}
            }
            if self.active_ticks == 0 {
                self.append_demo_reply();
                self.active_thread = None;
                self.active_scenario = None;
                self.active_variant = 0;
                self.active_tool_message = None;
                self.file_len += 1;
            }
        }
        let still_active =
            self.active_thread.as_deref() == Some(thread_id) && self.active_ticks > 0;
        json!({
            "thread_id": thread_id,
            "activity": {
                "active_turn_id": still_active.then_some("demo-turn-processing"),
                "phase": still_active.then_some(if self.active_tool_message.is_some() { "tool" } else { "model" }),
                "active_tool": still_active.then(|| self.active_scenario.map(Self::scenario_tool)).flatten(),
                "active_tool_call_id": (still_active)
                    .then(|| self.active_tool_message.map(|index| format!("demo-live-{index}")))
                    .flatten(),
                "file_len": self.file_len,
                "updated_at_ms": 1_788_767_541_844_u64 + self.file_len,
            }
        })
    }
}

fn seed_messages() -> Vec<Value> {
    vec![
        json!({
            "timestamp": "2026-09-07T06:30:15.726Z",
            "id": "demo-user-0",
            "turn_id": "demo-turn-seed-1",
            "role": "user",
            "phase": null,
            "category": "user",
            "content": [{"kind": "text", "text": "Build a GitHub Pages demo using the same responsive Web UI."}],
            "tools": [],
        }),
        json!({
            "timestamp": "2026-09-07T06:30:21.000Z",
            "id": "demo-assistant-1",
            "turn_id": "demo-turn-seed-1",
            "role": "assistant",
            "phase": "commentary",
            "category": "assistant",
            "content": [{"kind": "text", "text": "I’ll keep the production frontend intact and replace only its command transport with a small in-browser demo server."}],
            "tools": [{
                "tool_index": 0,
                "name": "exec_command",
                "status": "completed",
                "preview": "cargo build --target wasm32-unknown-unknown",
                "has_output": true,
                "bytes": 284,
                "additions": null,
                "deletions": null,
                "file_count": null,
                "command_action_count": 2,
                "command_actions_parallel": false
            }],
        }),
        json!({
            "timestamp": "2026-09-07T06:31:04.000Z",
            "id": "demo-assistant-2",
            "turn_id": "demo-turn-seed-1",
            "role": "assistant",
            "phase": "commentary",
            "category": "assistant",
            "content": [{"kind": "text", "text": "The demo server now speaks the bridge request protocol and returns typed tool details."}],
            "tools": [{
                "tool_index": 0,
                "name": "apply_patch",
                "status": "completed",
                "preview": "已编辑 3 个文件",
                "has_output": true,
                "bytes": 1240,
                "additions": 86,
                "deletions": 4,
                "file_count": 3
            }],
        }),
        json!({
            "timestamp": "2026-09-07T06:31:40.000Z",
            "id": "demo-user-3",
            "turn_id": "demo-turn-seed-2",
            "role": "user",
            "phase": null,
            "category": "user",
            "content": [{"kind": "text", "text": "Can visitors try submitting a message without connecting to my Mac?"}],
            "tools": [],
        }),
        json!({
            "timestamp": "2026-09-07T06:31:46.000Z",
            "id": "demo-assistant-4",
            "turn_id": "demo-turn-seed-2",
            "role": "assistant",
            "phase": "final_answer",
            "category": "assistant",
            "content": [{"kind": "text", "text": "Yes. Try the composer below: the WASM state machine demonstrates submission, queue handoff, processing, and a simulated response entirely inside your browser."}, {"kind": "memory_citation", "source": "MEMORY.md:47-70", "note": "demo and deployment workflow"}, {"kind": "turn_usage", "total_tokens": 12480, "input_tokens": 11840, "cached_input_tokens": 9216, "output_tokens": 640}],
            "tools": [{
                "tool_index": 0,
                "name": "web_search",
                "status": "completed",
                "preview": "GitHub Pages WebAssembly MIME type",
                "has_output": true,
                "bytes": 376,
                "additions": null,
                "deletions": null,
                "file_count": null
            }],
        }),
        json!({
            "timestamp": "2026-09-07T06:32:01.000Z",
            "id": "demo-user-stack-1",
            "turn_id": "demo-turn-seed-3",
            "role": "user",
            "phase": null,
            "category": "user",
            "content": [{"kind": "text", "text": "Show computer-use screenshots in each tool result."}],
            "tools": [],
        }),
        json!({
            "timestamp": "2026-09-07T06:32:02.000Z",
            "id": "demo-user-stack-2",
            "turn_id": "demo-turn-seed-3",
            "role": "user",
            "phase": null,
            "category": "user",
            "content": [{"kind": "text", "text": "Let me choose among all screenshots below the preview."}],
            "tools": [],
        }),
        json!({
            "timestamp": "2026-09-07T06:32:03.000Z",
            "id": "demo-user-stack-3",
            "turn_id": "demo-turn-seed-3",
            "role": "user",
            "phase": null,
            "category": "user",
            "content": [{"kind": "text", "text": "Make the latest steer card cover the earlier cards."}],
            "tools": [],
        }),
        json!({
            "timestamp": "2026-09-07T06:32:04.000Z",
            "id": "demo-assistant-stack-4",
            "turn_id": "demo-turn-seed-3",
            "role": "assistant",
            "phase": "final_answer",
            "category": "assistant",
            "content": [{"kind": "text", "text": "The preview now shows every screenshot, and steer cards stack in message order."}, {"kind": "turn_usage", "total_tokens": 1632, "input_tokens": 1248, "cached_input_tokens": 312, "output_tokens": 384}],
            "tools": [],
        }),
    ]
}

fn models() -> Value {
    json!({"models": [
        {
            "id": "gpt-5.6-sol",
            "name": "GPT-5.6-Sol (demo)",
            "description": "A simulated model option for the Pages demo.",
            "default_effort": "medium",
            "efforts": [
                {"id": "low", "description": "Fast responses with lighter reasoning"},
                {"id": "medium", "description": "Balanced speed and reasoning depth"},
                {"id": "high", "description": "Greater reasoning depth"}
            ]
        },
        {
            "id": "gpt-5.4-mini",
            "name": "GPT-5.4-Mini (demo)",
            "description": "A compact simulated model option.",
            "default_effort": "low",
            "efforts": [
                {"id": "low", "description": "Fast demo responses"},
                {"id": "medium", "description": "More simulated reasoning"}
            ]
        }
    ]})
}

fn seed_tool_content(message_index: usize, tool_index: usize) -> Option<Value> {
    match (message_index, tool_index) {
        (1, 0) => Some(json!({
            "display_input": {
                "type": "commandExecution",
                "command": "cargo build --release --target wasm32-unknown-unknown -p codex-bridge-demo && npm run build",
                "commandActions": [
                    {"type": "build", "command": "cargo build --release --target wasm32-unknown-unknown \\\n  -p codex-bridge-demo", "path": "crates/codex-bridge-demo"},
                    {"type": "build", "command": "npm run build", "path": "web-ui"}
                ],
                "cwd": PROJECT_PATH
            },
            "tool": {"call_id": "demo-command", "name": "exec_command", "status": "completed", "input": {"type": "commandExecution"}, "output": {"exitCode": 0, "aggregatedOutput": "Finished release profile [optimized]"}}
        })),
        (2, 0) => Some(json!({
            "display_input": {"type": "fileChange", "changes": [
                {"path": format!("{PROJECT_PATH}/crates/codex-bridge-demo/src/lib.rs"), "kind": {"type": "add", "move_path": null}, "diff": "@@ -0,0 +1,5 @@\n+pub fn demo_command(request: &str) -> String {\n+    dispatch(request)\n+}\n"},
                {"path": format!("{PROJECT_PATH}/web-ui/src/api.js"), "kind": {"type": "update", "move_path": null}, "diff": "@@ -1,3 +1,5 @@\n+const demoMode = import.meta.env.VITE_CODEX_BRIDGE_DEMO === \\\"1\\\";\n export async function command(request) {\n"},
                {"path": format!("{PROJECT_PATH}/.github/workflows/pages.yml"), "kind": {"type": "update", "move_path": null}, "diff": "@@ -20,2 +20,4 @@\n+      - run: cargo build --target wasm32-unknown-unknown\n+      - run: npm run build\n"}
            ]},
            "tool": {"call_id": "demo-patch", "name": "apply_patch", "status": "completed", "input": {"type": "fileChange"}, "output": {"success": true}}
        })),
        (4, 0) => Some(json!({
            "display_input": {"type": "webSearch", "query": "GitHub Pages WebAssembly MIME type"},
            "tool": {"call_id": "demo-search", "name": "web_search", "status": "completed", "input": {"type": "webSearch", "query": "GitHub Pages WebAssembly MIME type"}, "output": {"result": "GitHub Pages serves .wasm assets for browser instantiation."}}
        })),
        _ => None,
    }
}

fn public_message(mut message: Value) -> Value {
    if let Some(tools) = message.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in tools {
            if let Some(fields) = tool.as_object_mut() {
                fields.remove("detail");
            }
        }
    }
    message
}

fn defer_completed_demo_turns(mut messages: Vec<Value>) -> Vec<Value> {
    let mut group_start = 0;
    while group_start < messages.len() {
        let Some(turn_id) = messages[group_start]
            .get("turn_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            group_start += 1;
            continue;
        };
        let mut group_end = group_start + 1;
        while group_end < messages.len()
            && messages[group_end].get("turn_id").and_then(Value::as_str) == Some(turn_id.as_str())
        {
            group_end += 1;
        }
        let completed = messages[group_start..group_end]
            .iter()
            .any(|message| message.get("phase").and_then(Value::as_str) == Some("final_answer"))
            || group_end < messages.len();
        if completed {
            let final_index = messages[group_start..group_end]
                .iter()
                .rposition(|message| {
                    message.get("role").and_then(Value::as_str) == Some("assistant")
                        && message.get("phase").and_then(Value::as_str) == Some("final_answer")
                })
                .or_else(|| {
                    messages[group_start..group_end]
                        .iter()
                        .rposition(|message| {
                            message.get("role").and_then(Value::as_str) == Some("assistant")
                        })
                })
                .map(|offset| group_start + offset);
            for (relative_index, message) in messages
                .iter_mut()
                .take(group_end)
                .skip(group_start)
                .enumerate()
            {
                let index = group_start + relative_index;
                let visible_user = message.get("role").and_then(Value::as_str) == Some("user")
                    && message.get("category").and_then(Value::as_str) == Some("user");
                let keep_content = visible_user || final_index == Some(index);
                let tools = message
                    .get("tools")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let tool_count = tools.len();
                let file_count = tools
                    .iter()
                    .filter_map(|tool| tool.get("file_count").and_then(Value::as_u64))
                    .sum::<u64>();
                if !keep_content {
                    message["content"] = json!([]);
                }
                if tool_count > 0 {
                    message["tools"] = json!([]);
                }
                if !keep_content || tool_count > 0 {
                    message["deferred"] = json!(true);
                    message["deferred_tool_count"] = json!(tool_count);
                    message["deferred_file_count"] = json!(file_count);
                }
            }
        }
        group_start = group_end;
    }
    messages
}

fn live_tool_content(state: &DemoState, message_index: usize, tool_index: usize) -> Option<Value> {
    state
        .messages
        .get(message_index)?
        .get("tools")?
        .as_array()?
        .get(tool_index)?
        .get("detail")
        .cloned()
        .or_else(|| seed_tool_content(message_index, tool_index))
}

fn success(result: Value) -> Value {
    json!({"ok": true, "result": result})
}

fn error(code: &str, message: impl Into<String>) -> Value {
    json!({"ok": false, "error": {"code": code, "message": message.into()}})
}

fn dispatch(request: Value, state: &mut DemoState) -> Value {
    let Some(command) = request.get("command").and_then(Value::as_str) else {
        return error("invalid_request", "command must be a string");
    };
    let thread_id = request
        .get("thread_id")
        .and_then(Value::as_str)
        .unwrap_or(PRIMARY_THREAD);

    let result = match command {
        "token_usage_windows" => json!({
            "seven_days": {"total_tokens": 128_400, "input_tokens": 96_200, "output_tokens": 32_200, "cached_input_tokens": 47_500},
            "thirty_days": {"total_tokens": 534_900, "input_tokens": 401_000, "output_tokens": 133_900, "cached_input_tokens": 189_000},
            "updated_at": 0
        }),
        "weekly_usage_history" => {
            let now = request
                .get("now_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(1_790_000_000);
            let samples = (0..=56)
                .map(|index| {
                    json!({
                        "observed_at": now.saturating_sub((56 - index) * 3 * 60 * 60),
                        "remaining_percent": 82 - index / 3,
                        "resets_at": now + 2 * 24 * 60 * 60,
                        "error_code": null,
                    })
                })
                .collect::<Vec<_>>();
            json!({"samples": samples})
        }
        "status" => json!({
            "service": "codex-bridge-demo",
            "status": "ready",
            "demo": true,
            "live_simulation": true,
            "protocol_version": 35,
            "capabilities": {
                "audio_transcription": {
                    "enabled": true,
                    "reason": null,
                    "auth_mode": "demo",
                    "backend": "demo_wasm"
                }
            },
            "managed_services": {
                "codex_gui": {"available": false, "gui_running": false, "interposition_expected": false, "ws_environment_configured": false, "ws_environment_matches_expected": null, "local_daemon_environment_set": false, "stdio_app_server_count": 0, "inspection_error": null},
                "app_server": {"enabled": true, "status": {"running": true, "restart_count": state.app_server_restart_count}},
                "desktop_interposition": {"enabled": false, "listen": null, "capability": null, "max_frame_bytes": 67_108_864, "max_message_bytes": 67_108_864, "status": {"running": false, "restart_count": 0}},
                "whisper": {"enabled": false, "fallback": true, "needed": false, "listen": null, "model": null, "language": null, "prompt": null, "simplify_chinese": false, "threads": null, "status": {"running": false, "restart_count": 0}}
            },
            "runtime_resources": {
                "memory": {"peak_rss_bytes": 12_582_912},
                "session_cache": {"message_entries": 1, "message_capacity": 10, "messages": 42, "rollout_bytes": 48_320, "tool_records": 2, "summary_threads": 2, "activity_entries": 1},
                "tool_cache": {"threads": 1, "messages": 12, "tool_calls": 2},
                "project_cache": {"indexed": true},
                "performance": {"capacity": 128, "samples": 0, "summary": [], "recent": []}
            },
            "rollout_store": {"available": true, "codex_home": "/demo/.codex", "read_only": true},
            "selected_thread_id": PRIMARY_THREAD,
            "write_backend": {"app_server_available": true, "app_server_mode": "demo_wasm", "standalone_fallback": false}
        }),
        "ls" => {
            let mut threads = vec![state.thread(PRIMARY_THREAD), state.thread(SECONDARY_THREAD)];
            threads.sort_by(|left, right| {
                right["updated_at_ms"]
                    .as_u64()
                    .cmp(&left["updated_at_ms"].as_u64())
            });
            let available = threads.len();
            threads.truncate(
                request
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(50)
                    .min(50) as usize,
            );
            json!({"source": "demo_wasm", "returned": threads.len(), "available": available, "threads": threads})
        }
        "projects" => json!({
            "source": "demo_wasm",
            "include_archived": request.get("include_archived").and_then(Value::as_bool).unwrap_or(false),
            "projects": [
                {"name": "codex-bridge", "path": PROJECT_PATH, "kind": "project", "thread_count": 1, "archived_count": 0, "updated_at_ms": 1_788_767_541_844_u64},
                {"name": "previous-project", "path": HISTORICAL_PROJECT_PATH, "kind": "project", "thread_count": 0, "archived_count": 0, "updated_at_ms": 1_788_760_000_000_u64},
                {"name": "Chats", "path": CHATS_PROJECT_PATH, "kind": "chats", "thread_count": 1, "archived_count": 0, "updated_at_ms": 1_788_767_500_000_u64}
            ]
        }),
        "project_threads" => {
            let project_path = request
                .get("project_path")
                .and_then(Value::as_str)
                .unwrap_or(PROJECT_PATH);
            let threads = if project_path == CHATS_PROJECT_PATH {
                vec![state.thread(SECONDARY_THREAD)]
            } else if project_path == HISTORICAL_PROJECT_PATH {
                Vec::new()
            } else {
                vec![state.thread(PRIMARY_THREAD)]
            };
            let available = threads.len();
            json!({
                "source": "demo_wasm",
                "project_path": project_path,
                "threads": threads,
                "offset": 0,
                "returned": available,
                "available": available
            })
        }
        "thread_priority" => {
            let mut row = state.thread(SECONDARY_THREAD);
            row["priority"] = json!("unread");
            json!({"threads": [], "unread": [row]})
        }
        "project_pin" => {
            let path = &request["project_path"];
            let mut paths = state.pin_layout["pinned_projects"].as_array().cloned().unwrap_or_default();
            paths.retain(|p| p != path);
            if request["pinned"] == true {
                paths.push(path.clone());
                state.pin_layout["show_projects"] = json!(true);
            }
            state.pin_layout["pinned_projects"] = json!(paths);
            json!({"layout": state.pin_layout})
        }
        "pin_layout_set" => {
            state.pin_layout = request["layout"].clone();
            json!({"layout": state.pin_layout})
        }
        "thread_pins" => {
            let thread_ids = state.pinned_thread.iter().collect::<Vec<_>>();
            let threads = thread_ids
                .iter()
                .map(|thread_id| state.thread(thread_id))
                .collect::<Vec<_>>();
            json!({"available": true, "section_id": "demo-pins", "layout":state.pin_layout, "thread_ids": thread_ids, "threads": threads})
        }
        "thread_goal_get" => json!({
            "thread_id": thread_id,
            "goal": if thread_id == PRIMARY_THREAD { state.goal.clone() } else { Value::Null },
        }),
        "async_questions" => json!({"questions": [], "notices": []}),
        "thread_goal_clear" => {
            if thread_id == PRIMARY_THREAD && !state.goal.is_null() {
                if state.goal["status"] != "paused" {
                    return error("goal_not_paused", "Pause the goal before deleting it");
                }
                state.goal = Value::Null;
            }
            json!({"action": "thread_goal_clear", "thread_id": thread_id, "goal": null})
        }
        "thread_goal_set" => {
            if thread_id != PRIMARY_THREAD {
                return error("goal_not_found", "the demo thread has no goal");
            }
            if let Some(objective) = request.get("objective").and_then(Value::as_str) {
                if objective.trim().is_empty() {
                    return error("invalid_goal_objective", "goal objective cannot be empty");
                }
                state.goal["objective"] = json!(objective.trim());
            }
            if let Some(status) = request.get("status").and_then(Value::as_str) {
                if !matches!(status, "active" | "paused") {
                    return error("invalid_goal_status", "unsupported demo goal status");
                }
                state.goal["status"] = json!(status);
            }
            state.goal["updatedAt"] = json!(1_788_767_600_u64);
            json!({"action": "thread_goal_set", "thread_id": thread_id, "goal": state.goal.clone()})
        }
        "thread_pin" => {
            let pinned = request
                .get("pinned")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if pinned {
                state.pinned_thread = Some(thread_id.to_owned());
            } else if state.pinned_thread.as_deref() == Some(thread_id) {
                state.pinned_thread = None;
            }
            json!({"thread_id": thread_id, "pinned": pinned})
        }
        "current" | "select" => {
            json!({"thread": state.thread(thread_id), "selection": {"method": "demo", "authoritative": true}})
        }
        "messages" | "subagent_messages" => {
            let total = state.messages.len();
            let end = request
                .get("before")
                .and_then(Value::as_u64)
                .map(|value| value as usize)
                .unwrap_or(total)
                .min(total);
            let limit = request.get("limit").and_then(Value::as_u64).unwrap_or(30) as usize;
            let start = end.saturating_sub(limit);
            let messages = state.messages[start..end]
                .iter()
                .enumerate()
                .map(|(offset, message)| {
                    let mut message = public_message(message.clone());
                    message["message_index"] = json!(start + offset);
                    message
                })
                .collect::<Vec<_>>();
            let messages = defer_completed_demo_turns(messages);
            json!({
                "source": "demo_wasm",
                "tool_source": "demo_wasm",
                "repair_required": false,
                "statistics": {
                    "turns": 3,
                    "completed_turns": 3,
                    "cancelled_turns": 0,
                    "tool_calls": 3,
                    "total_duration_ms": 45000,
                    "total_tokens": 14472,
                    "model_usage": {
                        "gpt-6-sol": {"total_tokens": 12840, "input_tokens": 11200, "cached_input_tokens": 7000, "output_tokens": 1640},
                        "gpt-6-luna": {"total_tokens": 1632, "input_tokens": 1248, "cached_input_tokens": 612, "output_tokens": 384}
                    },
                    "input_tokens": 12448,
                    "cached_input_tokens": 7612,
                    "output_tokens": 2024
                },
                "thread": state.thread(thread_id),
                "messages": messages,
                "page": {"start": start, "end": end, "total": total, "has_more": start > 0, "before": start}
            })
        }
        "client_performance" => json!({"recorded": true}),
        "turn_messages" => {
            let Some(turn_id) = request.get("turn_id").and_then(Value::as_str) else {
                return error("invalid_request", "turn_id must be a string");
            };
            let messages = state
                .messages
                .iter()
                .enumerate()
                .filter(|(_, message)| {
                    message.get("turn_id").and_then(Value::as_str) == Some(turn_id)
                })
                .map(|(message_index, message)| {
                    let mut message = public_message(message.clone());
                    message["message_index"] = json!(message_index);
                    message
                })
                .collect::<Vec<_>>();
            if messages.is_empty() {
                return error("turn_not_found", "the demo turn was not found");
            }
            json!({
                "source": "demo_wasm",
                "tool_source": "demo_wasm",
                "thread_id": thread_id,
                "turn_id": turn_id,
                "messages": messages,
            })
        }
        "tool_content" => {
            let message_index = request
                .get("message_index")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let tool_index = request
                .get("tool_index")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let Some(mut detail) = live_tool_content(state, message_index, tool_index) else {
                return error(
                    "tool_content_not_found",
                    "the demo has no detail for this tool",
                );
            };
            detail["thread_id"] = json!(thread_id);
            detail["message_index"] = json!(message_index);
            detail["tool_index"] = json!(tool_index);
            detail
        }
        "thread_watch" => json!({
            "thread_id": thread_id,
            "subscribed": true,
            "writer_lock": {"state":"owned", "read_only":false, "reason":null}
        }),
        "thread_writer_release" => json!({
            "thread_id": thread_id,
            "writer_lock": {"state":"released", "read_only":true, "reason":null}
        }),
        "thread_writer_acquire" => json!({
            "thread_id": thread_id,
            "writer_lock": {"state":"owned", "read_only":false, "reason":null}
        }),
        "pending_messages" => state.pending_messages(),
        "pending_message_delete" => {
            let requested_id = request
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let Some(index) = state
                .pending
                .iter()
                .position(|pending| pending.id == requested_id && pending.thread_id == thread_id)
            else {
                return error(
                    "pending_message_not_found",
                    "the demo message already handed off",
                );
            };
            let pending = state.pending.remove(index);
            json!({"id": pending.id, "thread_id": pending.thread_id, "text": pending.prompt, "attachments": pending.attachments, "message_action": pending.action, "queue_deleted": true})
        }
        "pending_messages_merge" => {
            let requested_id = request
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let mergeable = state
                .pending
                .iter()
                .filter(|pending| {
                    pending.thread_id == thread_id
                        && pending.action == "queue"
                        && pending.status == "queued"
                        && pending.attachments.is_empty()
                })
                .cloned()
                .collect::<Vec<_>>();
            if mergeable.len() < 2 || mergeable.iter().all(|pending| pending.id != requested_id) {
                return error(
                    "pending_messages_not_mergeable",
                    "the demo needs two queued text messages to merge",
                );
            }
            let ids = mergeable
                .iter()
                .map(|pending| pending.id.as_str())
                .collect::<std::collections::HashSet<_>>();
            state
                .pending
                .retain(|pending| !ids.contains(pending.id.as_str()));
            let merged_text = mergeable
                .iter()
                .map(|pending| pending.text.trim())
                .collect::<Vec<_>>()
                .join("\n\n");
            let merged_id = format!("demo-merged-{}", state.next_pending);
            state.next_pending += 1;
            state.pending.push(PendingMessage {
                id: merged_id.clone(),
                thread_id: thread_id.to_owned(),
                text: merged_text.clone(),
                prompt: merged_text.clone(),
                action: "queue".to_owned(),
                status: "queued".to_owned(),
                polls: 0,
                attachments: Vec::new(),
            });
            json!({"action":"pending_messages_merge", "thread_id":thread_id, "merged_count":mergeable.len(), "removed_ids":mergeable.iter().map(|entry| &entry.id).collect::<Vec<_>>(), "message":{"id":merged_id,"text":merged_text}})
        }
        "pending_message_start" => {
            if state.active_thread.is_some() {
                return error(
                    "active_turn",
                    "stop the active demo turn before continuing the queue",
                );
            }
            let requested_id = request
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let Some(index) = state.pending.iter().position(|pending| {
                pending.id == requested_id
                    && pending.thread_id == thread_id
                    && pending.action == "queue"
            }) else {
                return error(
                    "pending_message_not_queued",
                    "the demo message is no longer queued",
                );
            };
            let pending = state.pending.remove(index);
            state.start_run(pending);
            json!({"action": "pending_message_start", "status": "accepted", "pending_id": requested_id, "thread_id": thread_id, "turn_id": "demo-turn-processing"})
        }
        "draft_send" => {
            let Some(item) = state.pending.iter_mut().find(|p| {
                p.thread_id == thread_id && p.action == "draft" && request["id"] == p.id
            }) else {
                return error("draft_not_found", "Draft no longer exists");
            };
            item.action = "queue".into();
            item.status = "queued".into();
            json!({"status":"queued","pending_id":item.id})
        }
        "draft_save" | "send" | "steer" => {
            let text = request
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let attachments = request
                .get("attachments")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if attachments
                .iter()
                .any(|attachment| attachment.get("type").and_then(Value::as_str) == Some("audio"))
            {
                return error(
                    "invalid_attachment",
                    "audio must be transcribed before demo message submission",
                );
            }
            if text.is_empty() && attachments.is_empty() {
                return error(
                    "invalid_request",
                    "message must contain text or an attachment",
                );
            }
            if command == "steer"
                && (state.active_thread.as_deref() != Some(thread_id) || state.active_ticks == 0)
            {
                return error("no_active_turn", "start a demo run before steering it");
            }
            let action = match command { "steer" => "steer", "draft_save" => "draft", _ => "queue" };
            let id = request
                .get("submission_id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("demo-pending-{}", state.next_pending));
            if let Some(existing) = state.pending.iter().find(|pending| pending.id == id) {
                json!({
                    "action": command,
                    "status": existing.status,
                    "pending_id": id,
                    "thread_id": thread_id,
                    "target": "demo_wasm",
                    "replayed": true,
                })
            } else if let Some(existing) = state.completed_submissions.get(&id) {
                json!({
                    "action": command,
                    "status": existing.status,
                    "pending_id": id,
                    "thread_id": thread_id,
                    "target": "demo_wasm",
                    "replayed": true,
                })
            } else {
                state.next_pending += 1;
                let mut summary = text.to_owned();
                for attachment in &attachments {
                    summary.push_str(match attachment.get("type").and_then(Value::as_str) {
                        Some("pasted_text") => "\n[Pasted text attachment]",
                        Some("file") => "\n[File attachment]",
                        _ => "\n[Image attachment]",
                    });
                }
                state.pending.push(PendingMessage {
                    id: id.clone(),
                    thread_id: thread_id.to_owned(),
                    text: summary,
                    prompt: text.to_owned(),
                    action: action.to_owned(),
                    status: if action == "draft" { action.into() } else { format!("{action}ing") },
                    polls: 0,
                    attachments,
                });
                json!({"id":id, "action": command, "status": if action == "draft" { "draft" } else if command == "steer" { "steered" } else { "queued" }, "pending_id": id, "thread_id": thread_id, "target": "demo_wasm"})
            }
        }
        "thread_activity" => state.activity(thread_id),
        "interrupt" => {
            if state.active_thread.as_deref() != Some(thread_id) || state.active_ticks == 0 {
                return error(
                    "no_active_turn",
                    format!("thread {thread_id} has no active demo turn"),
                );
            }
            state.cancel_progress_tool();
            state.active_ticks = 0;
            state.active_thread = None;
            state.active_scenario = None;
            state.active_variant = 0;
            state.active_tool_message = None;
            state.messages.push(json!({
                "timestamp": "2026-09-08T08:00:06.000Z",
                "id": format!("demo-cancelled-{}", state.messages.len()),
                "turn_id": "demo-turn-processing",
                "role": "assistant",
                "phase": "final_answer",
                "category": "assistant",
                "content": [{"kind": "text", "text": "Demo run cancelled. Any queued message remains available to withdraw or run next."}],
                "tools": [],
            }));
            state.file_len += 1;
            json!({"thread_id": thread_id, "status": "interrupted", "backend": "demo_wasm"})
        }
        "composer_status" => json!({
            "thread_id": thread_id,
            "model": state.model,
            "reasoning_effort": state.effort,
            "weekly_usage": {"remaining_percent": 63, "resets_at": 1_790_000_000_u64}
        }),
        "composer_options" => models(),
        "skills_list" => json!({
            "thread_id": thread_id,
            "skills": [{
                "name": "demo",
                "description": "Explore the interactive demo",
                "scope": "repo"
            }]
        }),
        "thread_compact" => json!({
            "action": "thread_compact",
            "thread_id": thread_id,
            "status": "started"
        }),
        "audio_transcribe" => {
            let audio = request.get("audio").and_then(Value::as_object);
            if audio
                .and_then(|value| value.get("data"))
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
            {
                return error("invalid_audio", "the demo transcription requires PCM audio");
            }
            json!({
                "action": "audio_transcribe",
                "thread_id": thread_id,
                "text": "Please summarize the current implementation and keep the answer concise.",
                "backend": "demo_wasm"
            })
        }
        "thread_approval_mode" => {
            if let Some(mode) = request.get("mode") {
                let Some(mode @ ("auto_review" | "full_access")) = mode.as_str() else {
                    return error("invalid_request", "unknown approval mode");
                };
                state.approvals.insert(thread_id.to_owned(), mode.to_owned());
            }
            json!({"thread_id":thread_id, "mode":state.approvals.get(thread_id)
                .map(String::as_str).unwrap_or("auto_review")})
        }
        "thread_settings_update" => {
            state.model = request
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("gpt-5.6-sol")
                .to_owned();
            state.effort = request
                .get("effort")
                .and_then(Value::as_str)
                .unwrap_or("medium")
                .to_owned();
            json!({"thread_id": thread_id, "model": state.model, "reasoning_effort": state.effort, "backend": "demo_wasm"})
        }
        "temporary_thread_create" => {
            let source_thread_id = request
                .get("thread_id")
                .and_then(Value::as_str)
                .unwrap_or(PRIMARY_THREAD);
            let last_turn_id = request
                .get("last_turn_id")
                .and_then(Value::as_str)
                .unwrap_or("latest");
            let temporary_id = state.next_temporary;
            state.next_temporary += 1;
            json!({
                "action": "temporary_thread_create",
                "source_thread_id": source_thread_id,
                "thread": {
                    "id": format!("demo-temporary-{source_thread_id}-{last_turn_id}-{temporary_id}"),
                    "ephemeral": true,
                    "forked_from_id": source_thread_id,
                },
                "backend": "demo_wasm",
            })
        }
        "temporary_turn_start" => {
            let text = request
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if text.trim().is_empty() {
                return error("invalid_request", "temporary message must contain text");
            }
            json!({
                "action": "temporary_turn_start",
                "thread_id": thread_id,
                "turn_id": "demo-temporary-turn",
                "backend": "demo_wasm",
                "demo_reply": "This is a simulated answer in an in-memory temporary branch. It is intentionally excluded from the demo session history.",
            })
        }
        "temporary_turn_interrupt" => json!({
            "action": "temporary_turn_interrupt",
            "thread_id": thread_id,
            "turn_id": request.get("turn_id"),
            "backend": "demo_wasm",
        }),
        "tool_group_summarize" => json!({
            "status": "completed",
            "text": "This group inspected the project and updated the requested files. Probe and git inspection steps were incidental.",
        }),
        "thread_create_start" => {
            state.worktree_job_polled = false;
            json!({"action":"thread_create_start", "status":"running", "job_id":"demo-worktree-job"})
        }
        "thread_create_status" => {
            if !state.worktree_job_polled {
                state.worktree_job_polled = true;
                json!({"action":"thread_create_status", "status":"running", "job_id":"demo-worktree-job", "elapsed_ms":900})
            } else {
                json!({
                    "action":"thread_create",
                    "project_path":PROJECT_PATH,
                    "location":"worktree",
                    "worktree_path":"/demo/worktrees/new-session",
                    "thread":state.thread(SECONDARY_THREAD)
                })
            }
        }
        "thread_rename" => {
            let name = request
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if name.is_empty() || name.chars().count() > 200 {
                return error(
                    "invalid_thread_name",
                    "thread name must contain between 1 and 200 characters",
                );
            }
            state
                .renamed_threads
                .insert(thread_id.to_owned(), name.to_owned());
            state.file_len += 1;
            json!({"thread_id": thread_id, "name": name, "status": "renamed", "backend": "demo_wasm"})
        }
        "workspace_diff" => json!({
            "thread_id": thread_id,
            "repository": PROJECT_PATH,
            "base_branch": "main",
            "base_sha": "da7e084d14eccd6cac359726d802e78ddd1f54de",
            "semantics": "demo_uncommitted_worktree_vs_head",
            "clean": false,
            "files_changed": 4,
            "additions": 214,
            "deletions": 18,
            "untracked_files": 1,
            "untracked_lines_skipped": 0
        }),
        "managed_app_server_restart" => {
            state.app_server_restart_count = state.app_server_restart_count.saturating_add(1);
            json!({"action": "managed_app_server_restart", "status": "requested"})
        }
        "tail" => {
            json!({"source": "demo_wasm", "messages": state.messages.iter().cloned().map(public_message).collect::<Vec<_>>(), "messages_total": state.messages.len()})
        }
        "pending" => json!({"requests": []}),
        "scroll" => json!({"status": "simulated", "direction": request.get("direction")}),
        "message_content" => {
            return error(
                "message_content_not_found",
                "the demo messages are already fully loaded",
            )
        }
        "thread_create"
        | "thread_archive"
        | "thread_repair_ordinals"
        | "approve"
        | "decline"
        | "host_exec"
        | "app_server_rpc" => {
            return error(
                "demo_limited",
                "This operation is intentionally unavailable in the public WASM demo",
            )
        }
        _ => {
            return error(
                "unknown_command",
                format!("unsupported demo command: {command}"),
            )
        }
    };
    success(result)
}

pub fn handle_json(request: &str) -> String {
    let response = match serde_json::from_str::<Value>(request) {
        Ok(request) => STATE.with(|state| dispatch(request, &mut state.borrow_mut())),
        Err(parse_error) => error("invalid_json", parse_error.to_string()),
    };
    serde_json::to_string(&response).expect("demo response serializes")
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn demo_alloc(len: usize) -> *mut u8 {
    let mut bytes = vec![0_u8; len].into_boxed_slice();
    let pointer = bytes.as_mut_ptr();
    std::mem::forget(bytes);
    pointer
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn demo_free(pointer: *mut u8, len: usize) {
    if !pointer.is_null() {
        // SAFETY: the pointer and exact length come from `demo_alloc` or `demo_command`.
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
            pointer, len,
        )));
    }
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub unsafe extern "C" fn demo_command(pointer: *const u8, len: usize) -> u64 {
    // SAFETY: JavaScript writes `len` initialized bytes into a `demo_alloc` allocation.
    let request = std::slice::from_raw_parts(pointer, len);
    let request = std::str::from_utf8(request).unwrap_or("{}");
    let mut response = handle_json(request).into_bytes().into_boxed_slice();
    let response_len = response.len() as u64;
    let response_pointer = response.as_mut_ptr() as usize as u64;
    std::mem::forget(response);
    (response_len << 32) | (response_pointer & 0xffff_ffff)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(response: Value) -> Value {
        assert_eq!(response["ok"], true, "unexpected demo response: {response}");
        response["result"].clone()
    }

    fn land_pending_message(state: &mut DemoState) {
        for _ in 0..3 {
            result(dispatch(json!({"command": "pending_messages"}), state));
        }
    }

    fn finish_active_run(state: &mut DemoState) {
        while state.active_ticks > 0 {
            result(dispatch(
                json!({"command": "thread_activity", "thread_id": PRIMARY_THREAD}),
                state,
            ));
        }
    }

    #[test]
    fn drafts_only_queue_after_explicit_send() {
        let mut state = DemoState::new();
        let saved = result(dispatch(json!({
            "command":"draft_save", "thread_id":PRIMARY_THREAD,
            "submission_id":"example", "text":"later",
        }), &mut state));
        land_pending_message(&mut state);
        assert_eq!(state.pending_messages()["messages"][0]["status"], "draft");
        let send = json!({"command":"draft_send","thread_id":PRIMARY_THREAD,"id":saved["id"]});
        assert_eq!(result(dispatch(send.clone(), &mut state))["status"], "queued");
        assert_eq!(dispatch(send, &mut state)["ok"], false);
        assert_eq!(state.pending.len(), 1);
        assert_eq!(state.pending[0].action, "queue");
    }

    #[test]
    fn status_identifies_the_wasm_demo() {
        let response: Value =
            serde_json::from_str(&handle_json(r#"{"command":"status"}"#)).unwrap();
        assert_eq!(response["result"]["demo"], true);
        assert_eq!(response["result"]["live_simulation"], true);
        assert_eq!(response["result"]["protocol_version"], 35);
    }

    #[test]
    fn managed_app_server_restart_updates_demo_status() {
        let mut state = DemoState::new();
        let restart = result(dispatch(
            json!({"command": "managed_app_server_restart"}),
            &mut state,
        ));
        assert_eq!(restart["status"], "requested");
        let status = result(dispatch(json!({"command": "status"}), &mut state));
        assert_eq!(
            status["managed_services"]["app_server"]["status"]["restart_count"],
            1
        );
    }

    #[test]
    fn goal_can_be_read_paused_resumed_and_edited() {
        let mut state = DemoState::new();
        let initial = result(dispatch(
            json!({"command": "thread_goal_get", "thread_id": PRIMARY_THREAD}),
            &mut state,
        ));
        assert_eq!(initial["goal"]["status"], "active");

        let paused = result(dispatch(
            json!({"command": "thread_goal_set", "thread_id": PRIMARY_THREAD, "status": "paused"}),
            &mut state,
        ));
        assert_eq!(paused["goal"]["status"], "paused");

        let edited = result(dispatch(
            json!({"command": "thread_goal_set", "thread_id": PRIMARY_THREAD, "objective": "Updated demo objective", "status": "active"}),
            &mut state,
        ));
        assert_eq!(edited["goal"]["status"], "active");
        assert_eq!(edited["goal"]["objective"], "Updated demo objective");
        assert_eq!(edited["goal"]["tokenBudget"], 50_000);
    }

    #[test]
    fn messages_have_exact_page_indices() {
        let mut state = DemoState::new();
        let total = state.messages.len();
        let response = dispatch(
            json!({"command": "messages", "thread_id": PRIMARY_THREAD, "limit": 2}),
            &mut state,
        );
        assert_eq!(response["result"]["page"]["start"], total - 2);
        assert_eq!(response["result"]["page"]["end"], total);
        assert_eq!(
            response["result"]["messages"][0]["message_index"],
            total - 2
        );
    }

    #[test]
    fn queued_message_moves_through_buffer_and_into_history() {
        let mut state = DemoState::new();
        let before = state.messages.len();
        let response = result(dispatch(
            json!({"command": "send", "thread_id": PRIMARY_THREAD, "text": "Try the demo"}),
            &mut state,
        ));
        assert_eq!(response["status"], "queued");
        let pending = state.pending_messages();
        assert_eq!(pending["messages"][0]["status"], "queued");
        assert_eq!(pending["messages"][0]["action"], "queue");
        assert_eq!(state.pending_messages()["messages"][0]["status"], "queued");
        assert!(state.pending_messages()["messages"]
            .as_array()
            .unwrap()
            .is_empty());
        assert_eq!(state.messages.len(), before + 1);
        assert_eq!(state.active_ticks, 40);
    }

    #[test]
    fn polling_refreshes_activity_and_lands_the_demo_reply() {
        let mut state = DemoState::new();
        let initial_messages = state.messages.len();
        let initial_file_len = state.file_len;
        result(dispatch(
            json!({"command": "send", "thread_id": PRIMARY_THREAD, "text": "Refresh me"}),
            &mut state,
        ));
        land_pending_message(&mut state);

        let active = result(dispatch(
            json!({"command": "thread_activity", "thread_id": PRIMARY_THREAD}),
            &mut state,
        ));
        assert_eq!(active["activity"]["active_turn_id"], "demo-turn-processing");
        assert!(active["activity"]["file_len"].as_u64().unwrap() > initial_file_len);

        finish_active_run(&mut state);
        let completed = result(dispatch(
            json!({"command": "thread_activity", "thread_id": PRIMARY_THREAD}),
            &mut state,
        ));
        assert!(completed["activity"]["active_turn_id"].is_null());

        let messages = result(dispatch(
            json!({"command": "messages", "thread_id": PRIMARY_THREAD, "limit": 30}),
            &mut state,
        ));
        let total = messages["page"]["total"].as_u64().unwrap() as usize;
        assert!((initial_messages + 4..=initial_messages + 6).contains(&total));
        assert_eq!(
            messages["messages"][initial_messages]["content"][0]["text"],
            "Refresh me"
        );
        assert!(
            messages["messages"].as_array().unwrap().last().unwrap()["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("simulated")
        );
    }

    #[test]
    fn prompt_variants_randomize_intermediate_and_completion_metadata() {
        let mut saw_memory = [false; 2];
        let mut saw_usage = [false; 2];
        let mut saw_extra_progress = [false; 2];
        for index in 0..64 {
            let variant = DemoState::behavior_for(&format!("demo prompt {index}"), index + 1);
            saw_memory[usize::from(!variant.is_multiple_of(3))] = true;
            saw_usage[usize::from(!variant.is_multiple_of(4))] = true;
            saw_extra_progress[usize::from(variant & 3 != 0)] = true;
        }
        assert_eq!(saw_memory, [true, true]);
        assert_eq!(saw_usage, [true, true]);
        assert_eq!(saw_extra_progress, [true, true]);
    }

    #[test]
    fn active_demo_turn_can_be_interrupted_once() {
        let mut state = DemoState::new();
        result(dispatch(
            json!({"command": "send", "thread_id": PRIMARY_THREAD, "text": "Stop me"}),
            &mut state,
        ));
        land_pending_message(&mut state);
        result(dispatch(
            json!({"command": "thread_activity", "thread_id": PRIMARY_THREAD}),
            &mut state,
        ));
        result(dispatch(
            json!({"command": "thread_activity", "thread_id": PRIMARY_THREAD}),
            &mut state,
        ));
        let messages_after_handoff = state.messages.len();
        let file_len_before_interrupt = state.file_len;

        let interrupted = result(dispatch(
            json!({"command": "interrupt", "thread_id": PRIMARY_THREAD}),
            &mut state,
        ));
        assert_eq!(interrupted["status"], "interrupted");
        assert_eq!(state.active_thread, None);
        assert_eq!(state.active_ticks, 0);
        assert_eq!(state.messages.len(), messages_after_handoff + 1);
        assert_eq!(
            state.messages[messages_after_handoff - 1]["tools"][0]["status"],
            "cancelled"
        );
        assert!(state.messages.last().unwrap()["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("cancelled"));
        assert!(state.file_len > file_len_before_interrupt);

        let inactive = result(dispatch(
            json!({"command": "thread_activity", "thread_id": PRIMARY_THREAD}),
            &mut state,
        ));
        assert!(inactive["activity"]["active_turn_id"].is_null());
        let duplicate = dispatch(
            json!({"command": "interrupt", "thread_id": PRIMARY_THREAD}),
            &mut state,
        );
        assert_eq!(duplicate["ok"], false);
        assert_eq!(duplicate["error"]["code"], "no_active_turn");
    }

    #[test]
    fn active_run_accepts_steer_and_keeps_queued_work_withdrawable() {
        let mut state = DemoState::new();
        result(dispatch(
            json!({"command": "send", "thread_id": PRIMARY_THREAD, "text": "Fix the demo code"}),
            &mut state,
        ));
        land_pending_message(&mut state);

        let queued = result(dispatch(
            json!({"command": "send", "thread_id": PRIMARY_THREAD, "text": "Then summarize it"}),
            &mut state,
        ));
        let steer = result(dispatch(
            json!({"command": "steer", "thread_id": PRIMARY_THREAD, "text": "Keep the answer short"}),
            &mut state,
        ));
        result(dispatch(json!({"command": "pending_messages"}), &mut state));
        let pending = result(dispatch(json!({"command": "pending_messages"}), &mut state));
        assert_eq!(pending["messages"].as_array().unwrap().len(), 1);
        assert_eq!(pending["messages"][0]["action"], "queue");
        assert_eq!(state.active_steers, vec!["Keep the answer short"]);

        let withdrawn = result(dispatch(
            json!({"command": "pending_message_delete", "thread_id": PRIMARY_THREAD, "id": queued["pending_id"]}),
            &mut state,
        ));
        assert_eq!(withdrawn["queue_deleted"], true);
        assert_eq!(withdrawn["text"], "Then summarize it");
        assert_ne!(queued["pending_id"], steer["pending_id"]);

        finish_active_run(&mut state);
        assert!(state.messages.last().unwrap()["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("follow-up instruction"));
    }

    #[test]
    fn queued_text_messages_can_be_merged_in_order() {
        let mut state = DemoState::new();
        for (id, text) in [("queue-a", "First request"), ("queue-b", "Second request")] {
            state.pending.push(PendingMessage {
                id: id.to_owned(),
                thread_id: PRIMARY_THREAD.to_owned(),
                text: text.to_owned(),
                prompt: text.to_owned(),
                action: "queue".to_owned(),
                status: "queued".to_owned(),
                polls: 0,
                attachments: Vec::new(),
            });
        }
        let merged = result(dispatch(
            json!({"command":"pending_messages_merge", "thread_id":PRIMARY_THREAD, "id":"queue-a"}),
            &mut state,
        ));
        assert_eq!(merged["merged_count"], 2);
        assert_eq!(merged["removed_ids"], json!(["queue-a", "queue-b"]));
        assert_eq!(state.pending.len(), 1);
        assert_eq!(state.pending[0].text, "First request\n\nSecond request");
        assert_eq!(state.pending[0].status, "queued");
    }

    #[test]
    fn audio_transcription_returns_editable_text_without_submitting_a_message() {
        let mut state = DemoState::new();
        let before = state.messages.len();
        let transcription = result(dispatch(
            json!({
                "command": "audio_transcribe",
                "thread_id": PRIMARY_THREAD,
                "audio": {"data": "AAAAAA==", "sample_rate": 24000, "num_channels": 1, "samples_per_channel": 2}
            }),
            &mut state,
        ));
        assert_eq!(state.messages.len(), before);
        assert_eq!(transcription["backend"], "demo_wasm");
        assert!(transcription["text"]
            .as_str()
            .unwrap()
            .contains("summarize"));

        let attachment = dispatch(
            json!({
                "command": "send",
                "thread_id": PRIMARY_THREAD,
                "text": "",
                "attachments": [{"type": "audio", "url": "data:audio/wav;base64,UklGRg=="}]
            }),
            &mut state,
        );
        assert_eq!(attachment["ok"], false);
        assert_eq!(attachment["error"]["code"], "invalid_attachment");
    }

    #[test]
    fn demo_exposes_the_frontend_baseline_contract() {
        let mut state = DemoState::new();
        for (request, field) in [
            (json!({"command": "status"}), "service"),
            (json!({"command": "projects"}), "projects"),
            (
                json!({"command": "project_threads", "project_path": PROJECT_PATH}),
                "threads",
            ),
            (json!({"command": "composer_options"}), "models"),
            (
                json!({"command": "workspace_diff", "thread_id": PRIMARY_THREAD}),
                "files_changed",
            ),
        ] {
            assert!(result(dispatch(request, &mut state)).get(field).is_some());
        }
    }

    #[test]
    fn project_history_keeps_projects_without_current_threads() {
        let mut state = DemoState::new();
        let projects = result(dispatch(json!({"command": "projects"}), &mut state));
        let historical = projects["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|project| project["path"] == HISTORICAL_PROJECT_PATH)
            .unwrap();
        assert_eq!(historical["thread_count"], 0);
        let threads = result(dispatch(
            json!({"command": "project_threads", "project_path": HISTORICAL_PROJECT_PATH}),
            &mut state,
        ));
        assert_eq!(threads["available"], 0);
        assert!(threads["threads"].as_array().unwrap().is_empty());
    }

    #[test]
    fn pinning_tracks_the_selected_demo_thread() {
        let mut state = DemoState::new();
        dispatch(
            json!({"command": "thread_pin", "thread_id": SECONDARY_THREAD, "pinned": true}),
            &mut state,
        );
        let pins = dispatch(json!({"command": "thread_pins"}), &mut state);
        assert_eq!(pins["result"]["thread_ids"], json!([SECONDARY_THREAD]));
        assert_eq!(pins["result"]["threads"][0]["id"], SECONDARY_THREAD);
        assert_eq!(state.thread(PRIMARY_THREAD)["pinned"], false);
        assert_eq!(state.thread(SECONDARY_THREAD)["pinned"], true);
    }
}
