# Codex App Server WebUI for Homelab and NAS

Access OpenAI Codex app-server from a responsive Web UI or CLI running on your homelab, NAS, Mac
mini, or Linux host. Continue the same tasks from any device while Codex stays beside your
repositories.

<img width="1319" height="1038" alt="图片" src="https://github.com/user-attachments/assets/2bb8da3b-c8d8-4f20-b758-d34e28a4950b" />

[Project site](https://gh.bhee.online/codex-bridge/) ·
[Install](docs/install.md) ·
[`codexctl` reference](docs/codexctl.md) ·
[Design](DESIGN.md) ·
[Debugging](DEBUGGING.md)

`codex-bridge` connects directly to app-server and its rollout store. It keeps task history, live
tools and diffs, Queue/Steer/Stop controls, models, and task metadata behind one typed local
protocol—without using the ChatGPT app as a remote-control relay. Keep the Web UI on loopback, or
publish it through Cloudflare Access, a VPN, or an authenticated reverse proxy. Model requests
still use the account and network configured by Codex itself.

## What it provides

- A shared task list and persistent live connection for the Web UI and `codexctl`.
- Structured messages, tool calls, diffs, status, models, and paginated history.
- Terminal-style command output with live progress, exit codes, and parsed JSON when available.
- On-demand summaries for a group of tool calls, shown in a closable dialog.
- Composer slash commands and skill selection, with inline computer-use screenshots.
- Paste images into the composer or attach files of any format (up to 32 MiB per file).
- Remote Queue, Steer, withdrawal, interruption, pinning, custom sections, renaming, and archiving.
- Edit and rerun the latest interrupted prompt when that turn has no Steer input.
- Fork a completed turn into a new session in the current directory or a new Git worktree.
- Create a session directly from a project row, choosing the current directory or a new worktree.
- Editable voice transcription through app-server, with an optional managed local whisper.cpp
  fallback for private Mac, Linux, homelab, and NAS deployments.
- Bounded caches and authenticated file preview and downloads for long-running hosts.

## Release highlights

### v0.3.15 · 2026-11-03

- **Reliable messages:** queued and Steer messages reconcile with conversation history, including long-running sessions.
- **Clearer status:** new projects appear automatically, model changes show when they are still taking effect, and clarification replies appear in the message flow.
- **Files:** downloads show progress; iOS can share a file from its preview without leaving the app.

See the [latest release notes](docs/releases/v0.3.15.md) or the
[complete release history](docs/releases/).

## Web UI

[Try the interactive demo](https://gh.bhee.online/codex-bridge/demo/). It runs the production Vite
frontend against a live Rust/WASM simulator entirely in the browser. Submit different prompts to
see template-driven progress and structured tools, steer or queue another message while it runs,
withdraw queued work, cancel the run, or try simulated voice-to-text. Demo submissions and images
never contact Codex or leave the page.

[<img src="docs/assets/codex-bridge-mobile.jpg" alt="Codex App Server WebUI showing a live Codex task on mobile" width="360">](docs/assets/codex-bridge-mobile.jpg)

The private UI is responsive across mobile and desktop. It includes project and task navigation,
rendered tool calls and diffs, task pinning, renaming, and archiving, model selection, Git change summaries,
English and Chinese text, queue/steer message handoff, and opt-in browser notifications when a run
finishes while the page is in the background. Large pasted text appears as a file attachment in the
conversation. Tool images can be viewed at their call and browsed in the message gallery.
Settings shows token usage for the past 7 and 30 days, plus daily and 20-minute charts of the weekly limit remaining. The charts begin collecting samples after Bridge starts recording them.
Session information shows total token usage broken down by model.
Notifications require site permission and an open Web UI
page; clicking one focuses the page and opens that session. Local file links can download regular
files smaller than 33 MiB; the server resolves each link against that task's workspace or an
explicitly configured visible directory and rejects paths or symlinks outside those roots.
Authenticated clients receive a random download ticket that
expires after five minutes and tolerates browser or proxy retries. Tickets live only in bridge
process memory and become invalid after a restart, so downloads do not expose a long-lived
anonymous file endpoint or depend on Basic Auth being forwarded by a navigation.

## How it connects

There are two supported deployment shapes. **Use standalone mode by default**, including on macOS.
It keeps Bridge on an independently installed Codex CLI/app-server and avoids coupling the service
to a changing App bundle, Desktop launch environment, and private bundled runtime. Desktop
interposition remains an advanced opt-in compatibility mode.

### Standalone Codex (recommended)

```text
standalone codex app-server ── Unix WebSocket ── codex-bridge daemon ── Web UI / codexctl
                                                        │
                                                   rollout store
```

Bridge supervises the standalone app-server on its Unix socket. Codex Desktop may remain installed
and independent. If Desktop or another app-server already owns a session writer, the Web UI opens
that session read-only and marks it as in use. Queueing remains available in this state and does not
acquire the writer; direct send, steer, interrupt, and session mutations remain disabled. For a
writer owned by Bridge, use **Tools → Release session lock** before opening the same session in
Desktop.

### Codex Desktop interposition on macOS (advanced)

```text
Codex Desktop ── TCP WebSocket ── ws-unix-bridge ── Unix WebSocket ── app-server
                                                         ▲                 ▲
                                                         │                 │
                                             codex-bridge daemon ── rollout store
                                                    ▲
                                             Web UI / codexctl
```

The app-server executable comes from `ChatGPT.app`. In explicit desktop mode,
`codex-bridge` supervises both that process and the loopback adapter, then publishes
`CODEX_APP_SERVER_WS_URL` through the user's launchd environment. launchd only has to keep the one
bridge daemon alive. This transport interposition is local and does not patch or re-sign the app
bundle. Bridge owns the managed app-server lifecycle so session maintenance can stop the writer,
repair a rollout atomically, and restart it without a competing process. The managed Desktop app-server also
starts with a disabled `mcp_servers.codex_app` base entry; Desktop can then send its incremental
`enabled_tools` configuration and resume an existing thread directly, without a Web UI preload.

See [Installation and service setup](docs/install.md) for global Cargo installation, launchd and
systemd examples, optional Web UI configuration, validation, and rollback.

For remote browser access, keep the service on loopback and place it behind Cloudflare Zero Trust:

```mermaid
flowchart LR
    Device[Phone / tablet / desktop] -->|HTTPS| Access[Cloudflare Access]
    Access --> Tunnel[Cloudflare Tunnel]
    Tunnel -->|outbound private tunnel| WebUI[Loopback Web UI]
    WebUI --> Bridge[codex-bridge]
    Bridge --> AppServer[Codex app-server]
    Bridge --> Rollouts[(Repositories + rollout history)]
```

The user-level installers build the embedded frontend, install the required Cargo binaries, write
`~/.config/codex-bridge/config.toml`, and start the appropriate user services without `sudo`:

```sh
./scripts/install-macos.sh --web-ui  # standalone Codex + launchd (recommended)
./scripts/install-macos.sh --desktop --web-ui  # optional App bundle interposition
./scripts/install-linux.sh --web-ui  # standalone app-server + systemd --user
```

The generated launchd/systemd bridge service contains only `codex-bridge --config ...`. Runtime
mode, managed app-server/adapter lifecycle, sockets, Web UI, authentication, and cache choices live
in the TOML file rather than being duplicated across startup scripts. Existing argument-only and
externally managed deployments remain supported.

Rerun the same installer to update. It builds the frontend, uses `cargo install --locked --force`
for the Bridge binaries, and restarts the existing user service. On macOS it retains an existing
Bridge LaunchAgent label; an enabled Whisper fallback automatically includes the `whisper` feature.
See [the update instructions](docs/install.md#updating) for details and `--no-start`.

## Quick check

After installing and starting the services:

```sh
codexctl status
codexctl ls --limit 10
codexctl show --last 20
```

The optional Web UI listens on `127.0.0.1:18791` by default and normally requires a private
password file. The sign-in page supports password-manager autofill and creates a seven-day
HttpOnly session cookie whose private token survives ordinary bridge restarts. A same-host
HTTPS Web UI also supports passkey sign-in; add and remove passkeys in Settings using the current
password. Password sign-in remains available.
An authenticated reverse proxy may use
`--web-ui-no-auth`; that mode is rejected unless the listener is bound to a loopback address. See
the installation guide before binding another interface or placing it behind an HTTPS proxy.

## Components

- `crates/codex-bridge`: local daemon, shared protocol, rollout reader, app-server client, and
  embedded Web UI.
- `crates/codexctl`: terminal client for the bridge Unix socket.
- `crates/codex-gui-bridge`: `ws-unix-bridge` Desktop transport plus retained experimental broker
  tooling.
- `web-ui`: Vite source and deterministic production assets embedded in `codex-bridge` at compile
  time.
- `crates/codex-bridge-demo`: bounded Rust/WASM simulator used by GitHub Pages.
- `scripts/install-macos.sh` and `scripts/install-linux.sh`: user-owned service installers.
- `config.example.toml`: documented bridge runtime configuration template.

The daemon control socket defaults to `~/.codex-bridge/control.sock`; override it with `--socket`
or `CODEX_BRIDGE_SOCKET`. It creates its default directory as `0700` and socket as `0600`.

## Development

```sh
npm --prefix web-ui ci
npm --prefix web-ui run build
CARGO_INCREMENTAL=0 cargo test --workspace
```

The frontend production bundle is checked in under `web-ui/dist` and embedded with `include_str!`.
Rebuild it before compiling Rust after a UI change. For frontend-only work, run
`npm --prefix web-ui run dev`; Vite proxies `/api` to `127.0.0.1:18791`.

The Web UI and CLI share typed bridge requests. Rollout files provide durable reads; live
operations use the selected app-server endpoint. Commands never choose a write target by file
modification time. See [`docs/codexctl.md`](docs/codexctl.md) for command semantics and current
implementation limits.
