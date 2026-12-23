# `codexctl` command reference

`codexctl` is the terminal client for a running `codex-bridge` daemon. It sends one typed JSON
request over the bridge's Unix socket and prints either a concise human-readable response or JSON.
It does not connect to Electron or parse the Desktop interface.

For installation and service setup, start with [install.md](install.md).

## Connection and task targeting

The client and daemon use `~/.codex-bridge/control.sock` by default. Select another socket with a
global option or an environment variable:

```sh
codexctl --socket /path/to/control.sock status
CODEX_BRIDGE_SOCKET=/path/to/control.sock codexctl status
```

Read commands may use the selected task or the newest unarchived rollout. Write commands are more
strict: `send`, `steer`, `interrupt`, and `host-exec` require either a prior `select` or an explicit
global `--thread`. `relocate` requires an explicit `--thread`. They never infer a write target from
file modification time.

```sh
codexctl ls --limit 20
codexctl select <THREAD_ID>
codexctl current

# Override the daemon's in-memory selection for one command.
codexctl --thread <THREAD_ID> show --last 20
```

The selection made by `codexctl select` lives in daemon memory and is lost when the daemon
restarts. `current` and `show` may fall back to the newest rollout for convenient reading, but the
response marks that fallback as `authoritative=false`; it does not prove which Desktop window has
focus.

## Commands

| Command               | Purpose                                                | Backend status       |
| --------------------- | ------------------------------------------------------ | -------------------- |
| `ls`                  | List tasks from the rollout store                      | Implemented          |
| `projects`            | List Codex projects                                    | Implemented          |
| `project create`      | Register an existing project directory                 | Implemented          |
| `new`                 | Create a session in a project or Chats                 | Implemented          |
| `select`              | Set the daemon's default write target                  | Implemented          |
| `current`             | Show the selected task, or the newest readable rollout | Implemented          |
| `status`              | Show daemon, protocol, and rollout-store status        | Implemented          |
| `show`                | Read user and assistant messages                       | Implemented          |
| `usage`               | Read a session's token totals and time-window details  | Implemented          |
| `relocate`            | Change an existing session's working directory         | Implemented          |
| `thread goal` | Read or update a session goal | Implemented |
| `thread model` | Read or update a session model and reasoning effort | Implemented |
| `thread rename`       | Rename an existing session                              | Implemented          |
| `send`                | Submit a turn and automatically start it when the session is idle | Implemented |
| `steer`               | Add guidance to the active turn through app-server     | Implemented          |
| `interrupt`           | Interrupt the active turn through app-server           | Implemented          |
| `host-exec`           | Run an allowlisted host command in the task workspace  | Implemented          |
| `tail`                | Stream new task items                                  | Protocol placeholder |
| `scroll`              | Control the Desktop message view                       | Protocol placeholder |
| `pending`             | List approval requests                                 | Protocol placeholder |
| `approve` / `decline` | Resolve an approval                                    | Protocol placeholder |

Placeholders return `not_implemented`; they do not report a successful no-op.

View the exact options installed on the current machine:

```sh
codexctl --help
codexctl show --help
codexctl host-exec --help
```

## Read tasks and messages

```sh
codexctl status
codexctl status --json

codexctl ls --limit 50
codexctl ls --include-archived --json

codexctl projects
codexctl project create /path/to/project --name "My project"
codexctl new --project /path/to/project
codexctl new --project /path/to/project --prompt "Review the latest changes"
codexctl new --project /path/to/project --worktree
codexctl new --chat

codexctl show
codexctl show --last 20
codexctl show <THREAD_ID> --json
codexctl --thread <THREAD_ID> show --last 50
codexctl --thread <THREAD_ID> usage
codexctl --thread <THREAD_ID> usage --from 2026-11-15T00:00:00+08:00 --to 2026-11-16T00:00:00+08:00 --json
codexctl --thread <THREAD_ID> usage --offset 100 --limit 100 --json
codexctl unified open --json
codexctl unified status --json
codexctl unified inbox --thread <COORDINATOR_THREAD_ID> --json
codexctl unified notify --thread <COORDINATOR_THREAD_ID> --reason result --message "A useful update"
codexctl unified reply --thread <COORDINATOR_THREAD_ID> --update-id <TELEGRAM_UPDATE_ID> --message "Reply text"
codexctl --thread <THREAD_ID> thread rename "Keyboard design"
```

`ls` and `show` read `$CODEX_HOME/sessions` and `session_index.jsonl` without resuming a task or
taking writer ownership. Message reads keep only user and assistant messages, tolerate a rollout
that is still being appended, and return the session's current working directory. The task list also
tries `git branch --show-current` in that directory; JSON uses `null` if the directory is gone, is
not a Git repository, or is on a detached HEAD.

`usage` reads one session's current cumulative token totals and timestamped usage records. The
optional `--from` boundary is inclusive and `--to` is exclusive; both accept RFC 3339 timestamps.
Records appear newest first, with `--offset` and `--limit` for paging. JSON includes the selected
range's totals and model/effort breakdown. `current_counter_scope` and
`current_counter_epoch` identify the counter to use when comparing snapshots; compare only
snapshots with the same epoch. It requires an explicit `--thread` target.

The optional `unified` preview opens one coordinator chat, shows active sessions, and exposes its
notification inbox, queued messages, and a private task index for organizing related sessions.
`unified open --workdir DIRECTORY` selects an existing
absolute work directory before the chat is first created; otherwise it uses a private directory
under the user's config directory. `unified disable` and `unified enable` pause or resume notices.
When a private Telegram Bot configuration is present, the coordinator can receive text from its
authorized private chat and return the corresponding turn's final reply.
The coordinator can also call `unified reply` to answer a Telegram message while a turn is still
running; `--update-id` ties the reply to that incoming message. Omit it for a deliberate direct
message to the same private chat.

