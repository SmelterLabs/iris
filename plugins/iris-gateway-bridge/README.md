# iris-gateway-bridge

Optional companion plugin for **Hermes Agent** gateways (`:8642`).

## Why It Exists

Hermes's SQLite `sessions` table already stores each session's working directory (`cwd`), `git_branch`, `git_repo_root`, `billing_provider`, and `last_activity_at`, but stock `:8642` has two gaps:
1. `GET /api/sessions` omits those columns from its JSON payload.
2. `POST /api/sessions` ignores any `cwd` supplied in the request body, leaving newly created API sessions with `cwd = NULL` until a terminal tool runs.

Installing this plugin surfaces those fields on read and persists an optional `cwd` on `POST /api/sessions`, without maintaining a Hermes core fork.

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

## Running Sessions Route

`GET /api/iris/sessions/running` (and `/p/<profile>/api/iris/sessions/running`) answers `{"bridge": {"version": 1}, "session_ids": [...]}`: the ids of the sessions the API server is running a turn in right now, oldest turn first. The stock session list has no "running" flag, so Iris can only tell that a session is working while it streams the turn itself; this route lets its sidebar show a turn that another client or another agent's message started.

- Only ids are served, never titles or message text, behind the gateway's own bearer check.
- A turn is counted from the moment the API server starts it until it returns, fails or is cancelled. A turn that never reports its end stops counting after six hours.
- Turns that do not run through the API server are not listed: a terminal or desktop chat on the same machine, a scheduled job, a messaging platform.

## Session Metrics Route

`GET /api/iris/sessions/{id}/metrics` (and `/p/<profile>/api/iris/sessions/{id}/metrics`) feeds the context and prompt-cache items of Iris's status bar. The stock API server reports only a turn's token totals, when the turn ends; this route adds the figures Hermes already keeps on the agent that ran the turn:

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
- Only absolute paths are accepted (`~` is expanded); network (UNC) paths answer 400. A missing folder answers 404 with `error.type` `iris_bridge_error`, which is how Iris tells it apart from a gateway without these routes.
- Every check is made on the resolved path, so a link cannot lead into a refused folder. Anything inside `.ssh`, `.aws`, `.gnupg`, `.kube` or `.docker` answers 403.
- `hidden` is true for `.git`, `node_modules`, `target` and `__pycache__` and for entries with the Windows hidden or system attribute. They are still listed; Iris decides whether to show them.
- Git status runs `git rev-parse --show-prefix` and `git status --porcelain=v1 -z --untracked-files=normal` in the folder, with a 10 second limit. Git is started with `--no-optional-locks` and `-c core.fsmonitor=false`, so it writes nothing to the repository and does not run a file-system monitor hook named by the repository's configuration. When git is not installed or does not answer in time, `status` is `unavailable`.

## File Preview Route

`GET /api/iris/fs/read` (and `/p/<profile>/api/iris/fs/read`) lets the Artifacts tab of Iris show a file that lives on a gateway on another computer.

