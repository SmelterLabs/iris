# Transport, Web Server and Gateway Bridge

How the Iris interface reaches its Rust backend, how the backend reaches Hermes gateways, and how the optional `iris-gateway-bridge` plugin extends a gateway. This guide owns the route index and the bridge core; the behaviour of each bridge route is in the [plugin README](../plugins/iris-gateway-bridge/README.md), and the feature that uses a route is in its section of the [technical guide](../TECHNICAL-GUIDE.md).

## Overview

Iris has three layers, and every request crosses them in the same order:

```text
Svelte interface ──(transport.ts)──► Rust backend ──(gateway.rs, reqwest)──► Hermes gateway :8642
                    Tauri IPC                           HTTP + SSE               root or /p/<profile>
                 or POST /api/cmd/*                     Bearer token             + iris-gateway-bridge routes
                 + GET /api/events
```

- **The interface never talks to a gateway.** It calls named backend commands (`list_all_sessions`, `start_run`, …) and listens for named events (`iris://run-event`, `iris://config-changed`, …). The same command names and argument shapes are used in the desktop app and in the browser.
- **A gateway on this computer is also reached over its session connection** (a WebSocket the backend opens with a ticket from the local `hermes` command), which carries the turns of that gateway's agents. See [Session connection](#session-connection-gateways-on-this-computer).
- **The backend is the only HTTP client of a gateway.** It resolves the agent's base URL, adds the bearer token, applies timeouts and normalizes the answer (`src-tauri/src/gateway.rs` and the per-feature client modules).
- **The bridge plugin is optional.** Missing routes affect their dependent features. Detection varies by route; a missing resource and an absent plugin need not produce different HTTP status codes.

Two runtimes host the backend:

| Runtime | Binary | Interface ↔ backend | Credential store |
|---|---|---|---|
| Desktop app | `iris` (Cargo features `desktop` + `web`, the default) | Tauri IPC (`invoke`, `listen`) inside the app's own webview | OS credential store (`keyring`) |
| Web server | `iris-web` (feature `web` only) | `POST /api/cmd/{name}` and `GET /api/events` over HTTP | `secrets.json` beside the config file |

Rationale: Iris started as a native app because a browser-only client would need a local proxy that injects secrets. `iris-web` is exactly that proxy, kept optional so the desktop app stays the default, and it shares every command with the desktop app instead of growing a second API.

## Desktop transport (Tauri IPC)

- **Commands** are registered once in `run()` in `src-tauri/src/lib.rs` through `tauri::generate_handler!`. Each command function carries `#[cfg_attr(feature = "desktop", tauri::command)]`, so the same function compiles into the headless web server without Tauri.
- **Only the main webview may call a command.** `main_webview_only` wraps the handler and rejects any call whose webview label is not `main`, whatever page it loaded. The Browser tab's page and sandbox windows are separate webviews and can never reach a command. `src-tauri/capabilities/default.json` grants `core:default` and `dialog:allow-open` to the `main` webview only.
- **Events** go through `EventEmitter` (`lib.rs`): one `emit` sends the payload to the webview (`AppHandle::emit`) and to the web broadcast channel. Events that must stay on the desktop (terminal output, the Browser tab, `iris://deep-link`) call `AppHandle::emit` directly and never reach a browser client.
- **Single instance.** `tauri-plugin-single-instance` forwards a second launch (including an `iris://session/<id>` deep link) to the running window. `IRIS_ALLOW_MULTI_INSTANCE=1` turns it off for a test window.
- **Content Security Policy:** `tauri.conf.json` sets `"csp": null`. The command gate above, not a CSP, is what keeps other pages away from the backend.

## Web transport (iris-web)

`src-tauri/src/web_server.rs` (axum) serves the built interface and the same backend commands. The binary is `src-tauri/src/bin/iris_web.rs`.

| Route | Answer |
|---|---|
| `GET /api/health` | `{ "status": "ok", "version": "<Cargo version>", "mode": "web" }` |
| `POST /api/cmd/{name}` | Runs the command `name` with the JSON body as its named arguments (camelCase, as in Tauri). Success: the command's JSON with `Cache-Control: no-store`. Failure: `{ "error": "<message>" }` with 400 (bad argument or command error), 404 (unknown command), 501 (desktop-only command) or 500. |
| `GET /api/events` | Server-sent events. Each backend event is one SSE event whose name is the Iris event name and whose data is the JSON payload. A named `iris://heartbeat` event (`{}`) every 10 s, plus an SSE comment `ping` every 20 s. |
| anything else | The files of `dist/`, with `index.html` as the fallback for unknown paths. `/assets/*` is sent with `Cache-Control: public, max-age=31536000, immutable`; every other file, the page included, with `no-cache` (`static_cache_control`). |

