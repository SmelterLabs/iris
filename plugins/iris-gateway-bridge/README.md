# iris-gateway-bridge

Optional companion plugin for **Hermes Agent** gateways (`:8642`). It gives Iris what the stock API server does not expose (each session's project folder, live context figures, turns started by other clients, approvals from any caller, remote files and folders, uploads, provider sign-in) without patching Hermes core. Iris works without it and tells you what each missing route costs.

## Why It Exists

Hermes's SQLite `sessions` table already stores each session's working directory (`cwd`), `git_branch`, `git_repo_root`, `billing_provider`, and `last_activity_at`, but stock `:8642` has two gaps:
1. `GET /api/sessions` omits those columns from its JSON payload.
2. `POST /api/sessions` ignores any `cwd` supplied in the request body, leaving newly created API sessions with `cwd = NULL` until a terminal tool runs.

Installing this plugin surfaces those fields on read and persists an optional `cwd` on `POST /api/sessions`, without maintaining a Hermes core fork. The other routes below grew from the same rule: when Iris needs something only the gateway host knows, it is served here, read-only wherever possible, behind the gateway's own API key.

## Installation

Install it on every gateway host whose agents you use from Iris. HTTP routes mounted on the root gateway also serve `/p/<profile>`, while native WebSocket `plugin-rpc-v1` methods load from each named profile's own plugins directory (`<HERMES_HOME>/profiles/<name>/plugins/iris-gateway-bridge`) and `config.yaml`.

1. Copy or link this directory to `<HERMES_HOME>/plugins/iris-gateway-bridge` on the gateway host (the default Hermes home is `~/.hermes`), and to `<HERMES_HOME>/profiles/<name>/plugins/iris-gateway-bridge` for any named profiles.
2. Enable it: `hermes plugins enable iris-gateway-bridge` (and `hermes -p <name> plugins enable iris-gateway-bridge` for named profiles), or add `iris-gateway-bridge` to `plugins.enabled` in each profile's `config.yaml`. Hermes finds user plugins on its own but loads none until they are enabled.
3. Restart the gateway: `hermes gateway restart`.

For a gateway on the same computer as an Iris checkout, Iris checks the root Hermes home and every non-disabled named profile under `<HERMES_HOME>/profiles/`. When files differ or a profile is missing or hasn't enabled the bridge yet, Iris offers **Sync & Restart Gateway**, which copies the top-level files (never `tests/`), removes leftover top-level `.py` files deleted from the checkout, adds `iris-gateway-bridge` to `plugins.enabled` when unlisted (respecting `plugins.disabled`), and restarts the gateway. Packaged desktop builds bundle the runtime plugin files and offer one-click **Install bridge** without altering `delegation.backend`; routine **Sync & Restart Gateway** and drift detection remain checkout-only (requiring an existing root plugin or explicit `hermesHome`; root enablement alone is not a drift signal).

Sync keeps the root plugin files current even if the root disables the bridge. It skips disabled named profiles and never creates a missing `config.yaml`. Neither local **Install bridge** nor **Sync & Restart Gateway** alters `delegation.backend` in `config.yaml`, preserving any unset or explicit choice. Use **Settings → Agents → \<agent\> → Models → Advanced** (or the inline **Enable `@model` routing** prompt in chat) to opt a profile into `iris_models` or switch routing backends explicitly.

The plugin needs nothing beyond Hermes itself. It is a standard directory plugin (`plugin.yaml` plus `register(ctx)` in `__init__.py`); `plugin.yaml` carries its version.

## Without the Plugin

Iris works without this plugin installed. On a native gateway connection (local or remote HTTPS), Iris still gets live approvals for live sessions, context and prompt-cache figures, running-session status, provider sign-in, and read-only account-pool visibility directly from Hermes; without the plugin, project-folder persistence, remote folder and file browsing, Artifacts/Files/Changes on remote hosts, streamed remote uploads and inline media, **Regenerate title** and naming-model choice, cron/messaging approvals, account-pool edits, fallback/sub-agent/tool-route config sync, background task inspection, and pre-restart background task capture are unavailable. On the older HTTP API, Iris additionally falls back to each agent's configured `defaultProject` (marking folderless sessions as inferred) or `Unassigned`, shows a dash for context usage and cache expiry (while still measuring tokens per second), omits approvals of turns Iris did not start, omits Hermes update notices, shows provider connection status and host sign-in commands only, and shows connected providers only in the **Accounts** menu.

## How It Attaches to the Gateway

- **No fork.** At load time the plugin wraps two session helpers of the API server and the adapter's route table (`_http_route_table`). Each new route is a `(method, path, handler)` row appended to that table; the gateway registers every row at the root and under `/p/<profile>`, so all routes below also exist as `/p/<profile>/api/iris/...` and act on that profile.
- **Additive.** A route whose method and path the gateway already serves is not added, so a future Hermes route of the same name wins.
- **Idempotent.** Every wrapper marks itself; loading the plugin twice changes nothing.
- **Degrades per module.** Each group of routes is installed on its own. If a Hermes version renames an internal the plugin relies on, that group logs `iris-gateway-bridge: ... unavailable` and is skipped while the rest keeps working; Iris sees a 404 for the missing routes and falls back.
- **Authentication.** Every route calls the gateway's own API-key check, so it accepts exactly the key the rest of `:8642` accepts, and refuses with 503 when the gateway offers no such check.
- **Answers.** Most routes include `"bridge": { "version": 1 }` and report errors as `{ "error": { "message", "type": "iris_bridge_error", "code" } }`. The `type` is how Iris tells a real "not found" from a gateway without the route. Starting in `0.14.0`, `GET /api/iris/approvals` and WS `plugin.iris-gateway-bridge.approvals` include `"bridge": { "version": 1, "plugin_version": "<version>", "fingerprint": "<sha256>" }` (`bridge_info.py`), capturing the `plugin.yaml` version and a line-ending-insensitive SHA-256 digest of the plugin's top-level `.py` files when the plugin loads so Iris can detect outdated copies on any host or named profile. The account pool routes report `bridge_api_version: 1` instead; the account pool and approval routes send errors without `type`.

## Route Index

All routes also exist under `/p/<profile>`.

| Method and path | Section |
|---|---|
| `GET /api/sessions/{id}/messages` (revision header), `POST /api/iris/sessions/{id}/fork-through` | [Message forks](#message-forks) |
| `GET /api/sessions` (added fields), `POST /api/sessions` (`cwd`) | [Session Fields](#session-fields) |
| `GET /api/iris/providers/auth`, `POST /api/iris/providers/{id}/login`, `GET` / `DELETE /api/iris/providers/{id}/login/{session}`, `PUT /api/iris/providers/{id}/api-key` | [Provider Sign-in Routes](#provider-sign-in-routes) |
| `GET /api/iris/auth/pool`, `POST /api/iris/auth/pool/{provider}/priority`, `/reset`, `/label`, `/order` | [Account Pool Routes](#account-pool-routes) |
| `GET /api/iris/approvals`, `POST /api/iris/approvals/respond` | [Approval Routes](#approval-routes) |
| `GET /api/iris/sessions/running` | [Running Sessions Route](#running-sessions-route) |
| `GET /api/iris/sessions/{id}/metrics` | [Session Metrics Route](#session-metrics-route) |
| `GET /api/iris/system/gpu` | [GPU Status Route](#gpu-status-route) |
| `GET /api/iris/hermes-update` | [Hermes Update Route](#hermes-update-route) |
| `GET /api/iris/fs/dirs` | [Folder Listing Route](#folder-listing-route) |
| `GET /api/iris/fs/tree`, `GET /api/iris/fs/git-status` | [File Tree Routes](#file-tree-routes) |
| `GET /api/iris/fs/read` | [File Preview Route](#file-preview-route) |
| `GET /api/iris/git/changes`, `GET /api/iris/git/diff` | [Git Changes Routes](#git-changes-routes) |
| `GET` / `POST /api/iris/titles` | [Session Titles Route](#session-titles-route) |
| `GET /api/iris/attachments/capabilities`, `PUT` / `DELETE /api/iris/attachments/uploads`, `GET /api/iris/fs/files`, `GET /api/iris/models/vision`, `GET /api/iris/media` | [Attachment Routes](#attachment-routes) |
| `GET` / `PUT /api/iris/model/fallback`, `GET /api/iris/sessions/{id}/model-events` | [Fallback Model Chain Routes](#fallback-model-chain-routes) |
| `GET` / `PUT /api/iris/delegation/defaults` | [Sub-agent Default Model Routes](#sub-agent-default-model-routes) |
| `GET` / `PUT /api/iris/model/tool-routes` | [Tool Route Configuration Routes (`computer_use`)](#tool-route-configuration-routes-computer_use) |
| `POST /api/iris/model/custom-endpoints` | [Custom endpoint management](#custom-endpoint-management) |
| `GET /api/iris/sessions/search` | [Session Search Route](#session-search-route) |
| `GET` / `POST /api/iris/bridge/update`, `POST /api/iris/bridge/update/interrupt`, `/cancel` | [Bridge Self-Update Routes](#bridge-self-update-routes) |

## Session Fields

- Session rows and single-session answers gain `cwd`, `git_branch`, `git_repo_root`, `billing_provider`, `last_activity_at` and `title_source` (`derived`, `llm` or `user`) when the stored session has them.
- `POST /api/sessions` accepts an optional `cwd`. After the gateway creates the session, the trimmed folder is written to the session store, whatever the gateway's create handler is called. Writes made directly to the table only fill a session whose `cwd` is still empty.
- The created session in the answer carries `cwd` only when it was actually stored. A client that does not see it can keep its own record of the folder until the gateway reports one.

## Message forks

The **Fork from here** button uses an optional extension for Hermes gateways with the SQLite conversation store, transaction writer, message cloning and turn guards. Both routes use the selected profile’s bearer and store, including on `/p/<profile>`. There is no fallback to a default database.

1. Send `X-Iris-Fork-Revision: 1` with `GET /api/sessions/{id}/messages`. The bridge captures the active row count, maximum id and transcript revision before the page read. The response header of the same name holds a digest bound to the profile and session. Missing support leaves normal message reads intact. A value of `lineage` indicates that the transcript spans multiple sessions and the operation is unavailable.
2. Send `POST /api/iris/sessions/{id}/fork-through` with JSON fields `message_id` (positive saved integer id), `revision` (the 64-character digest) and `request_id` (32 random lowercase hexadecimal characters). Reuse the request id for an ambiguous retry. Success returns HTTP 201 with `session`, `through_message_id` and `revision`.

The bridge checks the routed session, active runs, leases and revision before copying active rows in persisted id order within one write transaction. The copy includes all earlier pages, keeps completed tool pairs and stops before any tool requests attached to the selected reply. It has a new API session id and a branch marker. The original stays open and unchanged. No prompts are submitted and no tools execute. Malformed requests, stale or ineligible rows, incomplete exchanges and unsupported stores fail without calling the whole-chat fork route.

`tests/test_message_forks.py` runs against synthetic SQLite data. When Hermes persistence is importable, it also creates a temporary Hermes store, forks past a page boundary and appends to the child.

## Provider Sign-in Routes

The plugin also adds routes under `/api/iris/providers` (and `/p/<profile>/api/iris/providers`) that let Iris show provider sign-in status and sign in from its Settings screen:

| Route | Purpose |
|---|---|
| `GET /api/iris/providers/auth` | Sign-in status per provider. Read-only. |
| `POST /api/iris/providers/{id}/login` | Start a device-code sign-in; returns the code and the verification link. |
| `GET` / `DELETE /api/iris/providers/{id}/login/{session}` | Poll or cancel that sign-in. |
| `PUT /api/iris/providers/{id}/api-key` | Store an API key in the Hermes environment file. |

- Every route requires the gateway's API key, checked by the gateway's own code.
- Nothing here implements a login. Status, device-code flows and key storage call Hermes's own helpers; if a helper is missing in your Hermes version, that capability is reported as unavailable and the rest keeps working.
- Responses never contain a token, a key, or a key preview. Tokens from a sign-in are saved by Hermes on the gateway host.
- A key can only be written to the variable Hermes's provider registry names for that provider.
- Sign-ins that Hermes marks as terminal-only are refused; Iris shows the command to run instead.

## Account Pool Routes

Hermes can keep several signed-in accounts per provider (its credential pool) and uses the one with the lowest priority number first. These routes let Iris list the accounts and choose which one is used, without a gateway restart.

| Route | Body | Purpose |
|---|---|---|
| `GET /api/iris/auth/pool` | | Every provider with pooled accounts, providers with more than one account first. |
| `POST /api/iris/auth/pool/{provider}/priority` | `{ "id" }` | Use this account first; the others keep their order behind it. |
| `POST /api/iris/auth/pool/{provider}/reset` | | Clear the cooldown and exhaustion status of every account of the provider. |
| `POST /api/iris/auth/pool/{provider}/label` | `{ "id", "label" }` | Rename an account (at most 120 characters). |
| `POST /api/iris/auth/pool/{provider}/order` | `{ "order": [ids] }` | Set the full order; ids not named keep their place after the named ones. |

Each answer is `{ "bridge_api_version": 1, ... }` with, per provider, `provider`, a display `name`, and `accounts`: `id`, `label`, `auth_type`, `priority`, `active` (the account used first), `status` (`ready`, `cooldown`, `exhausted` or `error`), a short `status_detail` and `request_count`.

- Every route requires the gateway's API key, checked by the gateway's own code, and refuses to answer if that check is missing.
- Reading and writing go through Hermes's own credential pool helpers. Without them the list answers `501` (`pool_unavailable`).
- Answers are rebuilt from display fields only: tokens, keys and raw error payloads are never returned. When an account's stored label is generic, the label shown is the email address read from the sign-in token's claims, if it has one.
- An unknown provider or account answers `404` (`not_found`).

## Approval Routes

Lets Iris act as one approval center for every turn that waits for a tool approval on the profile, whoever started it: Iris, another client, a scheduled job, another agent.

| Route | Purpose |
|---|---|
| `GET /api/iris/approvals` | `{ "bridge": { "version": 1, "plugin_version": "…", "fingerprint": "…" }, "approvals": [...] }`: each pending approval with `session_id`, `run_id` (when the API server knows the run), `request_id`, `execution_generation`, `tool`, `command`, `description`, `reason` and `choices` (default `once`, `session`, `deny`). |
| `POST /api/iris/approvals/respond` | Answer one: `{ "session_id", "request_id", "execution_generation": <integer>, "choice": "once" \| "session" \| "always" \| "deny" }`. Answers `{ "ok": true, ... }`. |

- The list comes from the profile's live session authority. A gateway without one lists nothing, and answering returns `503` (`authority_unavailable`).
- An answer is checked against what is still pending first: one that was already answered returns `409` (`approval_not_pending`). Other failures return `400` (`invalid_json`, `invalid_params`) or `409` (`attach_failed`, `approval_respond_failed`).
- Both routes require the gateway's API-key check and refuse with `503` (`auth_unavailable`) when the gateway offers no such check.

## Running Sessions Route

`GET /api/iris/sessions/running` (and `/p/<profile>/api/iris/sessions/running`) answers `{"bridge": {"version": 1}, "session_ids": [...]}`: the ids of the sessions the API server is running a turn in right now, oldest turn first. The stock session list has no "running" flag, so Iris can only tell that a session is working while it streams the turn itself; this route lets its sidebar show a turn that another client or another agent's message started.

- Only ids are served, never titles or message text, behind the gateway's own bearer check.
- A turn is counted from the moment the API server starts it until it returns, fails or is cancelled. A turn that never reports its end stops counting after six hours.
- Turns that do not run through the API server are not listed: a terminal or desktop chat on the same machine, a scheduled job, a messaging platform.

## GPU Status Route

`GET /api/iris/system/gpu` is a read-only, authenticated host-level route. The gateway reads NVIDIA telemetry through a persistent NVML library handle (re-initializing automatically on driver errors), falling back to the installed `nvidia-smi` utility with a two-second timeout when NVML is unavailable and caching empty probes for five minutes on hosts without supported GPUs, running the probe off its event loop. The response is `{"gpus": [...]}`, with one object per supported device containing `index`, `name`, `utilization` (percent), `memoryUsedBytes`, `memoryTotalBytes`, and `temperature` (degrees Celsius or null). A missing driver, unavailable utility or unsupported readings produce an empty list. The route accepts no device selection or executable input.

## Hermes Update Route

`GET /api/iris/hermes-update` (HTTP API) and WS `plugin.iris-gateway-bridge.hermes_update` (native session link) are read-only, authenticated host-level endpoints that report whether this gateway's Hermes is current or behind on **both** `stable` and `main`, using Hermes's own passive `check_for_updates` with isolated per-install, per-channel cache files under `<HERMES_HOME>/source-checks/` so neither channel overwrites the other's 24-hour cache or Hermes's default cache. Checks are skipped when `updates.check` is `false`. The response includes `"bridge": { "version": 1 }` (plus `plugin_version` and `fingerprint` on WS RPC), `current_version`, `active_channel`, `channels` (`stable` and `main`, each with `state` of `current` / `behind` / `ahead` / `unknown`, `behind`, and `version`), `update_command`, and backwards-compatible top-level `update_available`, `behind`, `source_version`, and `rollback_to`. When `stable` reports `rollback: true` (the installation is already newer than the latest stable release), `channels.stable` reports `state: "ahead"` and `behind: 0`. It never installs anything. A Hermes without an update check answers HTTP 404 with `code: "update_check_unavailable"` (or `supported: false` over WS RPC).

## Session Metrics Route

`GET /api/iris/sessions/{id}/metrics` (and `/p/<profile>/api/iris/sessions/{id}/metrics`) feeds the context ring in Iris's composer and the prompt-cache item of its status bar. The stock API server reports only a turn's token totals, when the turn ends; this route adds the figures Hermes already keeps on the agent that ran the turn:

| Field | Meaning |
|---|---|
| `context` | `used`: the prompt size the provider reported for the session's most recent model request (uncached input, cache reads and cache writes together); not a running total and not clamped to `max`. `max`: the context window Hermes resolved for the model that answered. `estimated`: `used` is Hermes's own estimate because the provider reported no usage. `max_defaulted`: no window is declared for the model and `max` is Hermes's default. `compressions`. `null` until a turn has run since the gateway started, and whenever either figure is unknown. |
| `cache.warm_until` | When the session's prompt cache goes cold, from Hermes's own prompt-cache clock (epoch seconds). `0` means the next request certainly rewrites the prompt. `null` means unknown: no cache was used, or the route publishes no lifetime. |
| `cache.tier`, `cache.confidence`, `cache.reason` | The lifetime the clock used and how sure it is. |
| `tokens` | Input, prompt, output, cache read, cache write, reasoning and total tokens, and the number of model calls. |
| `source` | `live` (a turn is running), `last_turn` (the last finished turn), `stored` (after a gateway restart: totals and the saved cache clock from the session store, no context size) or `none`. |
| `now` | The gateway's clock, so a client on another machine can turn `warm_until` into time left. |

- The route requires the gateway's API key, checked by the gateway's own code, and refuses to answer if that check is missing.
- Reading never changes a session and never calls a model. The plugin wraps the place where the gateway hands an agent a turn (the gateway's turn runner, and the API adapter's agent factory on builds that create an agent per request) to remember, per session, the agent that is running (by weak reference) and one small snapshot when its turn ends. It never keeps an agent alive and reads nothing from an agent between turns. At most 256 snapshots are kept in memory.
- Turns started from any route or platform of the gateway are covered, and any id a conversation has had across compressions answers with its newest figures.
- Every figure comes from Hermes's own helpers. If one is missing in your Hermes version, that part of the answer is `null` and the rest keeps working. Nothing is estimated and nothing defaults to zero.
- The answer contains numbers and short labels only: no prompt text, credential or endpoint address.

## Folder Listing Route

`GET /api/iris/fs/dirs` (and `/p/<profile>/api/iris/fs/dirs`) lets Iris offer a folder browser for a gateway on another computer, whose disk Iris cannot see.

| Query parameter | Meaning |
|---|---|
| `path` | Absolute folder to list. Empty means the home folder of the account the gateway runs as. |
| `hidden` | `1` to include hidden folders. Default `0`. |
| `entries` | `0` to check the folder without listing it. Default `1`. |

The answer names the folder, its parent, the path separator, the home folder, the top-level places to start from, its sub-folders (at most 2000, with `truncated` set when cut), and whether the folder is a git work tree and on which branch.

- The route requires the gateway's API key, checked by the gateway's own code.
- Folders only: files are never listed, opened or read, and a path that is a file is refused (`not_a_directory`). The one exception is `.git/HEAD`, read to report the branch; git itself is never run.
- A folder on a network share is opened only when `path` names the share itself. A link to one is listed by name, and asking for it answers 400 (`leads_away`).
- Read-only: nothing is created, changed or deleted.
- Only absolute paths are accepted. A missing folder answers 404 with `error.type` `iris_bridge_error`, which is how Iris tells it apart from a gateway without this route.

## File Tree Routes

`GET /api/iris/fs/tree` and `GET /api/iris/fs/git-status` (also under `/p/<profile>`) let the Files tab of Iris show the file tree of a session whose project folder is on a gateway on another computer.

| Route | Answer |
|---|---|
| `GET /api/iris/fs/tree?path=<absolute folder>` | The files and folders directly inside the folder: `name`, `path`, `kind` (`file` or `folder`), `size` and `hidden` for each, folders first and each group by name, at most 2000 with `truncated` set when cut. One level only; Iris asks for a sub-folder when it is expanded. |
| `GET /api/iris/fs/git-status?path=<absolute folder>` | `status` (`ok`, `not_a_repo`, `unavailable` or `error`) and the changed files below the folder: `path` relative to it, `status` (`modified`, `added`, `untracked` or `deleted`) and `dir` (true for an untracked folder), at most 5000. |

- Both routes require the gateway's API key, checked by the gateway's own code.
- Read-only: names, kinds and sizes are listed, and no file is opened, created, changed or deleted.
- Only absolute paths are accepted (`~` is expanded); network (UNC) paths, and [links that lead to one](#links-that-lead-to-another-computer), answer 400. A missing folder answers 404 with `error.type` `iris_bridge_error`, which is how Iris tells it apart from a gateway without these routes.
- Every check is made on the resolved path, so a link cannot lead into a refused folder. Anything inside `.ssh`, `.aws`, `.gnupg`, `.kube` or `.docker` answers 403.
- `hidden` is true for `.git`, `node_modules`, `target` and `__pycache__` and for entries with the Windows hidden or system attribute. They are still listed; Iris decides whether to show them.
- Git status runs `git status --porcelain=v1 -z --untracked-files=normal` in the folder, with a 10 second limit. It writes nothing to the repository and runs no program that the repository names ([how](#how-git-is-run)). When git is not installed or does not answer in time, `status` is `unavailable`.

## File Preview Route

`GET /api/iris/fs/read` (and `/p/<profile>/api/iris/fs/read`) lets the Artifacts tab of Iris show a file that lives on a gateway on another computer.

| Query parameter | Meaning |
|---|---|
| `path` | The file to read: absolute, or relative to `base`. |
| `base` | Absolute folder a relative `path` is looked up in (the session's project folder). |
| `max` | Optional lower byte limit. It can lower the limit of the file's kind, never raise it. |
| `download` | `1` streams the file for the user to save, in any format and size (since 0.11.0). |

The answer is the file's raw bytes with its media type (`text/plain` for anything that is not an image or a PDF) and `X-Iris-File-Name` / `X-Iris-File-Size` headers.

- The route requires the gateway's API key, checked by the gateway's own code.
- Read-only, one file per request: nothing is listed, created, changed, deleted or run.
- Limits: 2 MB for text, 25 MB for web pages (`.html`, `.htm`; 2 MB before 0.11.0), images and PDF files, checked on the opened file and again while reading. A larger file answers 413 with the limit in `error.limit`.
- With `download=1` there is no size limit and no format is refused. The file is streamed from disk as `application/octet-stream` and answers byte ranges. The path rules below apply unchanged, except that archives, office documents and the like are not refused.
- Every check is made on the resolved path, so a link cannot lead to a refused file. The [files that are never shown](#files-that-are-never-shown) answer 403. The file is sent from the handle that was checked. A [link that leads to another computer](#links-that-lead-to-another-computer) answers 403. Network (UNC) paths and a relative path without an absolute `base` answer 400. Archives, executables, office documents, audio, video and fonts answer 415.
- A missing file answers 404 with `error.type` `iris_bridge_error`, which is how Iris tells it apart from a gateway without this route.


### Files that are never shown

The preview, download, media and diff routes refuse the same files ([`secret_files.py`](secret_files.py)). The rule is applied to the resolved path and again to the file that was opened:

- anything inside `.ssh`, `.aws`, `.gnupg`, `.kube` or `.docker`, and names that start with `.env`;
- private keys and key stores (`id_rsa`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.kdbx` and similar) and saved sign-ins (`.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, and those of common command line programs);
- anything inside a `.git` folder, and the system's process and secret folders;
- in a Hermes home and its profiles: credential folders, and settings, databases and other files that lie directly in the home. Documents, scripts, logs, pictures and recordings there are shown, and so are attachments, skills, memories and workspaces;
- the files in which Iris keeps gateway keys, paired devices and pairing codes.

### Links that lead to another computer

Windows signs in to a computer as soon as a path on it is opened. On a Windows host every route that looks into folders therefore reads the links on a path by their text first, and does not follow one that leads to a network share ([`local_links.py`](local_links.py)). Such a link is still listed, by its name and without a size. The same goes for the files of a git repository: if one of them leads away, git is not started and the folder counts as no repository. A mapped network drive keeps working.


## Git Changes Routes

`GET /api/iris/git/changes` and `GET /api/iris/git/diff` (and both under `/p/<profile>`) let the Changes tab of Iris list what a session changed in a git repository on a gateway on another computer, and show the diff of one file.

| Route | Query parameters | Answer |
|---|---|---|
| `/api/iris/git/changes` | `cwd`: the session's folder (absolute). | `status` (`ok`, `no_folder`, `not_repo` or `no_git`) and, when `ok`: `root`, `branch`, `porcelain` (the output of `git status --porcelain=v1 -z --untracked-files=all`), `numstat` (the output of `git diff --numstat -z` against the last commit), `untracked_lines` (line counts of untracked text files) and `truncated`. |
| `/api/iris/git/diff` | `root`: the repository root the first route named. `path`: a file below it. `old_path`: the earlier path of a renamed file. `untracked`: `1` for a file git does not track. | `status` (`ok`, `empty`, `too_large`, `missing`, `not_repo` or `no_git`) and, when `ok`, `diff`: the unified diff against the last commit. `empty` is a submodule in which only files changed; `message` says so. |

- Both routes require the gateway's API key, checked by the gateway's own code.
- Read-only: only `git rev-parse`, `symbolic-ref`, `config --list`, `hash-object`, `ls-files`, `status` and `diff` are run. Nothing is staged, committed, checked out or written to the repository.
- `path` and `old_path` must be relative paths below the root, without `..`; anything else answers 400. Git takes a path as a folder too and shows a renamed file with its old name, so every file in the diff is checked: one of the [files that are never shown](#files-that-are-never-shown) answers 403 for all of it.
- `untracked=1` shows a file as new only when git lists it as one. Any other file is compared with the last commit.
- Limits: 4 MB of status output, 2 MB and 500 files per diff, 30 seconds. A longer diff answers `too_large`.

### How git is run

A repository's own configuration can name programs that git starts while it only compares files: filters, hooks, a file-system monitor, the command that fetches a missing object. For both groups of routes, `git status` and `git diff` therefore never open it ([`sealed_git.py`](sealed_git.py)). They get a temporary git directory with a copy of the index and ignore rules and with the settings that name no program.

- Filters of the gateway account's own git configuration, such as Git LFS, keep working. Those of the repository do not run.
- Submodules are read in the same way and listed when anything inside them changed.
- A repository whose `core.worktree` names another folder is refused: a prepared project could have the files there listed and shown.
- Objects missing from a partial clone are not fetched.
- At most 512 MB is copied for one answer.
- git is started from an absolute folder of `PATH`, never from the folder the gateway runs in.
- Requests for the same folder are answered one after another, on threads of their own, so a repository in which git stalls does not hold up other routes.

## Session Titles Route

`/api/iris/titles` (and `/p/<profile>/api/iris/titles`) lets Iris name a session with a model without holding any provider credential.

| Route | Purpose |
|---|---|
| `GET /api/iris/titles` | Whether a title request can run on this gateway, and whether Hermes's own session naming is switched on. |
| `POST /api/iris/titles` | Name a conversation excerpt. Body: `messages` (`[{ "role": "user" \| "assistant", "text": "..." }]`, at most 6, 1200 characters each), optional `attachments` (file names), an optional `provider` and `model` pair, and an optional `avoid` title. |

The answer is `{ "title", "reason", "model", "provider", "usage": { "input", "output" } }`. `title` is `null`, with a `reason` (`empty`, `refusal`, `too_long`, `secret`), when the model's reply cannot be used as a title.

- The route requires the gateway's API key, checked by the gateway's own code.
- It is one stateless completion through Hermes's auxiliary client (task `title_generation`), so it uses the providers the gateway is signed in to. Without a `provider` and `model` pair, the gateway's own `auxiliary.title_generation` choice applies. When a `provider` and `model` pair is supplied, it is validated against the profile's configured model catalog (`400 invalid_model` when unknown or unconfigured; falls back to the gateway default if the catalog is unavailable).
- Per-profile concurrency and rate limits cap bursts on `POST /api/iris/titles` and return `429` (`rate_limited`) with a `Retry-After` header.
- It is not a turn: the request carries no session id, the plugin reads and writes no session, and nothing reaches a transcript. Iris stores the title it gets back through the ordinary `PATCH /api/sessions/{id}`.
- The excerpt is passed to the model as material to name, with instructions not to answer or follow it. The reply is cleaned (quotes, labels, markdown, emoji, trailing punctuation, length) and a reply that looks like a key, a token or an email address is refused.
- A request costs about 450 input tokens for the instructions plus the excerpt (at most about 900 more), and 10 to 25 output tokens. A provider that adds its own preamble adds that on top.

The plugin also adds `title_source` (`derived`, `llm` or `user`) to session rows, so Iris can tell a title Hermes cut from the first message from one a model or a person wrote.

## Attachment Routes

These routes (also under `/p/<profile>`) let Iris attach files to a message for an agent that runs on another computer: the file is copied to the gateway host and the agent is given its path there. They also deliver pictures, audio and video that a reply names on that host.

| Route | Purpose |
|---|---|
| `GET /api/iris/attachments/capabilities` | What this gateway offers: whether uploads are available, their size limit and whether pictures of a steer can be kept in the media cache (`uploads.pictures`), the file search, whether the vision lookup exists, inline media (`media`), and the host's path separator. |
| `PUT /api/iris/attachments/uploads?name=<file name>[&kind=picture]` | Store one file. The request body is the raw file. Answers `201` with the file's `path` on the host, its cleaned `name` and its `size`. With `kind=picture` (a picture sent with a steer of a running turn) the file must be a PNG, JPEG, GIF or WebP picture and is kept in `<HERMES_HOME>/cache/iris-pictures`, where Hermes's vision tool may read it even when the agent's commands run in a sandbox; otherwise `400 not_a_picture`. An older bridge ignores `kind` and keeps the picture with the other uploads. |
| `DELETE /api/iris/attachments/uploads?path=<absolute path>` | Remove a file stored by the route above (in either folder). Answers `{"deleted": true}`, or `false` when it was already gone. |
| `GET /api/iris/fs/files?root=<absolute folder>&q=<text>&limit=<n>&hidden=0\|1` | Files and folders under a project folder, for a file picker. |
| `POST /api/iris/fs/check` | Verify candidate file paths from a reply (`{"root": <folder \| null>, "paths": [...]}`) so only openable files render as clickable pills, resolving bare names across visible folders first and then non-secret dot-folders. |
| `GET /api/iris/models/vision?provider=<slug>&model=<id>` | Whether a model accepts images: `{"supports_vision": true \| false \| null}`. |
| `GET /api/iris/media?path=<absolute path>[&meta=1]` | One image, audio or video file on the host, streamed with its media type and `X-Iris-Media-Name` / `X-Iris-Media-Size` headers. With `meta=1`: `{ "kind", "name", "size", "mime" }` without reading the file. |

Uploads:

- Files are stored in `<HERMES_HOME>/attachments` (the profile's home under `/p/<profile>`) as `iris_<random>_<name>`. Only the last segment of the caller's name is used, without control characters or `\ / : * ? " < > |`, cut to 120 characters. The name never selects a folder.
- A file may be up to 256 MB (`too_large`, 413, above that). An empty body is refused (`empty_upload`), as is a missing name (`invalid_name`). Each upload folder is capped at 1 GiB total and 500 files. When space is needed, the oldest finished uploads are removed first, sparing any from the last 5 minutes; only when that is not enough is the upload refused (`storage_quota_exceeded`, 507), and per-client upload concurrency and rate limits return `429` (`rate_limited`).
- The body is read as a stream into a temporary file that is renamed when complete, so a large file is not held in memory and an interrupted upload leaves nothing behind.
- The gateway refuses a request that declares more than 10 MB in `Content-Length`. Send larger files with chunked transfer encoding, as Iris does.
- Only a file directly inside the upload folder whose name starts with `iris_` can be deleted; any other path is refused (`not_an_upload`).
- Each upload removes `iris_*` files older than 14 days from the folder it writes to. They can go sooner when the folder reaches its limit, so keep your own copy of anything you need later.
- A picture sent with a steer (`kind=picture`) is stored in `<HERMES_HOME>/cache/iris-pictures` under the same naming rules, and only when its name and first bytes are those of a PNG, JPEG, GIF or WebP picture (the first 12 bytes are gathered across chunks before they are checked). Redeploy this plugin to a gateway whose agents run in a sandbox: an older copy keeps such pictures in `attachments`, which the vision tool there cannot read.

File search:

- `root` must be an absolute path of an existing folder (`path_not_absolute`, `folder_not_found`, `not_a_directory`, `permission_denied`, `invalid_path`).
- Each entry has `path` (relative to `root`, with forward slashes), `name`, `kind` (`file` or `folder`) and `size` (bytes; `null` for folders). The answer also carries `root`, `separator`, `truncated` and `scanned`.
- `q` is split into words; an entry matches when every word occurs in its path, ignoring case. Matches whose name contains every word come first, then shallower and shorter paths. Without `q`, entries come shallowest first, folders before files.
- `limit` is 1 to 500 (default 200). At most 20000 entries and 12 folder levels are examined; `truncated` is `true` when any of these limits cut the answer.
- Dependency, build and tool folders are skipped: `.git`, `node_modules`, `target`, `dist`, `build`, `out`, `.venv`, `venv`, `env`, `__pycache__`, `.next`, `.nuxt`, `.svelte-kit`, `.cache`, `.idea`, `.vscode`, `.gradle`, `.mypy_cache`, `.pytest_cache`, `.tox`, `coverage` and `vendor/bundle`. Hidden files and folders are skipped unless `hidden=1`.
- Names and sizes only: no file is opened or read, and linked folders are named but never entered.

Reply file check (`POST /api/iris/fs/check`):

- Takes up to 100 candidate paths (body capped at 64 KB) and an optional `root` folder. Returns `{"bridge": {"version": 1}, "results": [...]}` in the same order, with each entry `found` (`path`), `ambiguous` (`paths`, up to 8), `missing`, or `unknown` (when the bounded scan stopped early).
- Direct paths check `SecretRule` and links that lead away, and confirm a regular file exists. Bare names check the root first, then visible folders, then normal dot-folders (such as `.claude/` or `.github/`) only for names with no visible match, picking the unique shallowest match and refusing `.git`, build/dependency folders, and all secret paths.

Vision lookup:

- The answer comes from Hermes's own model capability lookup and configuration. `null` means unknown: the helper is missing in your Hermes version, the lookup failed, or the provider or model was left blank. Nothing is guessed.

Inline media:

- Only absolute paths are accepted (`~` is expanded), and every check is made on the resolved path. The [files that are never shown](#files-that-are-never-shown) answer 403 (`path_denied`).
- Only image (`png`, `jpg`, `gif`, `webp`, `bmp`, `avif`, `ico`, `svg`), audio (`mp3`, `wav`, `ogg`, `opus`, `m4a`, `aac`, `flac`) and video (`mp4`, `mov`, `webm`, `mkv`, `m4v`, `ogv`) files are served; anything else answers 415. Whole-file requests and images are limited to 25 MB (413 above it).
- Audio and video support one authenticated byte range without that cap. Read `rangeVersion` from `meta=1`, pass it as `version` on each seek and send `Range: bytes=start-end`, `bytes=start-` or `bytes=-length`. A changed file returns 412. Success returns 206 with `Accept-Ranges: bytes`, `Content-Length` and `Content-Range: bytes start-end/size`. Invalid or multiple ranges return 416 with `Content-Range: bytes */size`.
- The path is not limited to a project folder: any readable file of those types that is not refused can be fetched by a caller holding the gateway's API key.
- Answers are marked `Cache-Control: private, max-age=300`.

Every route requires the gateway's API key, checked by the gateway's own code, and refuses to answer if that check is missing. Error answers never quote host paths the caller did not send.

## Fallback Model Chain Routes

Hermes keeps an ordered list of fallback models per profile (`fallback_providers` in the profile's `config.yaml`) and moves along it by itself when the model in use cannot answer. The stock API server has no route for that list and does not report a switch. These routes let Iris show and set the list in **Settings → Models** (and per agent under **Settings → Agents**), and tell the user in the chat when a turn ran on another model:

| Route | Purpose |
|---|---|
| `GET /api/iris/model/fallback` | The profile's fallback chain, in order: `{ "chain": [{ "provider", "model" }] }`. |
| `PUT /api/iris/model/fallback` | Replace the chain with `{ "chain": [...] }`. An empty list turns fallback off. |
| `GET /api/iris/sessions/{id}/model-events` | The switches recorded for one session: fallback switches (`kind: "fallback"`) and temporary tool-route transitions (`kind: "routed"` with `route`, `action`, `effort`, and `reason`). |

All three also exist under `/p/<profile>` and act on that profile.

- The chain is saved with Hermes's own `save_config`, in the form `hermes fallback` gives it. If your Hermes version lacks what this needs, `PUT` answers `501` and reading keeps working.
- Only `provider` and `model` are returned. An entry that carries more (a base URL, the name of a key variable) keeps it on the gateway; replacing the chain keeps those keys for entries that stay. [Environment references](#environment-references-in-model-settings) are listed as written, and a new one is refused with HTTP `400`.
- Hermes reads the chain when it prepares a run, so a new chain applies to the next turn without a gateway restart. It belongs to the profile, so every client of that profile uses it, and so do its cron jobs that name no model.
- Switches are recorded by listening to the agent's own status notices; the listener Hermes already installed still runs. The record is kept in memory (the last 20 per session, for the most recently active sessions) and is empty after a gateway restart.
- The plugin never retries a turn and never changes which model a turn runs on; Hermes does the switching.

## Sub-agent Default Model Routes

Hermes reads `delegation.provider`, `delegation.model`, and `delegation.reasoning_effort` from each profile's `config.yaml` when spawning sub-agents. `delegation_defaults.py` exposes those three keys over both Legacy HTTP (including `/p/<profile>`) and Native WS `plugin-rpc-v1`:

| Route | Purpose |
|---|---|
| `GET /api/iris/delegation/defaults` | Return `{ "api_version": 1, "provider", "model", "reasoning_effort", "writable", "custom_endpoint" }`. |
| `PUT /api/iris/delegation/defaults` | Update `delegation.provider`, `delegation.model`, and `delegation.reasoning_effort`. Either both `provider` and `model` are valid non-empty IDs, or both are `null`/empty to inherit the parent agent's model. |

- Whenever a configured `delegation.provider` changes or is cleared back to inherit, stale `delegation.base_url`, `delegation.api_mode`, and `delegation.api_key` keys are removed so spawned sub-agents never 404 against the previous provider's endpoint.
- Profiles configured with a custom endpoint (`delegation.model` or `delegation.base_url` without `delegation.provider`) report `custom_endpoint: true` so Iris treats them as configured directly on the host rather than inheriting global defaults, and writes with `provider: null` leave their `model`, `base_url`, `api_mode`, and `api_key` intact.
- All untouched `delegation` keys (`backend`, `backends`, `fallback_providers`, `max_concurrent_children`, etc.) are preserved, and secrets or endpoint URLs are never returned. [Environment references](#environment-references-in-model-settings) are listed as written, and a new one is refused with HTTP `400`.
- Managed or read-only configurations (including `hermes_cli.config.is_managed()`) report `writable: false` and refuse writes with HTTP `409`.

## Tool Route Configuration Routes (`computer_use`)

`tool_routes` in a profile's `config.yaml` switches to another model for part of a turn, during matching tool loops. It needs a Hermes build with `agent.tool_turn_route`, which no released Hermes version includes yet. `tool_routes.py` exposes profile-scoped config sync for the `name: computer_use` entry and read-only toolset/MCP scope discovery over both Legacy HTTP (including `/p/<profile>`) and Native WS `plugin-rpc-v1`:

| Route | Purpose |
|---|---|
| `GET /api/iris/model/tool-routes` | Return `{ "api_version": 1, "supported", "writable", "computer_use", "available_scopes": { "toolsets", "mcp_servers" } }`. |
| `PUT /api/iris/model/tool-routes` | Update or remove only the `name: computer_use` entry under `tool_routes` using `{ "computer_use": {...} \| null }`. |

- Hermes builds without `agent.tool_turn_route` report `supported: false`, and Iris then hides the setting.
- Writing updates only the `name: computer_use` entry in `tool_routes` and leaves any other user-defined `tool_routes` entries untouched. [Environment references](#environment-references-in-model-settings) are listed as written, and a new one is refused with HTTP `400`.
- Scope discovery delegates to `hermes_cli.inventory.list_tool_route_scopes()` when available and degrades cleanly to safe read-only discovery with names and enabled flags only; credentials, endpoint URLs, commands, environment variables, and MCP headers are never returned.
- Managed or read-only configurations report `writable: false` and refuse writes with HTTP `409`.

## Environment references in model settings

Hermes replaces `${NAME}` in its configuration by the environment variable of that name, which can be a key. The fallback chain, sub-agent default, `computer_use` and custom endpoint routes therefore share these rules, over HTTP and native RPC:

- Only the host's owner adds a reference, in the Hermes configuration. A provider, model, toolset, MCP server or tool name with a new one is refused; one that the same field already holds can be sent back.
- Answers show the reference as written, never its value. Settings that are not names (on/off, effort, counts) show their value.
- A plain name that a stored reference stands for keeps that reference, with the endpoint and key settings beside it. The answer to that change repeats the name as it was sent.
- Other settings, and entries that move or stay, are saved as written, so a key kept in a variable does not end up in `config.yaml`.
- While the configuration cannot be read (for example broken YAML), these routes report an error without quoting it and change nothing.

## Native Gateway RPCs (`plugin-rpc-v1`)

Starting in `0.9.0`, `plugin_rpc.py` also registers companion JSON-RPC methods over Hermes's native WebSocket (`ctx.register_rpc`, failing open on older Hermes builds without `plugin-rpc-v1`) so local native Iris clients never need `:8642` even for bridge-only features:

| Method | Purpose |
|---|---|
| `plugin.iris-gateway-bridge.approvals` | Gateway-wide pending approvals across all active sessions and runs, plus `"bridge": { "version": 1, "plugin_version", "fingerprint", "self_update", "update_state"? }` for that profile's loaded plugin copy. |
| `plugin.iris-gateway-bridge.bridge_update_status` / `bridge_update_start` / `bridge_update_interrupt` / `bridge_update_cancel` | Inspect durable self-update state, start a verified self-update (`channel`, optional `interrupt`), interrupt a waiting update, or cancel a waiting update before files are swapped. |
| `plugin.iris-gateway-bridge.approval_respond` | Respond to a pending approval (`session_id`, `request_id`, `execution_generation`, `choice`). |
| `plugin.iris-gateway-bridge.model_fallback_get` / `_set` | Read or replace the profile's fallback model chain. |
| `plugin.iris-gateway-bridge.delegation_defaults_get` / `_set` | Read or update the profile's sub-agent default model and reasoning effort (`delegation.provider`, `delegation.model`, `delegation.reasoning_effort`). |
| `plugin.iris-gateway-bridge.tool_routes_get` / `_set` | Read or update the profile's `computer_use` entry in `tool_routes` and discover available toolsets and MCP servers. |
| `plugin.iris-gateway-bridge.custom_endpoints` | List, save, delete, discover, or probe custom OpenAI-compatible endpoints (`list`, `save`, `delete`, `discover`, `status`). |
| `plugin.iris-gateway-bridge.account_pool_list` / `_priority` / `_reset` / `_label` / `_order` | List or edit pooled provider accounts. |
| `plugin.iris-gateway-bridge.title_capabilities` / `title_generate` | Query custom title generation capabilities or generate a session title. |
| `plugin.iris-gateway-bridge.session_search` | Read-only FTS5 session search against the profile's `state.db`. |
| `plugin.iris-gateway-bridge.subagents_list` | The sub-agents a session delegated to, from the profile's stored sessions. |
| `plugin.iris-gateway-bridge.subagent_continue` | Continue a finished sub-agent on its existing conversation (`session_id`, `subagent_id`, `text`) using Hermes's `agent.subagents.continuation.continue_subagent` with `background=True`, returning `{ "status": "dispatched" \| "rejected" \| "unsupported", "subagent_id", "text", "delegation_id"?, "reason"? }`. |
| `plugin.iris-gateway-bridge.background_processes_list` / `background_process_log` / `background_process_control` | List, read and stop or pause the profile's background processes. See [Background processes](#background-processes). |
| `plugin.iris-gateway-bridge.hermes_update` | Report Hermes update status on both `stable` and `main` channels using isolated per-channel passive caches (returns `supported: false` when Hermes lacks an update check). |

### Background processes

`background_processes.py` reads the registry in which Hermes tracks every `terminal(background=true)` spawn, so Iris can show long-running commands and stop them without asking the agent.

| Method | Parameters | Answer |
|---|---|---|
| `background_processes_list` | `session_id` (optional: only that conversation), `include_exited` (default `true`) | `{ "supported", "capabilities": { "stop", "pause", "log" }, "processes": [...], "truncated" }`, running processes first. |
| `background_process_log` | `id`, `tail_lines` (default 200, at most 2000), `max_bytes` (default 65536, 1024 to 262144), `since` (optional cursor) | `{ "found", "status", "exit_code", "output", "cursor", "reset", "truncated", "process" }` |
| `background_process_control` | `id`, `action`: `stop`, `pause` or `resume` | `{ "found", "ok", "action", "status", "code", "message", "process" }` |

Each process carries `id`, `command`, `label` (the command's first line, shortened), `session_id`, `session_key`, `cwd`, `status` (`running`, `paused`, `exited` or `killed`), `started_at` and `exited_at` (seconds since the epoch), `elapsed_secs`, `pid`, `exit_code`, `completion_reason`, `detached`, `command_redacted` (secret redaction changed `command`, so it is not the exact command line), `persist_on_release` (the job was started to outlive the agent's turn), `last_output_line`, and `can_stop`, `can_pause`, `can_resume`.

- **Looking does not change the agent's turn.** Hermes cancels the notice an agent gets about a finished process once its output has been read through Hermes's own process tool. These methods read the output buffer directly, so opening a log in Iris never does that.
- **Log paging.** Without `since` the answer is the tail. Pass the `cursor` of the last answer as `since` to get only what was written after it. When that point is no longer in Hermes's rolling buffer (it keeps the last 200,000 characters) the answer is the tail again with `reset: true`. `truncated` says earlier output exists that was not returned. That also holds for an answer to `since`: when more was written since the cursor than `max_bytes` allows, the answer is only the end of it with `truncated: true` and `reset: false`, and Iris marks the gap in the output it shows. Output is stripped of terminal colour codes and passed through Hermes's secret redaction, as is the command.
- **Stop** uses Hermes's own kill (the whole process tree, with its guard against a reused PID). The agent still gets its completion notice, so it learns that the process was stopped. `ok` is `true` with `code: "stopped"`, or `"already_exited"` when there was nothing left to stop. When some of the tree survives, `ok` is `false` with `code: "stop_failed"` and the process stays listed as running. A paused process is woken before it is stopped, so after a failed stop it is listed as running, not paused.
- **Pause and resume** are best effort, because Hermes has no pause of its own. The plugin suspends the process and its children through `psutil`, which a gateway normally has installed. They are offered (`can_pause`, `can_resume`) only for a process on the gateway's own machine that Hermes still holds: not for one in a container or remote sandbox, and not when `psutil` is missing. Everywhere else the answer is `ok: false`, `code: "unsupported"`. Which processes are paused is kept in memory: after a gateway restart a suspended process is listed as running, and **Pause** followed by **Resume** wakes it. A paused process is woken before it is stopped.
- **Profile scope.** A gateway that serves several profiles keeps one registry for all of them. A process is listed, read or controlled only when the session that started it is live in the calling profile or stored in that profile's `state.db`; any other id answers `not_found`. A gateway that serves a single profile shows everything in its registry.
- **Ids are exact.** A shortened id answers `not_found`, so a control call can only act on the process it names.
- **Degrading.** On a Hermes version without the registry, the list answers `{ "supported": false, "reason": "process_registry_unavailable", "processes": [] }` and the other two answer `supported: false`. A process that has exited and been forgotten (Hermes keeps finished ones for about 30 minutes) answers `found: false`, `status: "not_found"`. Only a malformed request (no `id`, an unknown `action`) is an error.
- **How Iris uses them.** The Agents tab of the workspace rail lists the processes of the open session (`session_id`) or of every configured agent, reads a log tail when the user opens **Output** and follows it with `since`, and sends `pause`, `resume` and `stop` (the last after a confirmation). Before Iris restarts a local gateway it lists the processes still running and lets the user stop them first.
- **Without these methods.** A gateway with no plugin, or with one older than these methods, answers "method not found"; Iris reads that as `bridge_missing` and shows a notice in place of the list. A host connected over the HTTP API instead of the session connection cannot be asked at all (`legacy_http_api`). In both cases nothing else in Iris is affected, and a restart goes ahead without the task list.

When a local gateway has not yet synced `0.9.0`, Iris falls back to native WS `approval.pending`, WS `llm.oneshot` for title generation, and `native-http GET /api/credentials/pool` for read-only account pool display.

## Custom endpoint management

`POST /api/iris/model/custom-endpoints` and native `plugin.iris-gateway-bridge.custom_endpoints` share the same profile-scoped operation. The action is `list`, `save` (optional existing `id`, `name`, `api_url`, `model`), `delete` (existing `id`), `discover` (`api_url`) or `status` (saved endpoint `ids`). List and mutation replies contain `writable` and the allow-listed `endpoints`; loopback entries of the profile's named `providers` mapping are included with `read_only: true` and cannot be saved or deleted. Discovery returns `models`; status returns the selected endpoints with their discovered models. Both transports require the gateway's authorization. The bridge uses Hermes's `custom_providers` configuration, makes no changes to credentials and issues no model lifecycle commands.

Probes use the gateway's network perspective, access only HTTP(S) model lists without credentials, and refuse redirects and unsupported destination addresses. A missing model or failed probe can be handled by saving the exact model ID manually. A model ID cannot add an environment reference; see [Environment references](#environment-references-in-model-settings).

## Session Search Route

`GET /api/iris/sessions/search` (and native WS `plugin.iris-gateway-bridge.session_search`) runs read-only full-text search against the active profile's `state.db` (`?mode=ro`, `PRAGMA query_only = ON`) behind the gateway's bearer check. Instead of scanning every matching posting for global BM25 `rank`, it streams `(m.id, m.session_id)` in native `messages_fts.rowid DESC` order, stops as soon as `limit` distinct compression lineages are found, and fetches session metadata and FTS5 `>>>...<<<` snippets in batched `WHERE id IN (...)` queries.

- Query parameters match stock `/api/sessions/search`: `q`, `limit` (default `30`, max `100`), `source`, `sources`, and `exclude_sources`.
- Multi-word unquoted queries search exact adjacent phrases first (`exact: true`) and then exact words (`exact: false`), with bounded prefix backfill only when exact hits do not fill `limit`, all in a single request.
- CJK queries, missing or stale/rebuilding FTS indexes, and unsupported stores answer `501` (`fallback_required`) on HTTP or `fallback: true` over WS RPC so Iris falls back transparently to stock `/api/sessions/search`.

## Bridge Self-Update Routes

Starting in `0.14.0` (expanded in `0.15.0` for custom systemd units and multi-gateway homes, and fixed in `0.15.1` for gateways bound to a single non-loopback address and idle-safe rollback), `bridge_update.py` lets a gateway update its own `iris-gateway-bridge` installation safely over HTTPS without Iris ever sending code, URLs, paths, commands, or commit IDs:

| Route / RPC | Body / Params | Purpose |
|---|---|---|
| `GET /api/iris/bridge/update` / `bridge_update_status` | `{}` | Return `{ "supported", "can_restart", "reason"?, "update": { "status", "from_version", "to_version", "live_sessions", "background_tasks", "can_interrupt", "can_cancel", "message", ... } }`. |
| `POST /api/iris/bridge/update` / `bridge_update_start` | `{ "channel": "stable" \| "main", "interrupt"?: false }` | Acquire an exclusive update lock (recording `downloading` state immediately), download and verify the official update package, stage it inside `.iris-update/`, and spawn a detached worker outside the gateway's service cgroup/job to back up, wait for idle, swap, restart, verify plugin load, and roll back on failure. |
| `POST /api/iris/bridge/update/interrupt` / `bridge_update_interrupt` | `{}` | Signal a `waiting_for_idle` worker to interrupt live work and restart immediately. |
| `POST /api/iris/bridge/update/cancel` / `bridge_update_cancel` | `{}` | Cancel a `queued` or `waiting_for_idle` update before any installed plugin files are swapped. |

- **Strict input and source allowlist:** Only `channel` (`"stable"` or `"main"`) and optional boolean `interrupt` are accepted; any extra field, URL, path, command, or commit ID is rejected with HTTP `400`. Downloads happen strictly over HTTPS from the hardcoded `SmelterLabs/iris` repository (`stable` verifies `iris-gateway-bridge.tar.gz` against `iris-gateway-bridge.tar.gz.sha256` in constant time plus GitHub's asset digest when present; `main` verifies the `refs/heads/main` tarball's PAX `comment` commit SHA against `branches/main`).
- **Up to date means running:** since `0.16.1` the package is compared with the code the gateway has loaded as well as with the installed files. New files that were put in place without a restart are an unfinished update, so the worker still restarts the gateway.
- **Archive, version, and strict per-gateway ownership safety:** Refuses older versions (downgrades), symlinks/hardlinks/special entries, absolute paths, `..`, unexpected filenames, oversize entries, and Python syntax errors before touching any installed file. Writes only inside the enabled `iris-gateway-bridge` directories that THIS gateway loads itself: its own `HERMES_HOME` and any profiles authoritatively confirmed as served by this gateway (via the live runner, control socket `identify`, or matching `gateway_state.json`). A profile gateway (`HERMES_HOME=.../profiles/<name>`) never walks up to a parent root; another gateway's profile folder is never modified; when profile ownership cannot be confirmed, self-update refuses cleanly and reports manual steps; and `config.yaml` is never touched.
- **Supervisor-aware detachment, in-band restarts, 24-hour idle wait, cancellation, and start-limit-safe rollback:** Because restarting the gateway ends the process handling the HTTP/RPC request, the swap, restart, health/load verification, and rollback run in a detached subprocess (`bridge_update.py --worker <state.json>`). On Linux systemd services — including non-root system services with `User=<someone>` and lingering enabled (`/run/user/<uid>/bus` present) as well as custom user units — the worker is launched as a transient **service** (`systemd-run --user --collect --unit=<name>` under `user@<uid>.service`, or `systemd-run --collect` for root system services; never `--scope`, which cannot cross cgroup boundaries for non-root system units). On Windows it requires breakaway out of kill-on-close Job Objects. For gateways Hermes itself recognises as its canonical service, restarts use `hermes gateway restart`; for custom systemd units found from `/proc/self/cgroup` whose `MainPID` is this gateway and whose `Restart=` policy restarts on exit code 75 (no `ExecReload`, `sudo`, or unit-file edits required), restarts use Hermes's own in-band restart (control socket `pause-for-update` or `SIGUSR1` -> exit 75) only after verifying the process's kernel start time and unit `MainPID` have not changed. By default the worker checks active turns, scheduled jobs, background delegations, and background tasks (via Hermes's `active-work` control verb and `busy.json`) and waits in `waiting_for_idle` for up to 24 hours **without swapping any file into live plugin directories** until idle, cancelled, or explicitly interrupted, completing on its own even if Iris closes. After restarting, the worker verifies health and a fresh post-restart `.iris-update/loaded.json` marker inside the gateway's own plugin folder written when `register()` completes, ensuring exactly one gateway process runs under its unit. The plain-HTTP `/health` check targets ONLY the address reported by the running gateway adapter itself (never any HTTP request or `Host` header): that exact bound IPv4 or IPv6 address when listening on a specific address, or same-family loopback (`127.0.0.1` / `[::1]`) when listening on all addresses (`0.0.0.0`, `::`, or empty), with proxies and HTTP redirects disabled. When the listen address cannot be determined or uses HTTPS or another non-plain-HTTP transport, no address is guessed and verification falls back to the supervising unit (or `hermes gateway status`) plus the plugin's load marker. On failure, if the restarted gateway is answering and has loaded a plugin, rollback waits for any running work to finish just like before an update so work started after the restart is never cut off; only a gateway that is genuinely down is restarted immediately. Rollback restores backups first and performs at most one rollback restart (or zero extra signals if systemd is already in `auto-restart`) so `StartLimitBurst` is never exhausted. Startup reconciliation checks dead workers (and transient unit state) and marks `updated`, `cancelled`, `failed_restored` (only when restored), or `failed` honestly.
- **Authentication:** Every HTTP route uses the gateway's own `_check_auth` and fails closed (`503`) if that check is missing.
- **Upgrading from older installs:** Gateways running plugins older than `0.14.0` — and gateways on `0.14.0` or `0.15.0` that could not complete self-updates under their service or bind-address setup (such as non-root systemd system units, custom systemd units, or single non-loopback network bindings over HTTP) — need one manual update to `0.15.1` (or newer) before they can be updated from Iris.

## Tests

```powershell
python -m pytest plugins/iris-gateway-bridge/tests
```

The tests run against invented stand-ins for the gateway adapter, so no Hermes installation is needed. There is one test file per route module, and `test_bridge.py` covers the session fields and `cwd` persistence.