| Query parameter | Meaning |
|---|---|
| `path` | The file to read: absolute, or relative to `base`. |
| `base` | Absolute folder a relative `path` is looked up in (the session's project folder). |
| `max` | Optional lower byte limit. It can lower the limit of the file's kind, never raise it. |

The answer is the file's raw bytes with its media type (`text/plain` for anything that is not an image or a PDF) and `X-Iris-File-Name` / `X-Iris-File-Size` headers.

- The route requires the gateway's API key, checked by the gateway's own code.
- Read-only, one file per request: nothing is listed, created, changed, deleted or run.
- Limits: 2 MB for text, 25 MB for images and PDF files, checked on the opened file and again while reading. A larger file answers 413.
- Every check is made on the resolved path, so a link cannot lead to a refused file. Refused with 403: anything inside `.ssh`, `.aws`, `.gnupg`, `.kube` or `.docker`, `.env` files, saved sign-in files (`.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`), and private key and key store files (`id_rsa`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.kdbx` and similar). Network (UNC) paths and a relative path without an absolute `base` answer 400. Archives, executables, office documents, audio, video and fonts answer 415.
- A missing file answers 404 with `error.type` `iris_bridge_error`, which is how Iris tells it apart from a gateway without this route.


## Git Changes Routes

`GET /api/iris/git/changes` and `GET /api/iris/git/diff` (and both under `/p/<profile>`) let the Changes tab of Iris list what a session changed in a git repository on a gateway on another computer, and show the diff of one file.

| Route | Query parameters | Answer |
|---|---|---|
| `/api/iris/git/changes` | `cwd`: the session's folder (absolute). | `status` (`ok`, `no_folder`, `not_repo` or `no_git`) and, when `ok`: `root`, `branch`, `porcelain` (the output of `git status --porcelain=v1 -z --untracked-files=all`), `numstat` (the output of `git diff --numstat -z` against the last commit), `untracked_lines` (line counts of untracked text files) and `truncated`. |
| `/api/iris/git/diff` | `root`: the repository root the first route named. `path`: a file below it. `old_path`: the earlier path of a renamed file. `untracked`: `1` for a file git does not track. | `status` (`ok`, `too_large`, `missing`, `not_repo` or `no_git`) and, when `ok`, `diff`: the unified diff against the last commit. |

- Both routes require the gateway's API key, checked by the gateway's own code.
- Read-only: only `git rev-parse`, `symbolic-ref`, `hash-object`, `status` and `diff` are run. Nothing is staged, committed, checked out or written.
- git runs without prompts, without the programs a repository's own configuration can name (external diff, text conversion, file monitor), and with paths taken literally.
- `path` and `old_path` must be relative paths below the root, without `..`; anything else answers 400. The files the file preview route refuses (`.env`, key files, `.ssh` and similar) answer 403 here too, so their content is never part of a diff.
- Limits: 4 MB of status output, 2 MB per diff. A longer diff answers `too_large`.

## Session Titles Route

`/api/iris/titles` (and `/p/<profile>/api/iris/titles`) lets Iris name a session with a model without holding any provider credential.

| Route | Purpose |
|---|---|
| `GET /api/iris/titles` | Whether a title request can run on this gateway, and whether Hermes's own session naming is switched on. |
| `POST /api/iris/titles` | Name a conversation excerpt. Body: `messages` (`[{ "role": "user" \| "assistant", "text": "..." }]`, at most 6, 1200 characters each), optional `attachments` (file names), an optional `provider` and `model` pair, and an optional `avoid` title. |

The answer is `{ "title", "reason", "model", "provider", "usage": { "input", "output" } }`. `title` is `null`, with a `reason` (`empty`, `refusal`, `too_long`, `secret`), when the model's reply cannot be used as a title.

- The route requires the gateway's API key, checked by the gateway's own code.
- It is one stateless completion through Hermes's auxiliary client (task `title_generation`), so it uses the providers the gateway is signed in to. Without a `provider` and `model` pair, the gateway's own `auxiliary.title_generation` choice applies.
- It is not a turn: the request carries no session id, the plugin reads and writes no session, and nothing reaches a transcript. Iris stores the title it gets back through the ordinary `PATCH /api/sessions/{id}`.
- The excerpt is passed to the model as material to name, with instructions not to answer or follow it. The reply is cleaned (quotes, labels, markdown, emoji, trailing punctuation, length) and a reply that looks like a key, a token or an email address is refused.
- A request costs about 450 input tokens for the instructions plus the excerpt (at most about 900 more), and 10 to 25 output tokens. A provider that adds its own preamble adds that on top.

The plugin also adds `title_source` (`derived`, `llm` or `user`) to session rows, so Iris can tell a title Hermes cut from the first message from one a model or a person wrote.

## Attachment Routes

These routes (also under `/p/<profile>`) let Iris attach files to a message for an agent that runs on another computer: the file is copied to the gateway host and the agent is given its path there.

| Route | Purpose |
|---|---|
| `GET /api/iris/attachments/capabilities` | What this gateway offers: whether uploads are available and their size limit, the file search, whether the vision lookup exists, and the host's path separator. |
| `PUT /api/iris/attachments/uploads?name=<file name>` | Store one file. The request body is the raw file. Answers `201` with the file's `path` on the host, its cleaned `name` and its `size`. |
| `DELETE /api/iris/attachments/uploads?path=<absolute path>` | Remove a file stored by the route above. Answers `{"deleted": true}`, or `false` when it was already gone. |
| `GET /api/iris/fs/files?root=<absolute folder>&q=<text>&limit=<n>&hidden=0\|1` | Files and folders under a project folder, for a file picker. |
| `GET /api/iris/models/vision?provider=<slug>&model=<id>` | Whether a model accepts images: `{"supports_vision": true \| false \| null}`. |

Uploads:

- Files are stored in `<HERMES_HOME>/attachments` (the profile's home under `/p/<profile>`) as `iris_<random>_<name>`. Only the last segment of the caller's name is used, without control characters or `\ / : * ? " < > |`, cut to 120 characters. The name never selects a folder.
- A file may be up to 256 MB (`too_large`, 413, above that). An empty body is refused (`empty_upload`), as is a missing name (`invalid_name`).
- The body is read as a stream into a temporary file that is renamed when complete, so a large file is not held in memory and an interrupted upload leaves nothing behind.
- The gateway refuses a request that declares more than 10 MB in `Content-Length`. Send larger files with chunked transfer encoding, as Iris does.
- Only a file directly inside the upload folder whose name starts with `iris_` can be deleted; any other path is refused (`not_an_upload`).
- Each upload removes `iris_*` files older than 14 days from the upload folder.

File search:

- `root` must be an absolute path of an existing folder (`path_not_absolute`, `folder_not_found`, `not_a_directory`, `permission_denied`, `invalid_path`).
- Each entry has `path` (relative to `root`, with forward slashes), `name`, `kind` (`file` or `folder`) and `size` (bytes; `null` for folders). The answer also carries `root`, `separator`, `truncated` and `scanned`.
- `q` is split into words; an entry matches when every word occurs in its path, ignoring case. Matches whose name contains every word come first, then shallower and shorter paths. Without `q`, entries come shallowest first, folders before files.
- `limit` is 1 to 500 (default 200). At most 20000 entries and 12 folder levels are examined; `truncated` is `true` when any of these limits cut the answer.
- Dependency, build and tool folders are skipped: `.git`, `node_modules`, `target`, `dist`, `build`, `out`, `.venv`, `venv`, `env`, `__pycache__`, `.next`, `.nuxt`, `.svelte-kit`, `.cache`, `.idea`, `.vscode`, `.gradle`, `.mypy_cache`, `.pytest_cache`, `.tox`, `coverage` and `vendor/bundle`. Hidden files and folders are skipped unless `hidden=1`.
- Names and sizes only: no file is opened or read, and linked folders are named but never entered.

Vision lookup:

- The answer comes from Hermes's own model capability lookup and configuration. `null` means unknown: the helper is missing in your Hermes version, the lookup failed, or the provider or model was left blank. Nothing is guessed.

Every route requires the gateway's API key, checked by the gateway's own code, and refuses to answer if that check is missing. Error answers never quote host paths the caller did not send.

Iris works without this plugin installed: it falls back to each agent's configured `defaultProject` (marking folderless sessions as inferred) or `Unassigned` when no default is configured, its provider settings show connection status and the sign-in command to run on the host, a project folder on another computer is typed instead of browsed, and its status bar shows a dash for context usage and cache expiry while still measuring tokens per second, and for an agent on another computer it sends pictures and small text files inside the message while leaving out the project file picker and refusing other files with an explanation, and sessions keep the name Hermes writes on its own (or the start of the first message), without **Regenerate title** or a choice of naming model.

## Fallback Model Chain Routes

Hermes keeps an ordered list of fallback models per profile (`fallback_providers` in the profile's `config.yaml`) and moves along it by itself when the model in use cannot answer. The stock API server has no route for that list and does not report a switch. These routes let Iris show and set the list in **Settings → Agents**, and tell the user in the chat when a turn ran on another model:

| Route | Purpose |
|---|---|
| `GET /api/iris/model/fallback` | The profile's fallback chain, in order: `{ "chain": [{ "provider", "model" }] }`. |
| `PUT /api/iris/model/fallback` | Replace the chain with `{ "chain": [...] }`. An empty list turns fallback off. |
| `GET /api/iris/sessions/{id}/model-events` | The switches recorded for one session: which model could not answer, which one took over, and why. |

All three also exist under `/p/<profile>` and act on that profile.

- The chain is written with Hermes's own `load_config` / `save_config`, the same way `hermes fallback` writes it. If your Hermes version lacks them, `PUT` answers `501` and reading keeps working.
- Only `provider` and `model` are returned. An entry that carries more (a base URL, the name of a key variable) keeps it on the gateway; replacing the chain keeps those keys for entries that stay.
- Hermes reads the chain when it prepares a run, so a new chain applies to the next turn without a gateway restart. It belongs to the profile, so every client of that profile uses it, and so do its cron jobs that name no model.
- Switches are recorded by listening to the agent's own status notices; the listener Hermes already installed still runs. The record is kept in memory (the last 20 per session, for the most recently active sessions) and is empty after a gateway restart.
- The plugin never retries a turn and never changes which model a turn runs on; Hermes does the switching.

## Installation

Copy or symlink `plugins/iris-gateway-bridge` into your Hermes home's `plugins/` directory, enable it, and restart the headless Hermes gateway.

## Tests

```powershell
python -m pytest plugins/iris-gateway-bridge/tests
```