**Command table.** `dispatch_command` is a hand-written `match` that mirrors the desktop handler list. A command added to `generate_handler!` is not reachable from a browser until it is also added here; desktop-only commands are listed explicitly and answer 501 with "only available in the native Iris desktop app" (`open_config_folder`, `open_local_media`, `open_workspace_folder`, `open_external_url`, `attachments_capture`, `reload_or_restart_app`). Commands of compiled-out modules (terminal, Browser tab, sign-in import, sandbox windows) are simply absent and answer 404. `take_pending_deep_link` always answers `null`.

**Events are global.** `/api/events` subscribes to one `tokio::sync::broadcast` channel with room for 256 events. Every connected browser receives every event, including run frames of runs another client started and the full configuration in `iris://config-changed` (it holds no tokens). A client that falls more than 256 events behind silently loses the overflow: the lag is dropped by the stream filter and the page is not told.

**Starting it.**

```powershell
pnpm run build
cargo build --release --manifest-path src-tauri/Cargo.toml --no-default-features --features web --bin iris-web
src-tauri/target/release/iris-web --bind 127.0.0.1:8765 --dist dist
```

| Option | Environment | Default |
|---|---|---|
| `--bind`, `-b` | `IRIS_WEB_BIND` | `127.0.0.1:8765` |
| `--dist`, `-d` | `IRIS_WEB_DIST` | `dist/` beside the binary, then `dist/` in the working directory, then `dist/` of the checkout the binary was built from; without one the server answers the API only |
| `--config`, `-c` | `IRIS_CONFIG_PATH` | the platform config path (`ProjectDirs` `dev`/`iris`/`Iris`, `config.json`) |

The binary refuses to run when built with the `desktop` feature and prints the command above. `AppState::load_headless` loads the config and sets up the gateway client with the file credential store; attachments are staged beside the config file as in the desktop app.

**Not wired:** the module comment mentions "in-app Web & Mobile Access" and `WebContext::from_app` exists, but nothing in the desktop app starts the server. The web app is only available through `iris-web`.

## Frontend transport module

`src/lib/transport.ts` is the single switch between the two runtimes. Feature IPC modules (`ipc.ts`, `attachmentsIpc.ts`, `changesIpc.ts`, …) call `invokeCommand` and `listenEvent` and never import Tauri directly, except for the native file dialog.

- `isTauriRuntime()` is true when `window.__TAURI_INTERNALS__` exists. `isWebBackendRuntime()` is true outside Tauri when `EventSource` exists and the page was served over `http:` or `https:`. `hasBackendRuntime()` is either; in jsdom tests without mocks it is false, and the IPC modules return preview data instead of calling anything.
- **Naming trap:** `ipc.ts` and `attachmentsIpc.ts` each define a local `isTauriRuntime()` that returns `hasBackendRuntime()`, so in those files it means "a backend exists", not "this is the desktop app". Use `transport.ts`'s own `isTauriRuntime` (imported as `isNativeTauriRuntime` in `attachmentsIpc.ts`) for desktop-only behaviour. Several fallback messages in `ipc.ts` still say "requires the native Iris desktop app" although they now only appear when there is no backend at all.
- `invokeCommand(cmd, args)` posts `args` as JSON to `/api/cmd/<cmd>`. A non-2xx answer throws the server's `error` string (not an `Error`), matching what Tauri's `invoke` rejects with.
- `listenEvent(name, handler)` shares one `EventSource` on `/api/events` across all listeners and attaches one DOM listener per event name. Payloads are parsed as JSON (raw text when that fails); a failing handler does not stop the others. The stream closes when the last listener unsubscribes.
- **Dead-stream recovery.** A phone or tablet freezes a background page and kills its connections without telling it; the old `EventSource` can still read as open. So the stream is replaced, not waited for: on `visibilitychange` to visible after at least `HIDDEN_RECONNECT_MS` (5 s) hidden, on `resume` and `pageshow` when the stream is stale, and on `online`. A 10 s watchdog replaces a stream that saw no event for `STREAM_STALE_MS` (35 s) while the page is on screen; the server's 10 s heartbeat is what makes "no event" meaningful. Timers do not run in a frozen page, so an idle device costs nothing.
- `onEventStreamReconnected(handler)` fires on the first `open` after a drop or a replacement, never on the first connection and never in the desktop app. `App.svelte` uses it to recover runs (next section).

## Gateway client

`GatewayClient` (`src-tauri/src/gateway.rs`) is shared by both runtimes.

