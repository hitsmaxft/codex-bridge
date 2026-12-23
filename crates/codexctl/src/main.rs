use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use clap::{ArgGroup, Args, Parser, Subcommand, ValueEnum};
use codex_bridge::delegation::{valid_id, MessageOrigin, Priority};
use codex_bridge::{default_socket_path, Request, Response, ScrollDirection};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Parser)]
#[command(
    version,
    about = "Control a running Codex Desktop through codex-bridge"
)]
struct Cli {
    /// Override the bridge control socket path.
    #[arg(long, global = true, value_name = "PATH")]
    socket: Option<PathBuf>,

    /// Target thread for usage/show/send/steer/interrupt/host-exec/relocate/thread rename/thread goal/thread model, overriding daemon selection.
    #[arg(long, global = true, value_name = "THREAD_ID")]
    thread: Option<String>,

    /// Sending session for send, steer and new --prompt (defaults to the calling Codex session).
    #[arg(long, global = true, value_name = "SOURCE_ID")]
    source_thread: Option<String>,

    /// Advisory priority for the recipient. Does not change send or steer delivery.
    #[arg(long, global = true, value_enum)]
    priority: Option<Priority>,

    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// List projects known to the bridge.
    Projects {
        #[arg(long)]
        include_archived: bool,
        #[arg(long)]
        json: bool,
    },
    /// Manage Codex projects.
    Project {
        #[command(subcommand)]
        command: ProjectCommand,
    },
    /// Create a session and optionally start its first turn.
    New {
        /// Existing project directory; defaults to the current directory.
        #[arg(long, value_name = "DIRECTORY", conflicts_with = "chat")]
        project: Option<PathBuf>,
        /// Create a Chats session without a project.
        #[arg(long, conflicts_with = "worktree")]
        chat: bool,
        /// Create the session in a new Git worktree.
        #[arg(long)]
        worktree: bool,
        #[arg(long)]
        model: Option<String>,
        /// Submit this first message immediately and return the started turn ID.
        #[arg(long, value_name = "TEXT")]
        prompt: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// List known Codex threads.
    Ls {
        /// Maximum number of threads to return.
        #[arg(long, default_value_t = 20, value_parser = clap::value_parser!(u32).range(1..=1000))]
        limit: u32,

        /// Include archived rollouts in addition to unarchived ones.
        #[arg(long)]
        include_archived: bool,

        /// Emit structured JSON.
        #[arg(long)]
        json: bool,
    },
    /// Select the default thread used by subsequent commands.
    Select {
        /// Thread UUID returned by `codexctl ls`.
        #[arg(value_name = "THREAD_ID")]
        thread_id: String,

        /// Emit structured JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show the selected thread or most recently modified unarchived rollout.
    Current {
        /// Emit structured JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show bridge and rollout-store status.
    Status {
        /// Emit structured JSON.
        #[arg(long)]
        json: bool,
    },
    /// Manage the opt-in unified agent preview.
    Unified {
        #[command(subcommand)]
        command: UnifiedCommand,
    },
    /// Show messages from --thread, the selected thread, or the latest rollout.
    Show {
        /// Legacy positional form of --thread.
        #[arg(value_name = "THREAD_ID")]
        thread_id: Option<String>,

        /// Return only the last N user/assistant messages.
        #[arg(long, value_name = "N", value_parser = clap::value_parser!(u32).range(1..=10000))]
        last: Option<u32>,

        /// Emit structured JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show current token totals and timestamped usage records for one session.
    Usage {
        /// Inclusive RFC 3339 start time.
        #[arg(long, value_name = "RFC3339")]
        from: Option<String>,
        /// Exclusive RFC 3339 end time.
        #[arg(long, value_name = "RFC3339")]
        to: Option<String>,
        /// Skip this many newest matching records.
        #[arg(long, default_value_t = 0)]
        offset: u32,
        /// Maximum records per page.
        #[arg(long, default_value_t = 100, value_parser = clap::value_parser!(u32).range(1..=1000))]
        limit: u32,
        #[arg(long)]
        json: bool,
    },
    /// Change a session's working directory after moving its project.
    Relocate {
        /// Existing absolute directory to use for subsequent turns.
        #[arg(value_name = "DIRECTORY")]
        directory: PathBuf,

        /// Emit structured JSON.
        #[arg(long)]
        json: bool,
    },
    /// Manage an existing Codex thread.
    Thread {
        #[command(subcommand)]
        command: ThreadCommand,
    },
    /// Stream new items from the current thread.
    Tail,
    /// Submit a new turn and continue delivery when the current run ends.
    Send {
        #[arg(required = true, value_name = "TEXT")]
        text: Vec<String>,

        /// Emit structured JSON.
        #[arg(long)]
        json: bool,
    },
    /// Inject guidance into the active turn through the shared app-server.
    Steer {
        #[arg(required = true, value_name = "TEXT")]
        text: Vec<String>,

        /// Emit structured JSON.
        #[arg(long)]
        json: bool,
    },
    /// Scroll the Codex conversation UI.
    Scroll(ScrollArgs),
    /// List pending approval requests.
    Pending,
    /// Approve a pending request.
    Approve { id: u64 },
    /// Decline a pending request.
    Decline { id: u64 },
    /// Interrupt the active turn through the shared app-server.
    Interrupt {
        /// Emit structured JSON.
        #[arg(long)]
        json: bool,
    },
    /// Run an allowlisted command on the host in the target thread workspace.
    HostExec {
        /// Kill the command after this many seconds (daemon default: 300).
        #[arg(long, value_name = "SECONDS", value_parser = clap::value_parser!(u64).range(1..=3600))]
        timeout: Option<u64>,

        /// Emit structured JSON.
        #[arg(long)]
        json: bool,

        /// Command and arguments. Use `--` before values that start with `-`.
        #[arg(
            required = true,
            trailing_var_arg = true,
            allow_hyphen_values = true,
            value_name = "COMMAND"
        )]
        argv: Vec<String>,
    },
}

#[derive(Debug, Subcommand)]
enum ProjectCommand {
    /// Register an existing directory as a Codex project.
    Create {
        #[arg(value_name = "DIRECTORY")]
        path: PathBuf,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum ThreadCommand {
    /// Rename the thread selected by --thread.
    Rename {
        #[arg(value_name = "NAME")]
        name: String,
        #[arg(long)]
        json: bool,
    },
    /// Read or update the thread's persistent goal.
    Goal {
        #[arg(long)]
        objective: Option<String>,
        #[arg(long, value_parser = ["active", "paused"])]
        status: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Read or update the thread's model and reasoning effort.
    Model {
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        model: Option<String>,
        #[arg(long, value_parser = ["low", "medium", "high", "xhigh", "max", "ultra"])]
        effort: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum UnifiedCommand {
    Status {
        #[arg(long)]
        json: bool,
    },
    /// List the coordinator's organized task index.
    Tasks {
        #[arg(long)]
        json: bool,
    },
    Open {
        #[arg(long, value_name = "DIRECTORY")]
        workdir: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    Enable {
        #[arg(long)]
        json: bool,
    },
    Disable {
        #[arg(long)]
        json: bool,
    },
    Inbox {
        #[arg(long, default_value_t = 50, value_parser = clap::value_parser!(u32).range(1..=200))]
        limit: u32,
        #[arg(long)]
        json: bool,
    },
    /// Queue a concise Telegram update when a result, blocker, or decision needs attention.
    Notify {
        #[arg(long, value_parser = ["result", "blocked", "decision"])]
        reason: String,
        #[arg(long)]
        message: String,
        #[arg(long)]
        json: bool,
    },
    /// Send a direct Telegram reply from the unified session.
    Reply {
        #[arg(long)]
        message: String,
        /// Telegram update ID shown in the forwarded message; prevents duplicate final-answer relay.
        #[arg(long)]
        update_id: Option<i64>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Args)]
#[command(group(
    ArgGroup::new("mode")
        .required(true)
        .multiple(false)
        .args(["direction", "pixels", "target", "message_id"])
))]
struct ScrollArgs {
    #[arg(value_enum)]
    direction: Option<DirectionArg>,

    /// Dispatch a wheel event by a signed pixel distance.
    #[arg(long, allow_hyphen_values = true)]
    pixels: Option<i64>,

    /// Scroll to a semantic target, such as "bottom".
    #[arg(long = "to", value_name = "TARGET")]
    target: Option<String>,

    /// Scroll to a message by its structured identifier.
    #[arg(long = "to-message", value_name = "ID")]
    message_id: Option<String>,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum DirectionArg {
    Up,
    Down,
}

#[derive(Debug, Clone, Copy)]
enum OutputKind {
    Goal,
    Model,
    Generic,
    Threads,
    Projects,
    Project,
    NewThread,
    Selection,
    Current,
    Messages,
    Usage,
    Write,
    HostExec,
}

impl From<DirectionArg> for ScrollDirection {
    fn from(value: DirectionArg) -> Self {
        match value {
            DirectionArg::Up => Self::Up,
            DirectionArg::Down => Self::Down,
        }
    }
}

impl Command {
    fn into_request(self, target_thread: Option<String>) -> Result<(Request, bool, OutputKind)> {
        match self {
            Self::Projects {
                include_archived,
                json,
            } => {
                reject_target(&target_thread, "projects")?;
                Ok((
                    Request::Projects { include_archived },
                    json,
                    OutputKind::Projects,
                ))
            }
            Self::Project { command } => {
                reject_target(&target_thread, "project")?;
                match command {
                    ProjectCommand::Create { path, name, json } => Ok((
                        Request::ProjectCreate {
                            path: std::fs::canonicalize(&path).with_context(|| {
                                format!("cannot open project directory {}", path.display())
                            })?,
                            name,
                        },
                        json,
                        OutputKind::Project,
                    )),
                }
            }
            Self::New {
                prompt,
                project,
                chat,
                worktree,
                model,
                json,
            } => {
                reject_target(&target_thread, "new")?;
                if prompt.as_deref().is_some_and(|text| text.trim().is_empty()) {
                    bail!("--prompt requires a non-empty message");
                }
                let project_path = if chat {
                    None
                } else {
                    let path = project.unwrap_or(std::env::current_dir()?);
                    Some(std::fs::canonicalize(&path).with_context(|| {
                        format!("cannot open project directory {}", path.display())
                    })?)
                };
                Ok((
                    Request::ThreadCreate {
                        project_path,
                        worktree,
                        model,
                        prompt,
                    },
                    json,
                    OutputKind::NewThread,
                ))
            }
            Self::Ls {
                limit,
                include_archived,
                json,
            } => {
                reject_target(&target_thread, "ls")?;
                Ok((
                    Request::Ls {
                        limit,
                        include_archived,
                    },
                    json,
                    OutputKind::Threads,
                ))
            }
            Self::Select { thread_id, json } => {
                reject_target(&target_thread, "select")?;
                Ok((Request::Select { thread_id }, json, OutputKind::Selection))
            }
            Self::Current { json } => {
                reject_target(&target_thread, "current")?;
                Ok((Request::Current, json, OutputKind::Current))
            }
            Self::Status { json } => {
                reject_target(&target_thread, "status")?;
                Ok((Request::Status, json, OutputKind::Generic))
            }
            Self::Unified { command } => match command {
                UnifiedCommand::Status { json } => {
                    reject_target(&target_thread, "unified status")?;
                    Ok((Request::UnifiedStatus, json, OutputKind::Generic))
                }
                UnifiedCommand::Tasks { json } => {
                    reject_target(&target_thread, "unified tasks")?;
                    Ok((Request::UnifiedTasks, json, OutputKind::Generic))
                }
                UnifiedCommand::Open { workdir, json } => {
                    reject_target(&target_thread, "unified open")?;
                    Ok((Request::UnifiedOpen { workdir }, json, OutputKind::Generic))
                }
                UnifiedCommand::Enable { json } => {
                    reject_target(&target_thread, "unified enable")?;
                    Ok((
                        Request::UnifiedEnable { enabled: true },
                        json,
                        OutputKind::Generic,
                    ))
                }
                UnifiedCommand::Disable { json } => {
                    reject_target(&target_thread, "unified disable")?;
                    Ok((
                        Request::UnifiedEnable { enabled: false },
                        json,
                        OutputKind::Generic,
                    ))
                }
                UnifiedCommand::Inbox { limit, json } => Ok((
                    Request::UnifiedInbox {
                        thread_id: target_thread
                            .context("unified inbox requires --thread THREAD_ID")?,
                        limit,
                    },
                    json,
                    OutputKind::Generic,
                )),
                UnifiedCommand::Notify {
                    reason,
                    message,
                    json,
                } => Ok((
                    Request::UnifiedNotify {
                        thread_id: target_thread
                            .context("unified notify requires --thread THREAD_ID")?,
                        reason,
                        message,
                    },
                    json,
                    OutputKind::Generic,
                )),
                UnifiedCommand::Reply {
                    message,
                    update_id,
                    json,
                } => Ok((
                    Request::UnifiedReply {
                        thread_id: target_thread
                            .context("unified reply requires --thread THREAD_ID")?,
                        message,
                        update_id,
                    },
                    json,
                    OutputKind::Generic,
                )),
            },
            Self::Show {
                thread_id,
                last,
                json,
            } => Ok((
                Request::Show {
                    thread_id: merge_target(target_thread, thread_id)?,
                    last,
                },
                json,
                OutputKind::Messages,
            )),
            Self::Usage {
                from,
                to,
                offset,
                limit,
                json,
            } => Ok((
                Request::ThreadUsage {
                    thread_id: target_thread.context("usage requires --thread THREAD_ID")?,
                    from,
                    to,
                    offset,
                    limit,
                },
                json,
                OutputKind::Usage,
            )),
            Self::Relocate { directory, json } => Ok((
                Request::ThreadCwdUpdate {
                    thread_id: target_thread.context("relocate requires --thread THREAD_ID")?,
                    cwd: directory,
                },
                json,
                OutputKind::Generic,
            )),
            Self::Thread { command } => match command {
                ThreadCommand::Goal {
                    objective,
                    status,
                    json,
                } => {
                    let thread_id =
                        target_thread.context("thread goal requires --thread THREAD_ID")?;
                    let request = if objective.is_some() || status.is_some() {
                        Request::ThreadGoalSet {
                            thread_id,
                            objective,
                            status,
                        }
                    } else {
                        Request::ThreadGoalGet { thread_id }
                    };
                    Ok((request, json, OutputKind::Goal))
                }
                ThreadCommand::Model {
                    model,
                    effort,
                    json,
                } => {
                    let thread_id =
                        target_thread.context("thread model requires --thread THREAD_ID")?;
                    let request = if model.is_some() || effort.is_some() {
                        // Resolve any omitted field from thread activity before sending the update.
                        Request::ThreadSettingsUpdate {
                            thread_id,
                            model: model.unwrap_or_default(),
                            effort: effort.unwrap_or_default(),
                        }
                    } else {
                        Request::ThreadActivity { thread_id }
                    };
                    Ok((request, json, OutputKind::Model))
                }
                ThreadCommand::Rename { name, json } => Ok((
                    Request::ThreadRename {
                        thread_id: target_thread
                            .context("thread rename requires --thread THREAD_ID")?,
                        name,
                    },
                    json,
                    OutputKind::Generic,
                )),
            },
            Self::Tail => {
                reject_target(&target_thread, "tail")?;
                Ok((Request::Tail, false, OutputKind::Generic))
            }
            Self::Send { text, json } => Ok((
                Request::Send {
                    origin: Default::default(),
                    thread_id: target_thread,
                    text: text.join(" "),
                    submission_id: None,
                    ensure_delivery: true,
                    attachments: Vec::new(),
                },
                json,
                OutputKind::Write,
            )),
            Self::Steer { text, json } => Ok((
                Request::Steer {
                    keep_task: false,
                    origin: Default::default(),
                    thread_id: target_thread,
                    text: text.join(" "),
                    submission_id: None,
                    attachments: Vec::new(),
                },
                json,
                OutputKind::Write,
            )),
            Self::Scroll(args) => {
                reject_target(&target_thread, "scroll")?;
                Ok((
                    Request::Scroll {
                        direction: args.direction.map(Into::into),
                        pixels: args.pixels,
                        target: args.target,
                        message_id: args.message_id,
                    },
                    false,
                    OutputKind::Generic,
                ))
            }
            Self::Pending => {
                reject_target(&target_thread, "pending")?;
                Ok((Request::Pending, false, OutputKind::Generic))
            }
            Self::Approve { id } => {
                reject_target(&target_thread, "approve")?;
                Ok((Request::Approve { id }, false, OutputKind::Generic))
            }
            Self::Decline { id } => {
                reject_target(&target_thread, "decline")?;
                Ok((Request::Decline { id }, false, OutputKind::Generic))
            }
            Self::Interrupt { json } => Ok((
                Request::Interrupt {
                    thread_id: target_thread,
                    turn_id: None,
                },
                json,
                OutputKind::Write,
            )),
            Self::HostExec {
                timeout,
                json,
                argv,
            } => Ok((
                Request::HostExec {
                    thread_id: target_thread,
                    argv,
                    timeout_seconds: timeout,
                },
                json,
                OutputKind::HostExec,
            )),
        }
    }
}

fn merge_target(
    target_thread: Option<String>,
    positional_thread: Option<String>,
) -> Result<Option<String>> {
    match (target_thread, positional_thread) {
        (Some(_), Some(_)) => bail!("pass either --thread or positional THREAD_ID, not both"),
        (Some(thread), None) | (None, Some(thread)) => Ok(Some(thread)),
        (None, None) => Ok(None),
    }
}

fn reject_target(target_thread: &Option<String>, command: &str) -> Result<()> {
    if target_thread.is_some() {
        bail!("--thread is not supported by {command}");
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let socket_path = match cli.socket {
        Some(path) => path,
        None => default_socket_path()?,
    };
    let (request, json_output, output_kind) = cli.command.into_request(cli.thread)?;
    let mut origin = match &request {
        Request::Send { .. } | Request::Steer { .. } | Request::ThreadCreate { prompt: Some(_), .. } =>
            caller_origin(cli.source_thread.as_deref(), |key| std::env::var(key).ok())?,
        _ if cli.source_thread.is_some() => bail!("--source-thread applies to send, steer and new --prompt"),
        _ => MessageOrigin::default(),
    };
    if origin.source_thread_id.is_some() {
        origin.priority = Some(cli.priority.unwrap_or_default());
    } else if cli.priority.is_some() {
        bail!("--priority applies to send, steer and new --prompt");
    }
    let mut request = match request {
        Request::ThreadSettingsUpdate {
            thread_id,
            model,
            effort,
        } if model.is_empty() || effort.is_empty() => {
            let activity = request_result(
                send_request_with_retry(
                    &socket_path,
                    &Request::ThreadActivity {
                        thread_id: thread_id.clone(),
                    },
                )
                .await?,
            )?;
            complete_model_update(thread_id, model, effort, &activity["activity"])?
        }
        request => request,
    };
    if let Request::Send { submission_id: id, .. } = &mut request {
        *id = Some(submission_id()?);
    }
    if let Request::Send { origin: sender, .. } | Request::Steer { origin: sender, .. } = &mut request {
        *sender = origin.clone();
    }
    let response = send_request_with_retry(&socket_path, &request).await?;

    let mut result = request_result(response)?;
    if let Request::ThreadCreate {
        prompt: Some(text), ..
    } = &request
    {
        let thread_id = result
            .pointer("/thread/id")
            .and_then(serde_json::Value::as_str)
            .context("bridge returned no ID for the new thread")?;
        result["first_turn_id"] = submit_first_prompt(&socket_path, thread_id, text, origin)
            .await
            .with_context(|| format!("created thread {thread_id}; first turn unconfirmed"))?
            .into();
    }
    if matches!(output_kind, OutputKind::Model) && matches!(request, Request::ThreadActivity { .. })
    {
        result = serde_json::json!({
            "thread_id": result["thread_id"],
            "model": result["activity"]["model"],
            "reasoning_effort": result["activity"]["reasoning_effort"],
        });
    }
    if json_output {
        println!("{}", serde_json::to_string_pretty(&result)?);
    } else {
        print_human(&result, output_kind)?;
    }
    if let Some(message) = host_exec_failure(&result, output_kind) {
        bail!(message);
    }
    Ok(())
}

fn caller_origin(explicit: Option<&str>, env: impl Fn(&str) -> Option<String>) -> Result<MessageOrigin> {
    let id = |key| env(key).filter(|value| valid_id(value));
    let caller = id("CODEX_THREAD_ID").or_else(|| id("CODEX_SESSION_ID"));
    if let Some(source) = explicit {
        if !valid_id(source) {
            bail!("--source-thread requires a session UUID");
        }
        if caller.as_ref().is_some_and(|id| !id.eq_ignore_ascii_case(source)) {
            bail!("--source-thread differs from the calling Codex session");
        }
    }
    let source = caller.or_else(|| explicit.map(str::to_owned)).context(
        "sending requires a source session: pass --source-thread SOURCE_ID when running outside Codex",
    )?;
    Ok(MessageOrigin {
        priority: None,
        source_thread_id: Some(source),
        parent_turn_id: id("CODEX_TURN_ID"),
        root_turn_id: id("CODEX_ROOT_TURN_ID"),
    })
}

fn submission_id() -> Result<String> {
    Ok(format!(
        "ctl-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos()
    ))
}

async fn submit_first_prompt(socket: &Path, thread_id: &str, text: &str, origin: MessageOrigin) -> Result<String> {
    let send = Request::Send {
        origin,
        thread_id: Some(thread_id.to_owned()),
        text: text.to_owned(),
        submission_id: Some(submission_id()?),
        ensure_delivery: true,
        attachments: Vec::new(),
    };
    let receipt = request_result(send_request_with_retry(socket, &send).await?)?;
    receipt["turn_id"]
        .as_str()
        .or_else(|| receipt.pointer("/backend/turn_id")?.as_str())
        .or_else(|| receipt.pointer("/backend/started_turn_id")?.as_str())
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .with_context(|| {
            format!(
                "no started turn ID in submission receipt (status {})",
                receipt["status"]
            )
        })
}

fn request_result(response: Response) -> Result<serde_json::Value> {
    if !response.ok {
        let error = response
            .error
            .context("bridge returned an unsuccessful response without an error")?;
        bail!("{}: {}", error.code, error.message);
    }

    Ok(response.result.unwrap_or(serde_json::Value::Null))
}

fn complete_model_update(
    thread_id: String,
    model: String,
    effort: String,
    activity: &serde_json::Value,
) -> Result<Request> {
    fn resolve(value: String, current: &serde_json::Value, flag: &str) -> Result<String> {
        if !value.is_empty() {
            return Ok(value);
        }
        current
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .with_context(|| format!("current value unavailable; supply {flag} explicitly"))
    }
    Ok(Request::ThreadSettingsUpdate {
        thread_id,
        model: resolve(model, &activity["model"], "--model")?,
        effort: resolve(effort, &activity["reasoning_effort"], "--effort")?,
    })
}

async fn send_request(socket_path: &Path, request: &Request) -> Result<Response> {
    let mut stream = UnixStream::connect(socket_path).await.with_context(|| {
        format!(
            "cannot connect to codex-bridge at {}",
            socket_path.display()
        )
    })?;
    let mut encoded = serde_json::to_vec(request).context("failed to encode request")?;
    encoded.push(b'\n');
    stream
        .write_all(&encoded)
        .await
        .context("failed to send request")?;

    let mut reader = BufReader::new(stream).take(MAX_RESPONSE_BYTES + 1);
    let mut line = String::new();
    let bytes_read = reader
        .read_line(&mut line)
        .await
        .context("failed to read bridge response")?;
    if bytes_read == 0 {
        bail!("codex-bridge closed the connection without a response");
    }
    if bytes_read as u64 > MAX_RESPONSE_BYTES {
        bail!("codex-bridge response exceeds 16 MiB");
    }

    serde_json::from_str(&line).context("codex-bridge returned invalid JSON")
}

async fn send_request_with_retry(socket_path: &Path, request: &Request) -> Result<Response> {
    let attempts = if matches!(
        request,
        Request::Send {
            ensure_delivery: true,
            ..
        }
    ) {
        3
    } else {
        1
    };
    for attempt in 0..attempts {
        match tokio::time::timeout(Duration::from_secs(45), send_request(socket_path, request))
            .await
        {
            Ok(Ok(response))
                if attempt + 1 < attempts
                    && response
                        .error
                        .as_ref()
                        .is_some_and(|error| error.code == "submission_in_progress") =>
            {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Ok(Ok(response)) => return Ok(response),
            Ok(Err(error)) if attempt + 1 == attempts => return Err(error),
            Err(_) if attempt + 1 == attempts => {
                bail!("bridge response timed out after {attempts} attempts")
            }
            _ => tokio::time::sleep(Duration::from_millis(500)).await,
        }
    }
    unreachable!()
}

fn print_human(value: &serde_json::Value, output_kind: OutputKind) -> Result<()> {
    match output_kind {
        OutputKind::Threads => return print_threads(value),
        OutputKind::Projects => return print_projects(value),
        OutputKind::Project => return print_project(value),
        OutputKind::NewThread => return print_new_thread(value),
        OutputKind::Selection => return print_selection(value),
        OutputKind::Current => return print_current(value),
        OutputKind::Messages => return print_messages(value),
        OutputKind::Usage => return print_usage(value),
        OutputKind::Write => return print_write_result(value),
        OutputKind::HostExec => return print_host_exec_result(value),
        OutputKind::Goal => {
            let goal = &value["goal"];
            if goal.is_null() {
                println!("No goal set.");
            } else {
                for field in [
                    "objective",
                    "status",
                    "createdAt",
                    "tokensUsed",
                    "timeUsedSeconds",
                ] {
                    let field_value = &goal[field];
                    println!(
                        "{field}: {}",
                        field_value
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| field_value.to_string())
                    );
                }
            }
            return Ok(());
        }
        OutputKind::Model | OutputKind::Generic => {}
    }

    match value {
        serde_json::Value::Null => {}
        serde_json::Value::String(text) => println!("{text}"),
        serde_json::Value::Object(fields) => {
            for (name, value) in fields {
                match value {
                    serde_json::Value::String(text) => println!("{name}: {text}"),
                    value => println!("{name}: {value}"),
                }
            }
        }
        value => println!("{}", serde_json::to_string_pretty(value)?),
    }
    Ok(())
}

fn print_threads(value: &serde_json::Value) -> Result<()> {
    let threads = value
        .get("threads")
        .and_then(serde_json::Value::as_array)
        .context("bridge response has no threads array")?;
    for thread in threads {
        let id = string_value(thread, "id").unwrap_or("<unknown>");
        let title = string_value(thread, "title").unwrap_or("<untitled>");
        let (cwd, git_branch) = thread_location(thread);
        let archived = thread
            .get("archived")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let marker = if archived { "archived" } else { "unarchived" };
        println!("{id}\t{marker}\t{title}\t{cwd}\t{git_branch}");
    }

    let returned = value.get("returned").and_then(serde_json::Value::as_u64);
    let available = value.get("available").and_then(serde_json::Value::as_u64);
    if let (Some(returned), Some(available)) = (returned, available) {
        if returned < available {
            eprintln!("showing {returned} of {available} threads; increase --limit to see more");
        }
    }
    Ok(())
}

fn print_projects(value: &serde_json::Value) -> Result<()> {
    let projects = value
        .get("projects")
        .and_then(serde_json::Value::as_array)
        .context("bridge response has no projects array")?;
    for project in projects {
        println!(
            "{}\t{}",
            string_value(project, "name").unwrap_or("<unnamed>"),
            string_value(project, "path").unwrap_or("<unknown>")
        );
    }
    Ok(())
}

fn print_project(value: &serde_json::Value) -> Result<()> {
    let project = value
        .get("project")
        .context("bridge response has no project")?;
    println!(
        "project: {}",
        string_value(project, "name").unwrap_or("<unnamed>")
    );
    println!("id: {}", string_value(project, "id").unwrap_or("<unknown>"));
    if let Some(path) = project
        .get("roots")
        .and_then(serde_json::Value::as_array)
        .and_then(|roots| roots.first())
        .and_then(|root| string_value(root, "path"))
    {
        println!("path: {path}");
    }
    println!(
        "status: {}",
        string_value(value, "status").unwrap_or("unknown")
    );
    Ok(())
}

fn print_new_thread(value: &serde_json::Value) -> Result<()> {
    let thread = value
        .get("thread")
        .context("bridge response has no thread")?;
    println!(
        "thread: {}",
        string_value(thread, "id").unwrap_or("<unknown>")
    );
    print_thread_location(thread);
    if let Some(id) = string_value(value, "first_turn_id") {
        println!("first turn: {id}");
    }
    if let Some(location) = string_value(value, "location") {
        println!("location: {location}");
    }
    Ok(())
}

fn print_current(value: &serde_json::Value) -> Result<()> {
    let thread = value
        .get("thread")
        .context("bridge response has no thread")?;
    println!("id: {}", string_value(thread, "id").unwrap_or("<unknown>"));
    println!(
        "title: {}",
        string_value(thread, "title").unwrap_or("<untitled>")
    );
    print_thread_location(thread);
    let selection = value
        .get("selection")
        .and_then(|selection| selection.get("method"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown");
    println!("selection: {selection}");
    Ok(())
}

fn print_selection(value: &serde_json::Value) -> Result<()> {
    let thread = value
        .get("thread")
        .context("bridge response has no selected thread")?;
    println!(
        "selected: {} ({})",
        string_value(thread, "title").unwrap_or("<untitled>"),
        string_value(thread, "id").unwrap_or("<unknown>")
    );
    print_thread_location(thread);
    Ok(())
}

fn print_write_result(value: &serde_json::Value) -> Result<()> {
    let action = string_value(value, "action").unwrap_or("write");
    let status = string_value(value, "status").unwrap_or("completed");
    let thread_id = string_value(value, "thread_id").unwrap_or("<unknown>");
    let backend = value
        .get("backend")
        .and_then(|backend| backend.get("backend"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("<unknown>");
    if action == "send" {
        for line in send_summary_lines(value) {
            println!("{line}");
        }
    } else {
        println!("{action}: {status}");
    }
    if let Some(priority) = string_value(value, "priority") {
        println!("priority: {priority}");
    }
    println!("thread: {thread_id}");
    println!("backend: {backend}");
    if action != "send" {
        if let Some(note) = write_status_note(action, status) {
            println!("state: {note}");
        }
    }
    if let Some(id) = string_value(value, "pending_id") {
        println!("submission: {id}");
    }
    if let Some(stdout) = value
        .get("backend")
        .and_then(|backend| backend.get("stdout"))
        .and_then(serde_json::Value::as_str)
    {
        println!("{stdout}");
    }
    Ok(())
}

fn send_summary_lines(value: &serde_json::Value) -> Vec<String> {
    let status = string_value(value, "status").unwrap_or("unknown");
    let turn = value.get("current_turn");
    let turn_state = turn
        .and_then(|turn| string_value(turn, "state"))
        .unwrap_or("unknown");
    let current_turn = match turn_state {
        "running" => match turn
            .and_then(|turn| turn.get("elapsed_seconds"))
            .and_then(serde_json::Value::as_u64)
        {
            Some(seconds) => format!(
                "current turn: running ({} elapsed)",
                format_elapsed(seconds)
            ),
            None => "current turn: running (elapsed time unavailable)".to_owned(),
        },
        "idle" => "current turn: idle".to_owned(),
        _ => "current turn: unknown".to_owned(),
    };
    let mut lines = vec![
        match status {
            "queued" => "send: queued for a new turn".to_owned(),
            "accepted" => "send: submitted as a new turn".to_owned(),
            "applied" => "send: observed in session history".to_owned(),
            _ => format!("send: {status}"),
        },
        current_turn,
    ];
    if status == "queued" {
        lines.push(match value["queue_ahead"].as_u64() {
            Some(n) => format!("message: waiting in queue ({n} ahead)"),
            None => "message: waiting in queue (position unavailable)".to_owned(),
        });
        if turn_state == "running" {
            lines.push("next: starts as a new turn after this turn ends; use steer for immediate guidance instead".to_owned());
        } else {
            lines.push("next: bridge will try to start the queued turn".to_owned());
        }
    }
    lines
}

fn format_elapsed(seconds: u64) -> String {
    if seconds >= 3600 {
        format!(
            "{}h {}m {}s",
            seconds / 3600,
            (seconds / 60) % 60,
            seconds % 60
        )
    } else if seconds >= 60 {
        format!("{}m {}s", seconds / 60, seconds % 60)
    } else {
        format!("{seconds}s")
    }
}

fn write_status_note(action: &str, status: &str) -> Option<&'static str> {
    match (action, status) {
        ("steer", "steered" | "accepted") => Some("app-server accepted guidance for the active turn; consumption is not yet confirmed in history"),
        ("steer", "applied") => Some("guidance was observed in session history"),
        _ => None,
    }
}

fn print_host_exec_result(value: &serde_json::Value) -> Result<()> {
    let execution = value
        .get("execution")
        .context("bridge response has no host execution result")?;
    let status = string_value(value, "status").unwrap_or("unknown");
    let exit_code = execution
        .get("exit_code")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(-1);
    let duration_ms = execution
        .get("duration_ms")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    println!("host-exec: {status} (exit {exit_code}, {duration_ms} ms)");
    println!(
        "cwd: {}",
        string_value(execution, "cwd").unwrap_or("<unknown>")
    );
    println!(
        "policy: {}",
        string_value(execution, "policy_rule").unwrap_or("<unknown>")
    );
    if let Some(stdout) = string_value(execution, "stdout") {
        print!("{stdout}");
        if !stdout.ends_with('\n') {
            println!();
        }
    }
    if execution
        .get("stdout_truncated")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
    {
        println!("[stdout truncated]");
    }
    if let Some(stderr) = string_value(execution, "stderr") {
        eprint!("{stderr}");
        if !stderr.ends_with('\n') {
            eprintln!();
        }
    }
    if execution
        .get("stderr_truncated")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
    {
        eprintln!("[stderr truncated]");
    }
    Ok(())
}

fn host_exec_failure(value: &serde_json::Value, output_kind: OutputKind) -> Option<String> {
    if !matches!(output_kind, OutputKind::HostExec) {
        return None;
    }
    let execution = value.get("execution")?;
    if execution
        .get("timed_out")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
    {
        return Some("host command timed out".to_owned());
    }
    let exit_code = execution.get("exit_code")?.as_i64()?;
    (exit_code != 0).then(|| format!("host command exited with status {exit_code}"))
}

fn print_usage(value: &serde_json::Value) -> Result<()> {
    fn show(label: &str, usage: &serde_json::Value) {
        let number = |key: &str| {
            usage
                .get(key)
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0)
        };
        println!(
            "{label}: total={} input={} cached={} cache_write={} output={} reasoning={}",
            number("total_tokens"),
            number("input_tokens"),
            number("cached_input_tokens"),
            number("cache_write_input_tokens"),
            number("output_tokens"),
            number("reasoning_output_tokens"),
        );
    }
    println!(
        "thread: {}",
        string_value(value, "thread_id").unwrap_or("<unknown>")
    );
    show("current", &value["current"]);
    if let (Some(scope), Some(epoch), Some(source)) = (
        value["current_counter_scope"].as_str(),
        value["current_counter_epoch"].as_str(),
        value["current_source"].as_str(),
    ) {
        println!("counter: scope={scope} epoch={epoch} source={source}");
    }
    if value.get("from").is_some_and(|item| !item.is_null())
        || value.get("to").is_some_and(|item| !item.is_null())
    {
        println!(
            "range: [{} , {})",
            value["from"].as_str().unwrap_or("start"),
            value["to"].as_str().unwrap_or("now")
        );
        show("selected", &value["selected"]);
    }
    if let Some(models) = value["model_effort_usage"].as_object() {
        for (model, efforts) in models {
            if let Some(efforts) = efforts.as_object() {
                for (effort, usage) in efforts {
                    show(&format!("{model}/{effort}"), usage);
                }
            }
        }
    }
    println!(
        "records: {} total (offset {}, showing {})",
        value["records_total"],
        value["offset"],
        value["records"].as_array().map_or(0, Vec::len)
    );
    if let Some(records) = value["records"].as_array() {
        for record in records {
            let usage = &record["usage"];
            println!(
                "{}\t{}/{}\ttotal={} input={} cached={} output={} reasoning={}\tturn={}",
                record["timestamp"].as_str().unwrap_or("?"),
                record["model"].as_str().unwrap_or("unknown"),
                record["effort"].as_str().unwrap_or("unknown"),
                usage["total_tokens"],
                usage["input_tokens"],
                usage["cached_input_tokens"],
                usage["output_tokens"],
                usage["reasoning_output_tokens"],
                record["turn_id"].as_str().unwrap_or("?"),
            );
        }
    }
    if value["has_more"].as_bool() == Some(true) {
        eprintln!("more records available; increase --offset to fetch the next page");
    }
    Ok(())
}

fn print_messages(value: &serde_json::Value) -> Result<()> {
    let thread = value
        .get("thread")
        .context("bridge response has no thread")?;
    println!(
        "thread: {} ({})",
        string_value(thread, "title").unwrap_or("<untitled>"),
        string_value(thread, "id").unwrap_or("<unknown>")
    );
    print_thread_location(thread);

    let messages = value
        .get("messages")
        .and_then(serde_json::Value::as_array)
        .context("bridge response has no messages array")?;
    for message in messages {
        let role = string_value(message, "role").unwrap_or("unknown");
        let phase = string_value(message, "phase")
            .map(|phase| format!("/{phase}"))
            .unwrap_or_default();
        if let Some(source) = string_value(message, "source_thread_id") {
            println!("\n[{role}{phase} · from {source}]");
        } else {
            println!("\n[{role}{phase}]");
        }
        let content = message
            .get("content")
            .and_then(serde_json::Value::as_array)
            .context("message has no content array")?;
        for item in content {
            if let Some(text) = item.get("text").and_then(serde_json::Value::as_str) {
                println!("{text}");
            } else {
                println!("{}", serde_json::to_string(item)?);
            }
        }
    }
    Ok(())
}

fn string_value<'a>(value: &'a serde_json::Value, name: &str) -> Option<&'a str> {
    value.get(name).and_then(serde_json::Value::as_str)
}

fn thread_location(thread: &serde_json::Value) -> (&str, &str) {
    (
        string_value(thread, "cwd").unwrap_or("<unknown>"),
        string_value(thread, "git_branch").unwrap_or("<unknown>"),
    )
}

fn print_thread_location(thread: &serde_json::Value) {
    let (cwd, git_branch) = thread_location(thread);
    println!("cwd: {cwd}");
    println!("git branch: {git_branch}");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_priority_is_explicit_and_bounded() {
        for command in ["send", "steer"] {
            let parse = |args: &[&str]| Cli::try_parse_from(
                ["codexctl", command, "note"].into_iter().chain(args.iter().copied())
            );
            assert_eq!(parse(&[]).unwrap().priority.unwrap_or_default(), Priority::Normal);
            assert_eq!(parse(&["--priority", "urgent"]).unwrap().priority, Some(Priority::Urgent));
            assert_eq!(parse(&["--priority", "low"]).unwrap().priority, Some(Priority::Low));
            assert!(parse(&["--priority", "high"]).is_err());
        }
    }

    #[test]
    fn session_origin_is_required_and_distinct_from_destination() {
        let source = "00000000-0000-4000-8000-000000000001";
        let target = "00000000-0000-4000-8000-000000000002";
        for key in ["CODEX_THREAD_ID", "CODEX_SESSION_ID"] {
            let env = |k: &str| (k == key).then(|| source.to_owned());
            assert_eq!(caller_origin(None, env).unwrap().source_thread_id.as_deref(), Some(source));
            assert!(caller_origin(Some(target), env).is_err());
        }
        assert!(caller_origin(None, |_| None).is_err());
        assert!(caller_origin(Some("invalid"), |_| None).is_err());
        assert_eq!(caller_origin(Some(source), |_| None).unwrap().source_thread_id.as_deref(), Some(source));
        for command in ["send", "steer"] {
            let cli = Cli::try_parse_from(["codexctl", "--thread", target, command, "--source-thread", source, "test"]).unwrap();
            assert_eq!(cli.source_thread.as_deref(), Some(source));
            assert_eq!(cli.thread.as_deref(), Some(target));
        }
    }

    #[test]
    fn usage_command_targets_one_thread_and_accepts_a_time_window() {
        let cli = Cli::try_parse_from([
            "codexctl",
            "--thread",
            "thread-1",
            "usage",
            "--from",
            "2026-08-30T00:00:00Z",
            "--to",
            "2026-08-31T00:00:00Z",
            "--limit",
            "50",
            "--json",
        ])
        .unwrap();
        let (request, json, _) = cli.command.into_request(cli.thread).unwrap();
        assert!(json);
        assert_eq!(
            request,
            Request::ThreadUsage {
                thread_id: "thread-1".into(),
                from: Some("2026-08-30T00:00:00Z".into()),
                to: Some("2026-08-31T00:00:00Z".into()),
                offset: 0,
                limit: 50,
            }
        );
    }

    #[test]
    fn project_and_session_commands_map_to_bridge_requests() {
        let cli = Cli::try_parse_from(["codexctl", "projects", "--json"]).unwrap();
        let (request, json, _) = cli.command.into_request(cli.thread).unwrap();
        assert!(json);
        assert_eq!(
            request,
            Request::Projects {
                include_archived: false
            }
        );

        let cli =
            Cli::try_parse_from(["codexctl", "project", "create", ".", "--name", "Demo"]).unwrap();
        let (request, _, _) = cli.command.into_request(cli.thread).unwrap();
        assert_eq!(
            request,
            Request::ProjectCreate {
                path: std::fs::canonicalize(".").unwrap(),
                name: Some("Demo".into()),
            }
        );

        let cli = Cli::try_parse_from(["codexctl", "new", "--chat", "--json"]).unwrap();
        let (request, json, _) = cli.command.into_request(cli.thread).unwrap();
        assert!(json);
        assert_eq!(
            request,
            Request::ThreadCreate {
                project_path: None,
                worktree: false,
                model: None,
                prompt: None,
            }
        );
        let cli = Cli::try_parse_from(["codexctl", "new", "--chat", "--prompt", "hello"]).unwrap();
        assert!(
            matches!(cli.command.into_request(cli.thread).unwrap().0, Request::ThreadCreate { prompt: Some(text), .. } if text == "hello")
        );
        let cli = Cli::try_parse_from(["codexctl", "new", "--prompt", "  "]).unwrap();
        assert!(cli.command.into_request(cli.thread).is_err());
        assert!(Cli::try_parse_from(["codexctl", "new", "--chat", "--worktree"]).is_err());
    }

    #[test]
    fn send_joins_unquoted_message_words() {
        let cli = Cli::try_parse_from([
            "codexctl", "--thread", "thread-1", "send", "keep", "going", "--json",
        ])
        .unwrap();
        let (request, json, _) = cli.command.into_request(cli.thread).unwrap();

        assert!(json);
        assert_eq!(
            request,
            Request::Send {
                origin: Default::default(),
                thread_id: Some("thread-1".into()),
                text: "keep going".into(),
                submission_id: None,
                ensure_delivery: true,
                attachments: Vec::new(),
            }
        );
    }

    #[test]
    fn send_reports_queue_or_new_turn_with_current_turn_runtime() {
        let queued = super::send_summary_lines(&serde_json::json!({
            "status": "queued", "queue_ahead": 3,
            "current_turn": {"state": "running", "elapsed_seconds": 133}
        }));
        assert_eq!(queued[0], "send: queued for a new turn");
        assert_eq!(queued[1], "current turn: running (2m 13s elapsed)");
        assert!(queued[2].contains("3 ahead"));
        assert!(queued[3].contains("use steer"));

        let started = super::send_summary_lines(&serde_json::json!({
            "status": "accepted",
            "current_turn": {"state": "running", "elapsed_seconds": 0}
        }));
        assert_eq!(
            started,
            [
                "send: submitted as a new turn",
                "current turn: running (0s elapsed)"
            ]
        );
    }

    #[tokio::test]
    async fn reliable_send_retries_a_lost_bridge_reply_with_the_same_id() {
        let socket = std::path::Path::new("/tmp").join(format!(
            "ctl-{}-{:x}.sock",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for attempt in 0..2 {
                let (stream, _) = listener.accept().await.unwrap();
                let mut reader = tokio::io::BufReader::new(stream);
                let mut line = String::new();
                tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut line)
                    .await
                    .unwrap();
                requests.push(serde_json::from_str::<serde_json::Value>(&line).unwrap());
                if attempt == 1 {
                    tokio::io::AsyncWriteExt::write_all(
                        reader.get_mut(),
                        b"{\"ok\":true,\"result\":{\"status\":\"queued\"}}\n",
                    )
                    .await
                    .unwrap();
                }
            }
            requests
        });
        let request = codex_bridge::Request::Send {
            origin: Default::default(),
            thread_id: Some("thread-1".into()),
            text: "hello".into(),
            submission_id: Some("ctl-test-id".into()),
            ensure_delivery: true,
            attachments: Vec::new(),
        };
        let response = super::send_request_with_retry(&socket, &request)
            .await
            .unwrap();
        assert!(response.ok);
        let requests = server.await.unwrap();
        assert_eq!(requests[0]["submission_id"], "ctl-test-id");
        assert_eq!(requests[0], requests[1]);
        std::fs::remove_file(socket).unwrap();
    }

    #[test]
    fn scroll_requires_exactly_one_mode() {
        assert!(Cli::try_parse_from(["codexctl", "scroll"]).is_err());
        assert!(Cli::try_parse_from(["codexctl", "scroll", "down", "--to", "bottom"]).is_err());
        assert!(Cli::try_parse_from(["codexctl", "scroll", "--to", "bottom"]).is_ok());
    }

    #[test]
    fn show_accepts_an_explicit_thread_id() {
        let cli =
            Cli::try_parse_from(["codexctl", "show", "thread-1", "--last", "5", "--json"]).unwrap();
        let (request, json, _) = cli.command.into_request(cli.thread).unwrap();

        assert!(json);
        assert_eq!(
            request,
            Request::Show {
                thread_id: Some("thread-1".into()),
                last: Some(5),
            }
        );
    }

    #[test]
    fn relocate_requires_explicit_thread_and_keeps_directory_path() {
        let cli = Cli::try_parse_from([
            "codexctl",
            "--thread",
            "thread-1",
            "relocate",
            "/tmp/new-project",
            "--json",
        ])
        .unwrap();
        let (request, json, _) = cli.command.into_request(cli.thread).unwrap();
        assert!(json);
        assert_eq!(
            request,
            Request::ThreadCwdUpdate {
                thread_id: "thread-1".into(),
                cwd: PathBuf::from("/tmp/new-project"),
            }
        );
        let cli = Cli::try_parse_from(["codexctl", "relocate", "/tmp/new-project"]).unwrap();
        assert!(cli.command.into_request(cli.thread).is_err());
    }

    #[test]
    fn thread_goal_routes_read_and_partial_updates() {
        let parse = |args: &[&str]| {
            let cli = Cli::try_parse_from(args).unwrap();
            cli.command.into_request(cli.thread)
        };
        let (request, json, _) =
            parse(&["codexctl", "thread", "goal", "--thread", "t", "--json"]).unwrap();
        assert!(json);
        assert_eq!(
            request,
            Request::ThreadGoalGet {
                thread_id: "t".into()
            }
        );
        for (flag, value, objective, status) in [
            ("--objective", "Keep going", Some("Keep going".into()), None),
            ("--status", "paused", None, Some("paused".into())),
        ] {
            let (request, _, _) =
                parse(&["codexctl", "thread", "goal", "--thread", "t", flag, value]).unwrap();
            assert_eq!(
                request,
                Request::ThreadGoalSet {
                    thread_id: "t".into(),
                    objective,
                    status
                }
            );
        }
        assert!(parse(&["codexctl", "thread", "goal"]).is_err());
        assert!(Cli::try_parse_from(["codexctl", "thread", "goal", "--status", "done"]).is_err());
    }

    #[test]
    fn thread_model_routes_read_and_updates_without_resetting_omitted_fields() {
        let parse = |args: &[&str]| {
            let cli = Cli::try_parse_from(args).unwrap();
            cli.command.into_request(cli.thread)
        };
        let (request, json, _) =
            parse(&["codexctl", "thread", "model", "--thread", "t", "--json"]).unwrap();
        assert!(json);
        assert_eq!(
            request,
            Request::ThreadActivity {
                thread_id: "t".into()
            }
        );
        let (request, _, _) = parse(&[
            "codexctl", "thread", "model", "--thread", "t", "--model", "gpt-test", "--effort",
            "ultra",
        ])
        .unwrap();
        assert_eq!(
            request,
            Request::ThreadSettingsUpdate {
                thread_id: "t".into(),
                model: "gpt-test".into(),
                effort: "ultra".into()
            }
        );
        let activity = serde_json::json!({"model": "previous", "reasoning_effort": "medium"});
        for (model, effort, expected_model, expected_effort) in [
            ("next", "", "next", "medium"),
            ("", "high", "previous", "high"),
        ] {
            assert_eq!(
                complete_model_update("t".into(), model.into(), effort.into(), &activity).unwrap(),
                Request::ThreadSettingsUpdate {
                    thread_id: "t".into(),
                    model: expected_model.into(),
                    effort: expected_effort.into()
                },
            );
        }
        assert!(complete_model_update(
            "t".into(),
            "next".into(),
            "".into(),
            &serde_json::Value::Null
        )
        .is_err());
        assert!(parse(&["codexctl", "thread", "model"]).is_err());
        assert!(
            Cli::try_parse_from(["codexctl", "thread", "model", "--effort", "invalid"]).is_err()
        );
    }

    #[test]
    fn thread_rename_requires_explicit_thread() {
        let cli = Cli::try_parse_from([
            "codexctl",
            "--thread",
            "thread-1",
            "thread",
            "rename",
            "Keyboard design",
            "--json",
        ])
        .unwrap();
        let (request, json, _) = cli.command.into_request(cli.thread).unwrap();
        assert!(json);
        assert_eq!(
            request,
            Request::ThreadRename {
                thread_id: "thread-1".into(),
                name: "Keyboard design".into(),
            }
        );
        let cli = Cli::try_parse_from(["codexctl", "thread", "rename", "Keyboard design"]).unwrap();
        assert!(cli.command.into_request(cli.thread).is_err());
    }

    #[test]
    fn select_and_interrupt_use_explicit_targeting() {
        let cli = Cli::try_parse_from(["codexctl", "select", "thread-1", "--json"]).unwrap();
        let (request, json, _) = cli.command.into_request(cli.thread).unwrap();
        assert!(json);
        assert_eq!(
            request,
            Request::Select {
                thread_id: "thread-1".into()
            }
        );

        let cli = Cli::try_parse_from(["codexctl", "interrupt", "--thread", "thread-2", "--json"])
            .unwrap();
        let (request, json, _) = cli.command.into_request(cli.thread).unwrap();
        assert!(json);
        assert_eq!(
            request,
            Request::Interrupt {
                thread_id: Some("thread-2".into()),
                turn_id: None,
            }
        );
    }

    #[test]
    fn show_rejects_two_thread_targets() {
        let cli =
            Cli::try_parse_from(["codexctl", "--thread", "thread-1", "show", "thread-2"]).unwrap();
        assert!(cli.command.into_request(cli.thread).is_err());
    }

    #[test]
    fn session_location_formats_branch_and_null_as_unknown() {
        let thread = serde_json::json!({"cwd": "/tmp/project", "git_branch": "main"});
        assert_eq!(thread_location(&thread), ("/tmp/project", "main"));

        let thread = serde_json::json!({"cwd": "/tmp/deleted", "git_branch": null});
        assert_eq!(thread_location(&thread), ("/tmp/deleted", "<unknown>"));
    }

    #[test]
    fn host_exec_preserves_argv_and_accepts_hyphenated_arguments() {
        let cli = Cli::try_parse_from([
            "codexctl",
            "--thread",
            "thread-1",
            "host-exec",
            "--timeout",
            "45",
            "--json",
            "--",
            "wlink",
            "--probe",
            "1",
        ])
        .unwrap();
        let (request, json, output) = cli.command.into_request(cli.thread).unwrap();

        assert!(json);
        assert!(matches!(output, OutputKind::HostExec));
        assert_eq!(
            request,
            Request::HostExec {
                thread_id: Some("thread-1".into()),
                argv: vec!["wlink".into(), "--probe".into(), "1".into()],
                timeout_seconds: Some(45),
            }
        );
    }

    #[test]
    fn host_exec_failure_detects_timeout_and_nonzero_exit() {
        let timed_out = serde_json::json!({
            "execution": {"timed_out": true, "exit_code": -1}
        });
        assert_eq!(
            host_exec_failure(&timed_out, OutputKind::HostExec).as_deref(),
            Some("host command timed out")
        );

        let failed = serde_json::json!({
            "execution": {"timed_out": false, "exit_code": 7}
        });
        assert_eq!(
            host_exec_failure(&failed, OutputKind::HostExec).as_deref(),
            Some("host command exited with status 7")
        );
    }
}