`project create` registers a directory that already exists. It does not create a filesystem
directory or start a session. `new` starts an empty session and selects it as the daemon's current
thread. Without options it uses the caller's current directory; `--chat` creates a projectless
Chats session. Use `send` with the returned thread ID to submit the first prompt.

`ls --json` and `current --json` include both `cwd` (the task's working directory) and
`rollout_path` (the session JSONL file, when one exists). `codexctl` has no separate command to
open the containing session directory.

After moving a Chat workspace into an existing project directory, point its session at that
directory before the next turn:

```sh
codexctl --thread <THREAD_ID> relocate /path/to/project
```

The directory must already exist and be absolute. The session must be idle, with no other
app-server holding its writer. This changes where subsequent turns run and updates the project list; it
does not move files. The same action is available in the Web UI session tools.

Override the read store for an isolated or offline inspection by starting the daemon with
`--codex-home PATH`. This changes the daemon, not `codexctl` itself.

## Queue and steer

```sh
codexctl --thread <THREAD_ID> send "Continue checking the failing test"
codexctl --thread <THREAD_ID> send "Return structured output" --json

codexctl --thread <THREAD_ID> send --priority low "Background update for later"
codexctl --thread <THREAD_ID> steer --priority urgent "Keep the public API backward compatible"
codexctl --thread <THREAD_ID> interrupt --json
```

`send` reports whether the message is waiting in the queue or was submitted as a new turn. It
also reports the current turn's running or idle state and elapsed time when the start time is
available. A queued message does not enter the running turn; the bridge attempts to start it as a
new turn afterward. Use `steer` to deliver guidance to the active turn.

`--priority low|normal|urgent` adds a hint for the recipient. Normal is the default.
Low asks the recipient to review later, normal at a natural pause, and urgent promptly.
The sender chooses delivery independently. Low-priority `steer` still arrives immediately,
and urgent `send` still waits for the running turn to finish.

If a `send` is
already queued, withdraw it before sending the same text with `steer` to avoid duplicates. The
queued receipt reports how many waiting messages precede this submission, excluding the
running turn. In `--json`, `queue_ahead: 0` means first in line. An unavailable position
is reported as unknown.

`steer` and `interrupt` connect to the configured app-server WebSocket-over-Unix-socket endpoint.
The daemon initializes that connection, obtains the active turn from the rollout, and sends the
typed app-server request. A missing endpoint, stale turn, or task owned by another app-server is an
error. `steer` does not start a second `codex exec resume` writer.

Configure the endpoint when starting `codex-bridge`:

```sh
codex-bridge --app-server-socket /path/to/app-server.sock

# Equivalent for a service manager:
CODEX_BRIDGE_APP_SERVER_SOCKET=/path/to/app-server.sock codex-bridge
```

## Host commands

`host-exec` exists for narrow host-side operations such as hardware flashing and smoke tests. The
request contains an argument array and never passes through a shell.

```sh
codexctl --thread <THREAD_ID> host-exec -- wlink --help
codexctl --thread <THREAD_ID> host-exec --timeout 600 -- \
  cases/run-ch585-smoke.sh
codexctl --thread <THREAD_ID> host-exec --json -- git status --short
```

The built-in policy allows only `wlink`, selected `cases/run-ch585-*.sh` scripts, and restricted Git
subcommands. Standard output and error are capped at 32 KiB each. The default timeout is 300
seconds and the maximum is 3600 seconds. A timeout or non-zero exit still returns captured output
and an exit code, while `codexctl` exits non-zero.

Replace the policy with `codex-bridge --host-exec-policy PATH` or
`CODEX_BRIDGE_HOST_EXEC_POLICY=PATH`. See
[`host-exec-policy.example.json`](../host-exec-policy.example.json). Allowing a repository script
means trusting its current contents; tighten or remove these rules for public or untrusted
workspaces.

## JSON output and failures

Commands with `--json` print the daemon response without converting it to presentation text. This
is the stable form for automation:

```sh
thread_id="$(codexctl ls --limit 1 --json | jq -r '.threads[0].id')"
codexctl --thread "$thread_id" show --last 5 --json
```

Common explicit failures include:

- `thread_not_selected`: a write command had no `--thread` and no daemon selection.
- `thread_not_found`: the selected UUID is absent from the rollout store.
- `no_active_turn`: `steer` or `interrupt` could not find an active turn.
- `app_server_unavailable`: no usable app-server Unix socket was configured.
- `not_implemented`: the command is present in the protocol but has no backend yet.

For wire-level inspection and isolated test procedures, see [../DEBUGGING.md](../DEBUGGING.md).


### Session goal and model

```sh
codexctl thread goal --thread <THREAD_ID> --json
codexctl thread goal --thread <THREAD_ID> --objective "Finish the remaining checks" --status active
codexctl thread goal --thread <THREAD_ID> --status paused
codexctl thread model --thread <THREAD_ID> --json
codexctl thread model --thread <THREAD_ID> --model <MODEL_SLUG> --effort high
codexctl thread model --thread <THREAD_ID> --effort medium
```

Updates accept either option independently. For model updates, the omitted
value comes from thread activity. If activity does not report it, supply both
options. Model reads report the settings observed in activity, which can lag
an update until the next turn.

Messages sent with `send`, `steer` or `new --prompt` carry the sending session ID. Inside Codex the CLI reads it automatically. From a regular terminal supply `--source-thread SOURCE_ID` before sending, for example `codexctl --source-thread SOURCE_ID --thread TARGET_ID send "Ready for review"`. Select **From** in the recipient’s conversation to open the source.