- **Base URL.** `IrisConfig::agent_base_url`: the host's `baseUrl` without a trailing slash, plus `/p/<profile>` when the agent names a profile. Switching agent or host is a URL prefix change; nothing is started or stopped.
- **Authentication.** `authed_request` resolves `secretRef` and adds bearer authorization in Rust. Without a stored token, normal gateway requests fail with `MissingSecret`. Health checks use `/health` without a key or `/health/detailed` with one; an authorization failure still proves reachability.
- **Two HTTP clients.** The general client has a 4 s connect and 20 s total timeout. The streaming client has a 5 s connect timeout and no total timeout, so SSE can stay open. Individual calls set their own: `POST /v1/runs` 180 s (admission on a busy gateway can be slow, and a timeout must never strand an admitted run), run control and approval answers 45 s, the gateway-wide approval list 4 s per agent, model options up to 90 s. The Settings connection test uses its own 4 s / 8 s client.
- **Errors.** A non-2xx answer becomes `GatewayError::Api { status, message }` with the gateway's own message extracted from the body; feature modules test the status (404/405, sometimes 501) to tell "route missing" from a real failure. Connection and timeout errors name the URL and the root cause.
- **Fan-out.** Lists across agents (sessions, jobs, health, pending approvals, running sessions) are requested in parallel with `join_all`; an agent that fails contributes an entry in `errors` (sessions, jobs) or nothing (approvals, running sessions), never a failure of the whole list.
- **Restarts.** The client is stateless between requests, so a gateway restart needs no Iris restart: requests fail until `/health` answers again, and the next refresh or poll succeeds.

## Run streaming and resume

A turn is a durable run on the gateway (`/v1/runs`), so it survives a closed chat, a lost stream and an Iris restart. This section describes turns sent over the HTTP API; turns of a gateway on this computer run over the [session connection](#session-connection-gateways-on-this-computer) and reach the interface as the same frames.

1. `send_turn` / `start_run` → `POST /v1/runs` with an optional `Idempotency-Key` header. Rust adds the session's chosen model to the body (`session_models.rs`).
2. `subscribe_run_events(agentId, runId, lastEventId?)` spawns a task that reads `GET /v1/runs/{id}/events` with `Accept: text/event-stream` and, when given, `Last-Event-ID`. The task is kept in `active_streams` under `<agentId>:<runId>`; subscribing again aborts the previous task for that key.
3. `SseParser` handles LF and CRLF, multi-line `data:`, `event:` and `id:` fields and ignores comments. Each frame is emitted as `iris://run-event` `{ agentId, runId, kind: "frame", frame: { event, id, data, json } }`. When the stream ends Rust emits `kind: "closed"`, or `kind: "error"` with a message.
4. `applyRunStreamPayload` (`src/lib/runs.ts`) reduces frames into `ActiveRunState`. The sequence number (`frame.id` or `data.seq`) is kept as `lastSeq`, and a frame at or below it is dropped, so a replay after `Last-Event-ID` never duplicates text.
5. On `closed` or `error` before a terminal status, `recoverStreamDisconnect` (`App.svelte`) polls `GET /v1/runs/{id}`, finalizes the run if it ended, and otherwise subscribes again from `lastSeq` with backoff (500 ms doubling to 4 s; on a failed poll 1 s steps up to 5 s), at most five attempts. A received frame resets the count.
6. In the web app, `onEventStreamReconnected` runs the same recovery for every unfinished run and refreshes the lists, because events sent while the browser was disconnected are gone and a restarted server no longer follows any run.

`unsubscribe_run_events` aborts the task. In the web app tasks and keys are shared by all browser clients, so one client unsubscribing stops the stream for the others; they recover through step 5.

**Approvals.** A run waiting for approval is answered with `POST /v1/runs/{id}/approval` and `{ request_id, execution_generation, choice }`. Approvals of turns Iris did not start (another client, a scheduled job) come from the bridge: `list_pending_approvals` asks `GET /api/iris/approvals` on every agent during each list refresh, and `respond_pending_approval` posts to `/api/iris/approvals/respond`. Without the plugin the list is empty.

## Session connection (gateways on this computer)

A Hermes gateway offers two ways to run a turn, and they differ in who owns the next turn:

| | HTTP API (`POST /v1/runs`) | Session connection (`/api/ws`, protocol `hermes-gateway-v1`) |
|---|---|---|
| Who starts the next turn | The client, always | The gateway, when a background sub-agent or process of the session finishes |
| A result that arrives while no turn runs | Stored as a row; the agent says nothing until the next message | Starts a turn by itself, with or without a client attached |
| Reachable from | Any host Iris can reach over HTTP | The computer the gateway runs on (the ticket comes from the local `hermes` command) |

So Iris runs the conversations of an agent **whose gateway is on this computer** over the session connection, the same one Hermes's own terminal and desktop clients use, and keeps the HTTP API for everything else. The whole feature is `src-tauri/src/session_link.rs`; nothing in the bridge plugin is involved.

**Rule: the connection carries turns only.** Session lists, stored history, metrics, model lists, files and every bridge route stay on HTTP, for local agents too. The events of the connection are translated into the `iris://run-event` frames the interface already reads, so a turn looks and behaves the same whichever way it ran.

**Which agents (`SessionLinks::target`).** The agent's host has a loopback address (`is_local_base_url`) and its `sessionConnection` setting is not `api`. The setting is per host (**Settings → Hosts & gateways → Edit → Conversations run over**), stored as `sessionConnection: "api"` only when the HTTP API is chosen, and read leniently (anything else is `auto`).

**Which sessions (`is_link_source`, `runsOverSessionConnection`).** Sessions whose `source` is `local`, `tui` or `gui`: the gateway's own sessions and the ones its terminal and desktop clients create (a session reports its creation policy until its first turn, then `local`). A session of the HTTP API (`api_server`, `bot_room`), of a messaging platform or of automation is never sent over the connection. `SessionLinks` remembers the route of each session from the `source` the list and `get_session` report, and asks the gateway once for a session it has not seen.

**Opening the connection (`dial`).**

1. `hermes gateway attach --json` is run for the agent (`-p <profile>` for a named profile, `HERMES_HOME` from the host's Hermes home). The command is looked for in `IRIS_HERMES_BIN`, the host's Hermes home, the `PATH` and the default Hermes folders. It answers with a loopback WebSocket address and two subprotocols, the second of which is a one-time ticket.
2. Only a `ws://` address on `127.0.0.1`, `localhost` or `[::1]` with a port is dialed (`loopback_ws_address`); anything else is refused.
3. `runtime.describe` must list a client session policy Iris can create (`tui`). Otherwise the agent is left to the HTTP API.
4. A heartbeat is sent every 15 s; a socket silent for 50 s is treated as dead.

The `hermes` command can take many seconds to answer, and it is run once per agent and connection, not per message: the connection then stays open. So the interface opens the connections ahead of use (`watch_session` without a session id, once per agent): the agent of the session in view at once, and every other agent with a session connection one after another once the first list has loaded (`openSessionConnections`). A first message sent before the connection is up waits for it instead of opening a second one. The open connections are also how a session working on such an agent shows as working after Iris starts (see `list_running_sessions` below).

**Rule: the ticket is a credential.** It is parsed from the command's output in Rust and passed to the WebSocket handshake. It is never logged, stored, returned to the interface or put in an error (`AttachGrant` has a `Debug` that omits it, and a test checks an error never repeats it).

**When the connection is not available** (no `hermes` command, the gateway is not ready, an older gateway): the reason is kept for 30 s so every action does not run the command again, new sessions of that agent are created over the HTTP API, and Settings shows the reason. After the 30 s the agent counts as not yet connected again, and the next use tries once more. A message into an existing session of the connection fails with the reason; nothing is sent twice.

**What each command does over the connection.**

| Iris command | Over the connection |
|---|---|
| `create_session` | `session.create` with `source: "tui"`, the folder, the title, the chosen model and a client label. A session with its own system prompt or source label is created over HTTP instead. The answer is then read back with `get_session`, so the interface gets the same record as for any session. |
| `send_turn` | `session.resume` (once per connection and session), then `prompt.submit` with the composed text and a `submission_id` (the idempotency key). Pictures are handed over first with `image.attach_bytes` and named in `attachments`. The run id is `adm_<admission id>`. |
| `set_session_model`, and the model chosen for a session at send | `session.mutate` (`model`, with the session's `revision` and `execution_generation`; one retry on a revision conflict). When the session cannot be changed right now, the next message carries `model_override` instead. The choice is also saved in `session-models.json` as for every session. |
| `subscribe_run_events` | Releases the frames held for the run. With a `lastEventId` it also brings the run up to date (`reconcile`). No HTTP stream is opened. |
| `get_run` | The run's state from memory, after bringing an unfinished run up to date, in the shape of `GET /v1/runs/{id}` (`status`, `output`, `usage`, `runtime`, `execution_generation`, `pending_controls`). |
| `approve_run` | `approval.respond` with `{ session_id, execution_generation, prompt_id, choice }`. |
| `answer_run_question` | `clarify.respond` with `{ session_id, execution_generation, prompt_id, answer }`; an empty answer skips the question. |
| `steer_run`, `stop_run` | `session.steer` with the text; `prompt.cancel` for a message that has not started, `session.interrupt` for a running turn. |
| `watch_session` | `session.resume` with `omit_messages`, so turns of the session in view are announced and streamed. Without a session id it only opens the connection. |
| `list_running_sessions` | Adds the sessions an open connection reports as running (`session.list`, scope `live`); the bridge route does not count turns of this connection. |
| `get_session_links` | For Settings and for the send button: per agent `mode` (`session` or `api`), `state` (`connected`, `idle`, `unavailable`, `off`) and the reason when unavailable. |

**Events → frames (`translate_event`, `on_event`).** `message.start` → `run.started`; `message.delta` → `message.delta`; `message.interim`; `reasoning.delta` and `reasoning.available`; `tool.start` → `tool.started`; `tool.complete` → `tool.completed` or `tool.failed`; `subagent.start`, `subagent.complete`; `approval.request`, `approval.settled` → `approval.responded`; `clarify.request`, `clarify.settled`; `message.complete` → `run.completed`, `run.cancelled` or `run.failed` (`terminal_frame`). Previews are capped at 4,000 characters. The frame id is the event's `seq`, and an event at or below the session's last sequence is dropped, so a replay is never applied twice. The gateway reports token counters per session, not per turn, so a turn's `usage` is the counters at its end minus the counters at its start (`Counters::since`).

**Rule: a run's frames are held until the interface follows the run.** Between the gateway accepting a message and the interface calling `subscribe_run_events`, events already arrive. They are kept (up to 5,000 per run) and sent in order at the subscription, so nothing is lost and nothing is shown for a run the interface does not know yet.

**Turns Iris did not start (`iris://session-turn`).** When an event names an admission Iris has no run for, a run is created and announced with `{ agentId, sessionId, runId, origin, displayKind, displayText, text, inProgress }`:

- `origin: "automation"`: the gateway started the turn. Its `message.start` carries the notice that started it (`display_kind` such as `async_delegation_complete` or `process_complete`, and the text the model was given).
- `origin: "external"`: another client's message started it.
- `inProgress: true`: the turn was already under way when Iris attached (a session opened in the middle of a turn, or after Iris restarted). Its open approval or question is announced with it.

A turn of a message Iris itself just sent is not announced, even when its first event overtakes the receipt of `prompt.submit` (`expecting`).

**Losing the connection (`on_disconnect`, `recover`).** While a run is unfinished or a session is being watched, Iris dials again (3 s after each failed attempt, up to 40 attempts, each of which runs the `hermes` command), subscribes again to what it followed and brings every unfinished run up to date: events since the last sequence (`session.events.since`), then `prompt.receipt`, whose stored result ends a run that finished in the gap. When the gateway restarted, a turn that was running is lost for good and holds the session's queue until a client acknowledges it: Iris ends the run with `run.interrupted` and calls `prompt.resolve_unknown`. If the connection does not come back, each unfinished run gets a `kind: "error"` payload and the interface's own recovery (below) keeps asking `get_run`.

**A question from the gateway Iris did not offer to answer** (a server request with an `id`, such as a password prompt) is declined at once with JSON-RPC error `-32601`, so the turn does not wait for it.

**Limits.**

- Local gateways only. A remote gateway's agents use the HTTP API, where a finished background sub-agent does not start a turn.
- A session created over the HTTP API stays there. It is not moved to the connection; only sessions created after the connection was in use, and the gateway's own sessions, run over it.
- A turn followed from the middle shows its state, its approval or question and **Stop**, and its transcript is re-read as steps finish; its text does not stream.
- Iris is told about a turn the gateway started only in sessions it is attached to (sessions it sent to or opened since the connection was made). In any other session the turn still runs, and shows as working through the running-sessions check.
- `iris-web` opens the connection from the computer it runs on, like every other "this computer" feature.

**Tests.** `src-tauri/src/session_link/tests.rs` runs the module against a scripted gateway on a loopback port: the attach answer and the loopback rule, event translation, usage, a streamed turn with held frames, an event overtaking its receipt, a turn the gateway starts, joining a running turn with an open approval, a question and its answer, the model change and its fallback, pictures, stop and steer, a turn lost to a restart, catching up after a gap, an unavailable gateway, a declined server question, and running sessions. The interface side is in `runs.test.ts`, `transcript.test.ts`, `sessions.test.ts`, `sessionStatus.test.ts` and `settings/workspace.test.ts`.

## Secrets and credentials

- **Where tokens live.** Desktop: the OS credential store under service `dev.iris.desktop`, one entry per `secretRef` (new hosts get `iris:host:<id>`). `iris-web`: `secrets.json` beside `config.json`, a plain JSON map written through a temp file and rename, with best-effort mode `0600` on Unix and no permission change on Windows. Both stores also accept `env:VAR_NAME`, read from the backend process's environment and never written.
- **The two stores are separate.** A token saved in the desktop app is not visible to `iris-web` running on the same config file, and the reverse; set tokens in each, or use `env:` references.
- **Stored tokens are not sent back to the interface.** No command returns a token. The interface learns only whether one is set (`tokenSet`, `check_host_secret`). Tokens are written through `set_host_secret` and the `settings_*_host_token` commands, which in the web app means the token travels once from the browser to `iris-web` in a request body.
- **The bridge returns no secrets.** Provider sign-in and account-pool routes answer with status and display fields only; tokens from a sign-in are saved by Hermes on the gateway host.
- **Not implemented:** a "secret command" source for tokens. Only the credential store, `secrets.json` and `env:` exist.

## Gateway route map

Every gateway route Iris calls, with the backend command that calls it. Bridge routes are also served under `/p/<profile>`; "Without the bridge" is what Iris does when the route answers 404.

**Stock Hermes routes**

| Gateway route | Iris command | Notes |
|---|---|---|
| `GET /health`, `GET /health/detailed` | `get_hosts_health`, `settings_test_host_connection` | Status dots, version, active runs, failed platforms |
| `GET /api/sessions` | `list_all_sessions`, `list_agent_sessions` | `limit`, `offset`, `source`, `title`, `include_hidden`, `include_children` |
| `POST /api/sessions` | `create_session` | Sent with a new session's first message; carries `cwd` |
| `GET`/`PATCH`/`DELETE /api/sessions/{id}` | `get_session`, `patch_session`, `delete_session` | `PATCH` accepts `title`, `pinned`, `archived`, `hidden`, `unread`, `end_reason` |
| `POST /api/sessions/{id}/fork` | `fork_session` | |
| `GET /api/sessions/{id}/messages` | `get_session_messages` | |
| `GET /v1/skills` | `list_skills` | `/` palette |
| `GET /api/model/options`, `POST /api/sessions/{id}/model` | `get_model_options`, `set_session_model` | |
| `POST /v1/runs`, `GET /v1/runs/{id}` | `start_run`, `send_turn`, `get_run` | |
| `GET /v1/runs/{id}/events` | `subscribe_run_events` | SSE, `Last-Event-ID` |
| `POST /v1/runs/{id}/approval`, `/steer`, `/stop` | `approve_run`, `steer_run`, `stop_run` | |
| `/api/jobs` and `/pause`, `/resume`, `/run` | `list_all_jobs`, `create_job`, `patch_job`, `delete_job`, `pause_job`, `resume_job`, `run_job_now` | |

**Bridge routes** (`plugins/iris-gateway-bridge/`)

| Gateway route | Module | Iris command | Without the bridge |
|---|---|---|---|
| `POST /api/iris/sessions/{id}/fork-through` | `message_forks.py` | `fork_through_message` | No precise fork; [message-page revision](conversation.md#forking-at-a-saved-message) required. |
| `GET /api/sessions` rows, `POST /api/sessions` | `__init__.py` | session commands | No `cwd`/git fields; Iris keeps the requested folder in `session-folders.json` and marks it inferred |
| `GET /api/iris/sessions/running` | `running_sessions.py` | `list_running_sessions` | Turns started elsewhere appear on the next refresh |
| `GET /api/iris/sessions/{id}/metrics` | `session_metrics.py` | `get_session_metrics` | Context and cache show a dash |
| `GET`/`PUT /api/iris/model/fallback`, `GET /api/iris/sessions/{id}/model-events` | `model_chain.py` | `get_agent_fallback_chain`, `set_agent_fallback_chain`, `get_session_model_events` | Host keeps its own chain |
| `GET`/`POST /api/iris/titles` | `session_titles.py` | `get_title_capabilities`, `generate_session_title` | Hermes's own naming |
| `/api/iris/providers/…` | `provider_auth.py` | `get_provider_auth`, `start_provider_login`, `poll_provider_login`, `cancel_provider_login`, `set_provider_api_key` | Status from the model list and the command to run |
| `/api/iris/auth/pool/…` | `account_pool.py` | `get_account_pool`, `set_account_pool_priority`, `reset_account_pool_cooldowns`, `rename_account_pool_credential`, `reorder_account_pool_credentials` | Accounts shows connected providers only |
| `GET /api/iris/approvals`, `POST /api/iris/approvals/respond` | `approvals.py` | `list_pending_approvals`, `respond_pending_approval` | Only approvals of runs Iris streams |
| `GET /api/iris/fs/dirs` | `folders.py` | `inspect_folder`, `list_host_folders` | Remote folders are typed |
| `GET /api/iris/attachments/capabilities`, `PUT`/`DELETE /api/iris/attachments/uploads` | `attachments.py` | `attachments_capabilities`, `attachments_upload`, `send_turn` | Pictures and small text go inside the message; other files are refused |
| `GET /api/iris/fs/files` | `attachments.py` | `search_project_files` | No remote project picker or `@` references |
| `GET /api/iris/models/vision` | `attachments.py` | `attachments_model_vision` | Vision support unknown |
| `GET /api/iris/media` | `attachments.py` | `resolve_inline_media` | Remote inline media shows an unavailable badge |
| `GET /api/iris/fs/read` | `file_preview.py` | `preview_workspace_file` | Artifacts tab explains |
| `GET /api/iris/fs/tree`, `GET /api/iris/fs/git-status` | `file_tree.py` | `list_workspace_dir`, `workspace_git_status` | Files tab explains |
| `GET /api/iris/git/changes`, `GET /api/iris/git/diff` | `git_changes.py` | `get_session_changes`, `get_session_change_diff` | Changes tab explains |

For agents on the computer Iris runs on, several of these features read the disk directly in Rust (`inline_media.rs`, `workspace_files.rs`, `project_files.rs`, `folders.rs`) and need no bridge.

## Bridge plugin core

`plugins/iris-gateway-bridge/__init__.py` is a native Hermes plugin (`plugin.yaml` plus `register(ctx)`). It patches the API server adapter at load time instead of forking Hermes.

- **Session fields.** `_session_row` and `APIServerAdapter._session_response` are wrapped to add `cwd`, `git_branch`, `git_repo_root`, `billing_provider`, `last_activity_at` and `title_source` when the stored session has them. Enum values are written as their plain value.
- **`cwd` on create.** The `POST /api/sessions` handler is wrapped twice over, by its known method names (`_handle_create_session`, `_handle_sessions_create`, `handle_create_session`) and by rewriting the `POST /api/sessions` row of `_http_route_table`, so any handler name is covered. After a 2xx answer the requested `cwd` (trimmed, non-empty) is written to the session store through the first method that exists: `update_session_cwd`, `set_session_cwd`, `update_session(cwd=…)`, a direct `UPDATE sessions SET cwd … WHERE cwd IS NULL OR blank`, or the store holder's `_execute_write`. The response gets the `cwd` only when the write happened, so Iris keeps its local fallback whenever persistence failed.
- **New routes.** Every other module appends `(method, path, handler)` rows to `_http_route_table`, skipping a method and path the table already has. The gateway registers each row at the root and under `/p/<profile>`, so one installation serves every profile of that gateway.
- **Idempotent.** Each wrapper marks itself (`_iris_bridge_patched`, `_iris_<module>_patched`), so a second `register` call changes nothing.
- **Fails open, per module.** Each module is installed in its own `try`; an import error or a renamed Hermes internal logs `iris-gateway-bridge: … unavailable` and leaves the rest working. If the adapter's layout changed, the session patches are skipped with a warning.
- **Authentication.** Routes call the adapter's own `_check_auth(request)`, so they accept exactly the gateway's API key. Most modules refuse (503) when the adapter has no `_check_auth`; `approvals.py` does not (see [Known gaps](#known-gaps)).
- **Answer envelope.** Most routes answer `bridge: { version: 1 }` and errors as `{ error: { message, type: "iris_bridge_error", code } }`; the `type` lets Iris tell a real "not found" from a gateway without the route. `account_pool.py` uses a top-level `bridge_api_version: 1` and `approvals.py` none; both send errors without `type`.
- **Version.** `plugin.yaml` carries the plugin version (currently 0.8.1). Iris does not read it; features detect a route by asking it.

## Installing and syncing the bridge

The plugin is a directory plugin for the gateway's Hermes home:

1. Copy (or link) `plugins/iris-gateway-bridge` to `<HERMES_HOME>/plugins/iris-gateway-bridge` on the gateway host. Hermes's default home is `~/.hermes`.
2. Enable it: `hermes plugins enable iris-gateway-bridge` (or add it to `plugins.enabled` in the Hermes `config.yaml`). Hermes discovers user plugins but loads none until enabled.
3. Restart the gateway (`hermes gateway restart`).

**From Iris, for the gateway on the same computer** (`deploy.rs`): the local host is the first configured host whose address is `127.0.0.1`, `localhost` or `::1`, and its Hermes home is the host's `hermesHome`, else `~/.hermes`. Iris compares the installed copy with its checkout byte for byte over the files a sync copies (top-level, non-hidden files; `tests/` is never copied). A difference raises the gateway-restart prompt; **Sync & Restart Gateway** copies the files and runs the host's `gatewayRestartCommand` (default `hermes gateway restart`), then waits for `/health`. The sync does not enable the plugin, does not delete files removed from the checkout, and does nothing for gateways on other computers; install those by hand.

## Web and PWA limitations

The web app is the same interface; what differs is what a browser and a headless server can do.

- **Installable.** `public/manifest.webmanifest` (standalone, icons 192 and 512) and `public/sw.js` make it installable. The service worker keeps no cache: it answers navigations with a `no-cache` fetch and reloads open windows once when a new worker takes over, so an installed app cannot stay on an old build. It is registered only outside Tauri (`index.html`). There is no offline mode.
- **Needs the desktop app:** Terminal tab, Browser tab and sign-in import (modules compiled out), opening sandbox windows (the interface opens a browser window instead), the native file dialog, reading the clipboard and screen capture (the server has no desktop), opening folders and files in the system, `iris://` deep links, and **Rebuild & Restart**.
- **Attachments from the device.** Pasting or dropping a file or picture asks the server's clipboard, which `iris-web` cannot read, so it fails with "System clipboard access is only available in the Iris desktop app". Long pasted text is still attached (`attachments_stage_text`). There is no route that uploads a file from the browser.
- **Paths are the server's.** Folder choosers, local file previews, project file search and "this computer" all mean the computer `iris-web` runs on, not the device in your hand. **Sync & Restart Gateway** restarts the gateway on the server.
- **Shared state.** All browsers share one backend: the same config, unread markers, staged attachments, run streams and events.

## Security notes

- **`iris-web` has no authentication.** Anyone who can reach its address can invoke the exposed web commands, including those that write host tokens and provider API keys, read files the server can read (attachment staging and previews), restart the local gateway and apply an update. It binds to `127.0.0.1` by default; bind it to another address only on a network where every device is trusted, or behind a reverse proxy that adds authentication and TLS.
- **Browser requests from other sites.** The server does not validate `Origin` or `Host`. A missing CORS policy is not request authorization. Enforce authenticated access and request-origin checks at the trusted boundary, including for local deployments.
- **Desktop app:** commands are limited to the main webview (above), and tokens stay in Rust.
- **Session connection:** the ticket from `hermes gateway attach` is used once for the WebSocket handshake and is never logged, stored or sent to the interface; only a loopback `ws://` address is dialed. Running that command needs no token: being able to run `hermes` as the gateway's user is the authorization, exactly as for Hermes's own clients.
- **Bridge routes** accept the gateway's API key only and return no credentials. The file routes refuse credential folders and files and are read-only; the inline media route accepts any absolute path on the host outside the refused folders and `.env` files, limited to image, audio and video types.

## Build, run and test

| What | Command |
|---|---|
| Desktop app, development | `pnpm run tauri dev` |
| Desktop release binary | `pnpm run tauri build --no-bundle` |
| Web interface bundle | `pnpm run build` (output `dist/`) |
| Web server | `cargo build --release --manifest-path src-tauri/Cargo.toml --no-default-features --features web --bin iris-web` |
| Rust tests (default features) | `cargo test --manifest-path src-tauri/Cargo.toml` |
| Web server HTTP test | `cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features --features web --lib --bin iris-web` |
| Frontend tests | `pnpm run test` |
| Bridge tests | `python -m pytest plugins/iris-gateway-bridge/tests` |

What the tests cover:

- `src/lib/transport.test.ts`: runtime detection, `invokeCommand` over `POST /api/cmd/{name}` and its error surfacing, one shared `EventSource` closed with the last listener, and the reconnect notice firing only after a drop.
- `src/lib/transportResume.test.ts`: replacement after background time, a short glance kept, the silent-stream watchdog, hidden pages left alone, `online`, `resume` with a stale stream, and teardown.
- `web_server.rs`: `static_cache_control` (all builds); `health_and_bootstrap_work_over_http` starts the router on a loopback port and checks `/api/health`, `get_app_bootstrap` and the 404 for an unknown command, but only without the `desktop` feature, so the default `cargo test` skips it.
- `gateway.rs`: a scripted local gateway covers the session, run, control and SSE paths, including `Last-Event-ID` replay and profile prefixes.
- `session_link/tests.rs`: a scripted gateway on a loopback WebSocket covers the session connection (see its section).
- `secrets.rs`: the memory and file stores, and `env:` references.
- `plugins/iris-gateway-bridge/tests/test_bridge.py`: session field enrichment, `cwd` persistence by handler name and by route table, blank `cwd` ignored, async or unusable store getters skipped. One test file per route module covers that module's routes.

## Known gaps

- `iris-web` has no authentication, CSRF protection or `Origin` check (see [Security notes](#security-notes)).
- `approvals.py` serves its routes without a check when the gateway adapter lacks `_check_auth`; do not rely on this fallback for access control. Its tests cover a denied check but not a missing one.
- `SseParser` decodes each network chunk with `from_utf8_lossy`, so a multi-byte character split across two chunks becomes `U+FFFD` in streamed text.
- A browser client that lags more than 256 events loses them without being told; only a stream drop triggers recovery.
- `dispatch_command` duplicates the desktop command list by hand; nothing checks that the two stay in step.
- The session connection is opened by running the `hermes` command, so it exists only for gateways on the computer Iris runs on; remote gateways keep the HTTP API and its rule that the client owns every next turn.
- The `cors` feature of `tower-http` is enabled but unused.
- `secrets.json` is plain text and, on Windows, readable by anything that can read the config folder.
- `run_id` and other path segments are interpolated into gateway URLs without escaping; ids come from the gateway, so this is safe only as long as they stay URL-safe.
