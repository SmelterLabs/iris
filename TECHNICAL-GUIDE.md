# Iris — Technical Guide

Complete technical reference for picking up Iris with zero prior context.

## 1. Purpose & Core Architecture

Iris is a native desktop workspace for headless **Hermes Agent** gateways (`:8642`). Instead of bundling Electron or spawning per-profile `hermes serve` JSON-RPC backends, Iris connects directly over HTTP and Server-Sent Events (SSE) to already-running multiplexed Hermes gateways across one or more hosts.

```mermaid
flowchart LR
    subgraph Desktop["Iris Native App (Tauri 2)"]
        FE["Svelte 5 + TypeScript UI<br/>(Vite + Tailwind CSS v4)"]
        BE["Rust Core<br/>(Tauri IPC, reqwest HTTP/SSE,<br/>OS keyring, config store)"]
        FE <-->|Tauri Commands & Events| BE
    end

    BE -->|HTTP / SSE :8642| H1["Local Host Gateway<br/>root + /p/<profile>"]
    BE -->|HTTP / SSE :8642| H2["Remote Host Gateways<br/>root + /p/<profile>"]
    BE -->|Local CLI / Worker| SW["Account Switcher (optional)"]
```

### Architectural Decisions & Rationale

| Decision | Choice | Why |
|---|---|---|
| Desktop runtime | **Tauri 2 (Rust + OS WebView2)** | Cuts RAM dramatically vs. Electron (~100–160 MB vs. 600 MB–1.5 GB+) while preserving full modern rich-text chat rendering (GFM tables, code highlighting, cross-bubble text selection, inline images, drag-and-drop) that pure-Rust GUI toolkits struggle with. |
| Frontend framework | **Svelte 5 + Tailwind CSS v4** | Compiled reactivity with zero virtual-DOM overhead, small bundle, minimal heap footprint, and fast streaming token updates. |
| Gateway transport | **HTTP/SSE against `:8642` (`/api/*`, `/v1/*`)** | Multiplexed gateways already serve every profile (`/p/<profile>`) without spawning per-profile backend processes. Switching agents or hosts is a URL prefix change (~50 ms), and gateway restarts require no desktop restart. |
| Secret handling | **Rust-only credential injection** | Gateway bearer tokens are resolved by Rust (OS Credential Manager / keyring or configured secret command) and never leave Rust memory. The webview never holds raw gateway keys. |
| Session `cwd` / git metadata | **Optional companion plugin (`plugins/iris-gateway-bridge/`)** | Hermes's SQLite `sessions` schema stores `cwd`, `git_branch`, `git_repo_root`, `billing_provider`, and `last_activity_at`, but stock `GET /api/sessions` omits them and stock `POST /api/sessions` ignores `cwd` (leaving `cwd` `NULL` until a tool such as the terminal tool writes it). The companion plugin surfaces these fields on read and persists `cwd` on create without forking Hermes core; when absent or on older folderless sessions, Iris falls back to `agent.defaultProject` (marked `projectInferred: true`) or `Unassigned`. |

### Rejected Alternatives
- **Forking and stripping Hermes:** Rejected because deleting upstream features guarantees heavy merge conflicts on every provider/security update.
- **Rebuilding Hermes's provider OAuth + tool loop from scratch:** Rejected because maintaining subscription OAuth flows, token refresh pools, and provider ToS compliance across multiple vendors is a permanent high-maintenance burden better absorbed by headless Hermes.
- **Pure Rust immediate/retained GUI (egui/Iced/GPUI):** Rejected for v1 because rich chat document ergonomics (wrapping tables, multi-message text selection, syntax highlighting, clipboard image paste) carry disproportionate engineering cost for ~60–80 MB of marginal RAM savings.

---

## 2. Repository Layout

```text
Iris/
├── AGENTS.md                       # Canonical agent instructions
├── CLAUDE.md                       # Loader pointer to AGENTS.md
├── TECHNICAL-GUIDE.md              # This file
├── USER-GUIDE.md                   # End-user setup and usage guide
├── README.md                       # Project overview
├── package.json                    # Frontend + Tauri scripts (pnpm)
├── vite.config.ts                  # Vite 8 + Svelte 5 + Tailwind v4
├── tsconfig.json                   # TypeScript configuration
├── index.html                      # Single-page entry point
├── src/                            # Svelte 5 frontend
│   ├── main.ts
│   ├── app.css
│   ├── App.svelte
│   ├── theme/                      # Dusk to Morning Glass tokens (dusk.css) & surfaces (glass.css)
│   ├── assets/lab-icons/           # Bundled product, lab and provider logos (colour SVG), with their licence
│   ├── lib/                        # Types, IPC wrappers, stores, components
│   │   └── settings/               # Settings view, section registry, one component per section
│   └── dev/                        # Development-only check pages (not in the production bundle)
├── dev-checks/                     # HTML entry points for the development check pages
├── src-tauri/                      # Rust Tauri 2 backend
│   ├── Cargo.toml
│   ├── build.rs
│   ├── tauri.conf.json
│   ├── capabilities/default.json
│   ├── icons/
│   └── src/
│       ├── main.rs
│       ├── lib.rs                  # Tauri IPC commands & SSE stream emitter
│       ├── agent_models.rs         # Fallback chain of a gateway profile and its model switches (bridge plugin client)
│       ├── attachments.rs          # Staging attachments, clipboard, screenshots, previews
│       ├── attachment_send.rs      # Building a message from text and attachments; copies of sent pictures
│       ├── attachment_host.rs      # What a host can receive; streamed upload to a remote host
│       ├── attachment_commands.rs  # Tauri commands for attachments and `send_turn`
│       ├── project_files.rs        # Project file search (local walk, remote plugin client)
│       ├── config.rs               # User config schema (hosts, agents, projects)
│       ├── deploy.rs               # Build-stamp staleness detection, rebuild/relaunch, local gateway restart
│       ├── folders.rs              # Folder checks, remote folder listing client, remembered start folder
│       ├── secrets.rs              # OS keyring + env: bearer token resolution
│       ├── session_seen.rs         # Seen markers of the unread state (session-seen.json)
│       ├── session_models.rs       # Model chosen per session (session-models.json), sent with every run
│       ├── running_sessions.rs     # Sessions with a turn in progress that Iris did not start (bridge plugin client)
│       ├── session_metrics.rs      # Per-session context and cache figures (bridge plugin client)
│       ├── session_titles.rs       # Session naming requests (bridge plugin client)
│       ├── gateway.rs              # Multi-host :8642 HTTP/SSE client & normalizer
│       ├── local_state.rs          # session-state.json: unsent new sessions and cleanup bookkeeping
│       ├── provider_auth.rs        # Provider sign-in status and actions (bridge plugin client)
│       ├── sandboxes.rs            # Browser sandboxes: address rules, list edits, connection test, sandbox windows
│       ├── browser.rs              # Browser tab: the page's child webview, its data folder, and the API other modules use (desktop app only)
│       ├── browser_extensions.rs   # Browser tab: extensions the user added (copying in, manifest checks, the list, the restart rule, the menu)
│       ├── browser_import.rs       # Import sign-ins: asks a Chromium browser or reads Firefox's cookie file, site list, write to the pane (desktop app only)
│       ├── switcher.rs             # Optional local account-switcher bridge
│       ├── switcher_settings.rs    # Account-switcher configuration: validation and save
│       ├── workspace_files.rs      # Artifacts tab file previews; Files tab folder listing and git status; Changes tab git status, diffs and project notes
│       ├── terminal.rs             # Shells of the workspace rail's Terminal tab (desktop app only)
│       └── workspace_settings.rs   # Settings commands for hosts, access tokens, agents, projects
└── plugins/
    └── iris-gateway-bridge/        # Optional Hermes :8642 metadata plugin
        ├── plugin.yaml
        ├── __init__.py
        ├── provider_auth.py        # Provider sign-in status and sign-in routes
        ├── session_metrics.py      # Per-session context, token and prompt-cache figures
        ├── folders.py              # Folder listing route for the in-app folder browser
        ├── model_chain.py          # Fallback model chain of a profile, and the switches it causes
        ├── session_titles.py       # One-shot model call that names a session
        ├── attachments.py          # File upload, project file search and model vision routes
        ├── file_preview.py         # Read-only single-file route for the Artifacts tab
        ├── file_tree.py            # Folder contents and git status routes for the Files tab
        ├── git_changes.py          # Read-only git status and diff routes for the Changes tab
        ├── README.md
        └── tests/
```

---

## 3. Hermes Gateway Contract (`:8642`)

Each configured agent maps to a base URL:
- Root profile on a host: `<host.base_url>` (e.g., `http://127.0.0.1:8642`)
- Named profile on a host: `<host.base_url>/p/<profile>`

Endpoints Iris consumes:

| Capability | Method & Path | Notes |
|---|---|---|
| Host health | `GET /health`, `GET /health/detailed` | Used for status indicators and auto-reconnect after gateway restarts |
| Session list | `GET /api/sessions` | Supports `limit`, `offset`, `source`, `title`, `include_hidden`, `include_children` |
| Session CRUD | `POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/{id}`, `POST /api/sessions/{id}/fork` | Pin, rename, archive, fork, delete. `POST /api/sessions` is sent with a new session's first message, not when the session is opened (§6a). `PATCH` accepts `title`, `pinned`, `archived`, `hidden`, `unread` and `end_reason` only and answers 400 for any other field, so the folder (and the agent) of an existing session cannot be changed (§6b). It carries `cwd` (selected/in-view project, else `agent.defaultProject`, else omitted). Stock Hermes ignores `cwd` on create; `iris-gateway-bridge` persists it to the session store. |
| Messages | `GET /api/sessions/{id}/messages` | Full message history with tool calls & reasoning |
| Message fork (optional plugin) | `POST /api/iris/sessions/{id}/fork-through` | Copies an inclusive saved prefix into a writable session. Requires the revision returned with the message page (§8c). |
| Durable runs & SSE | `POST /v1/runs`, `GET /v1/runs/{id}`, `GET /v1/runs/{id}/events` | Primary execution path; survives session switches. `input` is a string, or one user message whose content holds a text part and up to 10 `image_url` parts with `data:` URLs (§8f). The request body is limited to 10 MB. A run is served by the `provider` and `model` its own request names, else by the agent's default model; Rust adds the session's chosen model to every run (§5b). `run.completed` and the polled status carry `runtime: { provider, model, requested? }`: the model that answered and the one the request named (§6c) |
| Mid-turn control | `POST /v1/runs/{id}/approval`, `POST /v1/runs/{id}/steer`, `POST /v1/runs/{id}/stop` | Inline tool approvals, steering, cancellation |
| Fallback stream | `POST /api/sessions/{id}/chat/stream` | Compatible SSE streaming endpoint |
| Skills catalog | `GET /v1/skills` | Per-profile installed skills for `/` autocomplete |
| Model picker | `GET /api/model/options`, `POST /api/sessions/{id}/model` | Lists all connected subscription & local providers; per-session model lock. The lock validates the choice but is not read by `/v1/runs` (§5b) |
| Crons / jobs | `GET/POST/PATCH/DELETE /api/jobs`, `/pause`, `/resume`, `/run` | Unified schedule management across hosts |
| Running sessions (optional plugin) | `GET /api/iris/sessions/running` | Served by `iris-gateway-bridge`; the ids of the sessions with a turn in progress, whoever started it. A gateway without the plugin answers 404 and contributes none. |
| Session metrics (optional plugin) | `GET /api/iris/sessions/{id}/metrics` | Served by `iris-gateway-bridge`; context size and limit, prompt-cache expiry, token breakdown. A gateway without it answers 404 and the status bar shows a dash (see §8b) |
| Folder listing (optional plugin) | `GET /api/iris/fs/dirs?path=&hidden=&entries=` | Served by `iris-gateway-bridge`; lists folders only, for the folder browser of a host on another computer. A gateway without it answers 404 and Iris falls back to a typed path (see §8d) |
| Fallback chain (optional plugin) | `GET/PUT /api/iris/model/fallback`, `GET /api/iris/sessions/{id}/model-events` | Served by `iris-gateway-bridge`; reads and replaces the profile's ordered fallback chain and lists the model switches of a session. A gateway without it answers 404; the host then keeps its own fallback configuration (see §6c) |
| Session names (optional plugin) | `GET /api/iris/titles`, `POST /api/iris/titles` | Served by `iris-gateway-bridge`; one stateless model call that names a conversation excerpt and writes nothing. A gateway without it answers 404 and Iris relies on the gateway's own naming, then on a cut of the first message (see §6b) |
| Attachment uploads (optional plugin) | `GET /api/iris/attachments/capabilities`, `PUT /api/iris/attachments/uploads?name=`, `DELETE /api/iris/attachments/uploads?path=` | Served by `iris-gateway-bridge`; receives a file for an agent on another computer as a streamed request body. A gateway without it answers 404; pictures and small text files still travel inside the message (§8f) |
| Inline media delivery (optional plugin) | `GET /api/iris/media?path=` | Served by `iris-gateway-bridge`; streams validated image, audio, or video files (up to 25 MB, extension-allowlisted, sensitive dirs denied) from a remote host for inline rendering in assistant replies (`MEDIA:<path>` and local Markdown images). Local hosts read directly from disk in Rust (`src-tauri/src/inline_media.rs`). A remote gateway without it answers 404 and Iris shows an honest unavailable pill |
| File preview (optional plugin) | `GET /api/iris/fs/read?path=&base=&max=` | Served by `iris-gateway-bridge`; the raw bytes of one file on a remote host for the Artifacts tab of the right rail (2 MB for text, 25 MB for images and PDF files, credential files and network paths refused). A gateway without it answers 404 and the tab shows an explanatory note (see §8j) |
| Folder contents and git status (optional plugin) | `GET /api/iris/fs/tree?path=`, `GET /api/iris/fs/git-status?path=` | Served by `iris-gateway-bridge`; the files and folders directly inside one folder on a remote host, and the changed files below it, for the Files tab of the right rail (absolute paths only, credential folders and network paths refused, nothing written). A gateway without them answers 404; the tab then shows an explanatory note and no git dots (see §8l) |
| Git changes (optional plugin) | `GET /api/iris/git/changes?cwd=`, `GET /api/iris/git/diff?root=&path=&old_path=&untracked=` | Served by `iris-gateway-bridge`; the output of `git status` and of the diff stat for the repository of a session on a remote host, and the unified diff of one file, for the Changes tab of the right rail. Read-only. A gateway without it answers 404 and the tab shows an explanatory note (see §8k) |
| Project file search (optional plugin) | `GET /api/iris/fs/files?root=&q=&limit=&hidden=` | Served by `iris-gateway-bridge`; names and sizes of files and folders below a project folder on another computer, for the project file picker and `@` references |
| Model vision (optional plugin) | `GET /api/iris/models/vision?provider=&model=` | Served by `iris-gateway-bridge`; `supports_vision` is `true`, `false` or `null` (unknown) |
| Provider sign-in (optional plugin) | `GET /api/iris/providers/auth`, `POST /api/iris/providers/{id}/login`, `GET/DELETE /api/iris/providers/{id}/login/{session}`, `PUT /api/iris/providers/{id}/api-key` | Served by `iris-gateway-bridge`; a gateway without it answers 404 and Iris falls back to `GET /api/model/options` (see §6a) |

---

## 4. Runtime Configuration Schema

User configuration is stored outside the repository at the OS app-config directory (`%APPDATA%\Iris\config.json` on Windows):

```json
{
  "version": 1,
  "hosts": [
    {
      "id": "local",
      "name": "Local Workstation",
      "baseUrl": "http://127.0.0.1:8642",
      "secretRef": "iris:host:local"
    }
  ],
  "agents": [
    {
      "id": "local-root",
      "hostId": "local",
      "profile": null,
      "name": "Primary",
      "color": "#6366f1",
      "defaultProject": "/path/to/default-workspace"
    }
  ],
  "projects": [
    {
      "id": "demo-app",
      "name": "Demo App",
      "path": "/path/to/demo-app",
      "defaultAgentId": "local-root"
    }
  ],
  "sandboxes": [
    {
      "id": "workstation-sandbox",
      "name": "Workstation Sandbox",
      "url": "https://sandbox.example.com/",
      "description": "Persistent browser with saved logins",
      "displayMode": "embedded",
      "agentTools": ["remote_browser"]
    }
  ],
  "ui": {
    "groupBy": "updated",
    "orderBy": "updated",
    "orderDirection": "desc",
    "density": "comfortable",
    "chatWidth": "comfortable",
    "activityDetail": "compact",
    "showMessageTimestamps": true,
    "projectOrder": ["demo-app", "docs-site"],
    "projectOrderMode": "manual",
    "favoriteModels": [
      { "provider": "provider-alpha", "model": "alpha-large" }
    ],
    "sidebarWidth": 320,
    "sidebarCollapsed": false,
    "collapsedGroups": ["project:demo-app"],
    "chatTextSize": 100,
    "sidebarTextSize": 100,
    "statusBarVisible": true,
    "menuTransparency": "glass",
    "rightRailOpen": false,
    "rightRailWidth": 420,
    "rightRailTab": "artifacts",
    "newSessionDefaults": {
      "hostId": "local",
      "agentId": "local-root",
      "projectId": "demo-app"
    }
  },
  "agentSettings": {
    "global": {
      "defaultModel": { "provider": "provider-alpha", "model": "alpha-large" },
      "fallbackModels": [
        { "provider": "provider-beta", "model": "beta-one" },
        { "provider": "provider-alpha", "model": "alpha-small" }
      ]
    },
    "agents": [
      {
        "hostId": "local",
        "agentId": "local-root",
        "defaultModel": { "provider": "provider-beta", "model": "beta-two" },
        "fallbackModels": null
      }
    ]
  }
}
```

`ui.groupBy` is one of `updated` (the default for a new config file), `project`, `status`, `agent` or `none`; `ui.orderBy` is one of `updated`, `created`, `status`, `title`, `project` or `agent`; `ui.orderDirection` is `desc` or `asc`; `ui.density` is `comfortable` (two-line rows) or `compact`. An existing config file keeps whatever it already stores.

`ui.chatWidth` is the width of the chat column: `narrow`, `comfortable` (default), `wide` or `full` (see §8). It is optional with a serde default, so config files written before the setting existed load unchanged. It is stored as a string, like the other `ui` dials; the frontend reads it through `parseChatWidth`, which turns an unknown value into `comfortable` instead of failing the whole config load.

`ui.activityDetail` is how much agent activity the chat transcript lists: `compact` (default), `expanded` or `hidden` (see §8c). It is optional with a serde default and stored as a string; the frontend reads it through `parseActivityDetail`, which turns an unknown value into `compact`.

`ui.showMessageTimestamps` shows or hides the time beside each chat bubble (§8c, **Message times**). It is optional with a serde default of `true`, so older config files load unchanged; the frontend reads it through `parseShowMessageTimestamps`, which treats anything but `false` as on.

`ui.favoriteModels` holds the models starred in the model picker (see §5). It is optional and defaults to an empty list, so older config files load unchanged.

`ui.projectOrder` is the saved manual order of sidebar project groups, using the same project key as grouping (the trimmed project name, lowercased). It is applied only while `ui.projectOrderMode` is `manual`: groups named in the list come first, in that order; projects that are not listed follow in automatic order; saved keys that match no current group are ignored. The Unassigned group is not part of this order and keeps its fixed position. The field is optional and defaults to an empty list, so older config files load unchanged. The sidebar edits it while grouped by project with no search text.

`ui.projectOrderMode` is `manual` (the saved order) or `recent` (the automatic order of `organizeSessions`: most recently updated project first, or by name while the ordering names the groups). Choosing `recent` never changes `ui.projectOrder`, so `manual` brings the saved order back. The field is optional and is not written until a mode is chosen or a preference is saved. The frontend reads it through `parseProjectOrderMode`: a missing or unknown value becomes `manual` when an order is saved and `recent` otherwise, so a config file written before the setting existed shows the same list as before.

`ui.sidebarWidth` (whole pixels, default 320), `ui.sidebarCollapsed` (default `false`) and `ui.collapsedGroups` (default empty) hold the sidebar pane layout. All three are optional, so older config files load unchanged. Rust stores the values as given; the limits live in `src/lib/sidebarLayout.ts` (plain TypeScript, tests in `sidebarLayout.test.ts`): a saved width is clamped to 240–560 when read, and the width shown is clamped again to the window so the main pane always keeps 360 pixels, without rewriting the saved value. Each `collapsedGroups` entry is `<groupBy>:<group key>` for a group, or `section:pinned` / `section:sessions` for the two section headers, so collapse state is separate per grouping mode; the list is capped at 200 entries, oldest dropped first. `App.svelte` owns all `ui` state and writes the complete `ui` object on every save (`currentUi()`), so no preference drops another.

`ui.chatTextSize` and `ui.sidebarTextSize` are the text sizes of the chat area and the session sidebar in percent (see §8e). Both are optional and default to 100, so older config files load unchanged. Rust stores the numbers as given; `parseTextZoom` in `src/lib/textZoom.ts` clamps a stored value to 70–200 and snaps it to a multiple of 10 when it is read.
`ui.statusBarVisible` shows or hides the bottom status bar (§8b). It is optional and defaults to `true`, so older config files load unchanged.

`ui.hostFilter` is the host selected in the header: a host id, or `null` for the All hosts view (see **Session Sidebar Structure**). It is optional and defaults to `null`, so older config files load unchanged. Rust always writes the key, also as `null`: `save_config` treats a key missing from the new content as unknown and would copy the previously saved host back from disk. The frontend reads it through `parseHostFilter`, which turns the id of a host that is no longer configured into `null`.

`ui.startupAgentId` is the agent (`agents[].id`) whose chip the sidebar opens on (see **Agent shown at startup** under **Session Sidebar Structure**). It is optional and left out of the file when unset, so older config files load unchanged and do not gain the key. Because the key is known but not always written, `save_config` removes it after the merge that keeps unknown fields, or a cleared value would be copied back from disk. It is saved through `save_ui_preferences`, where `UiPreferences::carrying_over` reads the payload three ways: no key (or `null`) is "not sent" and the stored value is kept, a blank string clears it, and anything else is trimmed and stored. The frontend always sends it (`currentUi()` in `App.svelte`, an empty string for unset). The id is not checked against the roster on save.

`ui.menuTransparency` is how see-through menus, popovers and dialogs are: `glass` (default), `more-solid` or `solid` (see §8g). It is optional with a serde default and stored as a string; the frontend reads it through `parseMenuTransparency`, which turns an unknown value into `glass`.

`ui.rightRailOpen` (default `false`), `ui.rightRailWidth` (whole pixels, default 420) and `ui.rightRailTab` (default `artifacts`) hold the state of the right rail (§8h). All three are optional with serde defaults, so config files written before the rail existed load unchanged. Rust stores the values as given; `src/lib/rightRail.ts` reads them: `parseRightRailOpen` treats anything but `true` as closed, `parseRightRailWidth` clamps to 320–900, and `parseRightRailTab` turns an unknown tab id into `artifacts`.

`sandboxes` holds the browser sandboxes of the right rail's Sandbox tab (§8i): `id` (a slug generated from the name on creation, never changed), `name`, `url` (an `http://` or `https://` address), `description` (optional, written as `null` when unset) and `displayMode` (`embedded` or `window`; any other value reads as `embedded`, so one odd value never fails the config load) and `agentTools` (names, or parts of names, of the agent tools that work in the sandbox; optional, default empty; see **Opening for an agent** in §8i). The list is optional with a serde default, so config files written before it existed load unchanged. It holds no credentials.

`ui.folderStartDirs` maps a host id to the folder the folder chooser last picked from on that host (key `this-computer` when no host is involved), so the chooser opens there next time (see §8d). It is optional, absent until a folder was picked, and written only by its own command; like `newSessionDefaults`, a `save_ui_preferences` payload without it keeps the stored value.

`agentSettings` holds the default model and the fallback models, for all agents (`global`) and per agent (`agents`, keyed by `hostId` and `agentId`); see §6c. Every part is optional with a serde default, so older config files load unchanged. `fallbackModels` is an ordered array of at most 10 `{ provider, model }` pairs. In an agent entry, `defaultModel: null` and `fallbackModels: null` mean "inherit the global value", while `fallbackModels: []` means "no fallback for this agent"; an entry that overrides nothing is not written. Entries of agents that are no longer configured are kept until removed in Settings. The object holds no credentials.

**Migration:** older versions kept one default model in `ui.newSessionDefaults.model`. On load (`IrisConfig::migrate`, called by `load_or_init_config`) that value moves to `agentSettings.global.defaultModel`, unless a global default is already set, and the old key is dropped; the file is written back once, best effort.

`ui.newSessionDefaults` holds what a new session starts with (see §6). The object and each of its three fields are optional, so older config files load unchanged and a config that never used the feature does not gain the key.

**Unknown `ui` keys are preserved.** `UiPreferences` and each Smart Folder rule collect unknown fields in `extra` (`#[serde(flatten)]`). `UiPreferences::carrying_over` keeps them when the webview replaces the section, matching rules by id. Separately, `save_config` merges missing keys from the file on disk for the top level, `ui`, `accountSwitcher` and existing hosts, agents, projects and sandboxes.

### Smart Folder preferences and membership

`App.svelte` reads `ui.smartFolders` at bootstrap and on configuration changes. `SidebarSection.svelte` passes the current rules to `SmartFoldersEditor.svelte`, which keeps an unsaved draft until the form is submitted. Edits, removals and explicit sidebar toggles use `handleSettingsChange`. A failed write restores the previous rules if the user hasn't made another change to them. The editor retains the draft for retry. `saveCurrentUi()` serializes complete preference writes so a slow toggle cannot overwrite a later removal. There are no built-in rules. Omitting the key keeps the stored array. **Send `[]` to delete the final rule** so the disk merge cannot restore it.

`UiPreferences.smartFolders?: SmartFolderRule[]` in `src/lib/types.ts` mirrors the Rust config. Each entry has this shape.

```ts
{ id: string, name: string, titlePrefix: string, alsoShowInRegular: boolean, open: boolean }
```

Generate a unique id once on creation. Both flags start false. Edit by id, preserving other fields, and change `open` only on an explicit toggle. Use `normalizeSmartFolder(rule)` from `src/lib/smartFolders.ts` before saving. It trims the id, name and prefix and returns `null` if any is blank. Rust rejects invalid saves, including duplicate ids, and skips blank or repeated entries on file load. Names and prefixes can repeat.

`SessionSidebar.svelte` derives the view whenever the filtered rows, titles, pins, order or rules change.

```ts
const eligible = filterSessions(sessions, {
  hostId: hostFilter, agentId: agentFilter, showArchived, hideAutomated,
});
const { search, pinned, regular, byFolderId } = deriveSmartFolders(
  eligible, smartFolders, { orderBy, direction: orderDirection },
);
const searchResults = filterSessions(search, { search: query, showArchived, hideAutomated });
```

- All lists contain the original `SessionSummary` objects in `compareSessions` order. `search` includes every eligible `sessionKeyOf` (agent id and session id) once, including pins. Search replaces all sections. Keep the full session store for selection, opening and actions.
- `pinned` holds the pins exclusively outside search. Feed `regular` into `organizeSessions` for **every** grouping, including flat mode, before computing preview rows, counts, unread state and recency. Apply the same separation to the wider filtered input used by `allProjectKeys` when seeding project order.
- `byFolderId: Map<string, SessionSummary[]>` includes empty folders in rule order. Matching uses the trimmed title and literal prefix, lowercased. Each unpinned match appears in every matching folder. Any match with `alsoShowInRegular: false` excludes it from `regular`. Membership is never saved on a session or sent to a gateway.
- Folder counts use the filtered rows even when closed. Each session with `status === 'needs_approval'` or an entry in the existing `externalApprovalsBySession` counts once. Folder rows use the same approval symbol for both sources. This adds no polling.
- Each folder owns a keyed list of `SidebarSessionRow` instances. Selection, busy state and actions use the original session key. Inline rename also tracks the menu's folder id so only one row opens an editor. Folder rows retain project and agent at compact density and leave the model in the tooltip when space is tight.
- `src/lib/components/smartFolders.svelte.test.ts` mounts the app with simulated gateway and preference calls. It drives Settings, completes six runs across two projects, checks the original previews, order and unread state, opens a unique search result, removes the rule and verifies the reply destination. It also exercises approvals, overlapping views, pins, rename, save failure, reload and visibility in every grouping.

### Session Sidebar Structure

`filterSessions` excludes `tool`, `subagent` and `delegate` sources before sidebar search, grouping and unread counts, independently of `hideAutomated`. The full session collection remains available for direct lookup.

- **Caching of the web frontend (`web_server.rs`, `static_cache_control`):** the web server answers files under `/assets/` (content-hashed names) with `Cache-Control: public, max-age=31536000, immutable` and every other frontend file, the page included, with `no-cache`. Without the header a browser guesses a lifetime from `Last-Modified`, and an installed web app kept showing an old build after the server was updated.
- **Service worker (`public/sw.js`):** keeps no cache. It answers page loads (navigations) with a `no-cache` fetch, so the page is checked with the server whatever the browser's HTTP cache holds, and when it takes over it reloads the open windows once. This is what brings a browser back that stored the page before the server sent caching rules: its old page still registers `/sw.js`, the browser fetches the worker script past the HTTP cache, and the reload then loads the current build. The reload in `activate` is deliberately not awaited: its request waits for activation to finish, so awaiting it there deadlocks the page until the browser gives up. Editing the file reloads every open window once on its next visit.
- **Event stream drops in the web app (`transport.ts`, `onEventStreamReconnected`):** the browser reconnects `/api/events` by itself, but the server keeps no replay, and a restarted server no longer follows the runs it was relaying. On each reconnect after a drop `handleEventStreamReconnected` in `App.svelte` sends every unfinished run through `recoverStreamDisconnect` (poll the run, then follow it again from the last event seen) and refreshes the lists. Without it a run stayed frozen on screen, and could not be steered, until the window was reloaded.
- **Pages frozen in the background (`transport.ts`):** a phone or tablet freezes a page that is not on screen and kills its connections; back in the foreground the old `EventSource` often still reads as open, raises no error and never delivers again. So the stream is replaced, not waited for: on `visibilitychange` to visible after at least `HIDDEN_RECONNECT_MS` hidden, on `resume` and `pageshow` with a stale stream, and on `online`. The server sends the named event `iris://heartbeat` every 10 s (`web_server.rs`; a page cannot see the comment keep-alive), and a watchdog replaces a stream with no event for `STREAM_STALE_MS` while the page is on screen. A replaced stream reports a reconnect on its first `open`, which runs the recovery above. All of it lives in the page and only while something listens: timers do not run in a frozen page, a closed app has no connection, and the server sends heartbeats only down connections that are open, so an unused device costs nothing.
- **Pull to refresh (`src/lib/pullToRefresh.ts`):** a Svelte action on the session list's scroller. Iris's lists scroll inside the window, so the browser's own pull-to-refresh never fires, and an installed web app has no reload button. A one-finger touch drag downwards that starts with the list at `scrollTop` 0 shows an indicator and, released past the threshold, calls the sidebar's `onRefresh` (`refreshAll`, the same as `Ctrl+R`). Touch events only, so mouse and pen are unaffected; it is off while a project is being dragged, and a second pull is ignored while a refresh runs. The `touchmove` listener is not passive because it cancels the scroll once a pull is recognised.
- **Components:** `SidebarFrame.svelte` owns the pane width, the drag handle (pointer capture, keyboard control, double-click reset) and hiding; during a drag the width is applied at most once per animation frame and saved once on release. A hidden sidebar stays mounted, so search text and filters survive. `SessionSidebar.svelte` hosts the search box, agent chips (in an `OverflowRow`), the Pinned and Sessions sections, group headers, project drag-to-reorder and the session actions menu. `SidebarSessionRow.svelte` is one session row, `SessionStatusSymbol.svelte` its status symbol, `SidebarViewMenu.svelte` the grouping/ordering/filter menu, and `SidebarIcon.svelte` the inline icons.
- **Host selection (`src/lib/hostFilter.ts`, tests in `hostFilter.test.ts`):** `App.svelte` owns `hostFilter` (a host id, or `null` for All hosts) and changes it only through `setHostFilter`, which also saves it as `ui.hostFilter`. `HostFilterStrip.svelte` renders the header's **All** pill and one pill per entry of the host health list; exactly one has `aria-pressed="true"`, and clicking the selected host pill returns to All (`toggleHostFilter`). It adds no request: the pills render the health list `App.svelte` already loads. The All pill, the Accounts pill and the Settings gear do not shrink; the host pills sit in an `OverflowRow` that takes the remaining width.
- **Agent chips:** `layoutAgentChips` returns the chips in display order. With a host selected, or one host configured, that is the agents in configured order with no host shown. In the All hosts view of several hosts the chips are grouped by host in configured host order (the order of the host pills), each group introduced by a host label, and each chip's tooltip names its host. The agent filter is local to the sidebar and is not saved; `SessionSidebar` takes the chip it opens on as `initialAgentFilter`, read once when it is created. When the host selection changes, `agentFilterForHost` keeps the selected agent if it is on the new host, selects the host's first agent otherwise, and clears the filter for All hosts. Independently, `validAgentFilter` clears a filter whose agent has no chip (removed, or moved off the selected host), so the list is never empty behind a chip that is not on screen.
- **Agent shown at startup (`parseStartupAgentId`, `resolveStartupView` in `hostFilter.ts`):** a fixed choice made in Settings (`ui.startupAgentId`), not a memory of the last chip clicked: clicking a chip saves nothing. `App.svelte` resolves it once, when the configuration is loaded, together with the saved host selection, and hands the result to the sidebar as its first agent filter. An agent that is still configured is selected, and it wins over the saved host: a saved host that would hide its chip gives way to All hosts (in memory; the file follows on the next `ui` save). An unset or removed agent leaves the saved host as it is and opens on All agents. The control is a card of its own in `NewSessionDefaultsSection.svelte`, which shows a removed agent as "No longer available" with a **Clear** button. New sessions are affected only through the existing rule that the agent filter in effect is the preferred agent (`quickSession.ts`).
- **Scrolling rows (`OverflowRow.svelte`, `src/lib/overflowRow.ts`, tests in `overflowRow.test.ts` and `hostFilterSurfaces.svelte.test.ts`):** the agent chips and the host pills each sit in an `OverflowRow`, one row that scrolls sideways. Rules a change must keep:
  - *Constant height.* The scroller is `overflow-x: scroll` with a 4px scrollbar strip that is always reserved (`--iris-overflow-bar`); only the thumb appears, on hover or focus. Arrows are positioned over the row and the fade is a mask, so nothing changes size when the row starts or stops overflowing. `centered` adds the same 4px above, for a row in a vertically centred bar.
  - *Edges (`overflowEdges`).* Measured on scroll and by a `ResizeObserver` on the scroller and on its content. `data-overflow-left` / `data-overflow-right` on the row turn on the fade for that side, and an arrow button is rendered only for a side that hides items. The arrows are not tab stops: keyboard focus moving to an item scrolls it into view natively.
  - *Wheel (`wheelScrollTarget`).* The listener is added by hand as non-passive. It cancels the event only when it scrolls the row; at the end the wheel points to, with nothing hidden, for sideways movement, and with Ctrl held (text size, §8e) the event is left untouched.
  - *Current item.* The item marked `data-overflow-current` is scrolled into view whenever `revealKey` changes (`revealScrollTarget`), by setting the row's own scroll position, never `scrollIntoView`, which could move an ancestor.
- **Grouping logic (`src/lib/sessions.ts`, tests in `sessions.test.ts`):** `organizeSessions` sorts with `compareSessions` and returns groups in display order. A group marked `headless` is listed without a header and cannot be collapsed.
  - *Updated:* `recentRunCutoff` finds the unlabelled run of most recent sessions (ended at a pause of at least 30 minutes, never spanning a gap over 8 hours, aiming for about five sessions); everything older goes into `calendarBucket` ranges. Ranges always follow the calendar; the chosen ordering applies inside each range. The first range on screen is always `headless`. The first day of the week comes from the locale (`localeWeekStartDay`).
  - *Project / Agent:* groups are ordered by most recent activity, or by name when the ordering is Name or matches the grouping. The sidebar shows `GROUP_PREVIEW_COUNT` sessions per group until expanded and adds configured projects that have no sessions.
  - *Project order (`projectOrderMode`):* `manual` applies the saved `projectOrder` (`applyProjectOrder`); `recent` shows the automatic order as it is. The view menu's **Project order** section (only while grouped by project) and Settings → Sidebar switch the mode through `onProjectOrderChange(order, mode)`; Manual with nothing saved takes a first manual order as the saved order, whether it was chosen in the menu or in Settings (an effect in the sidebar, once the session list has loaded). That order is `seedProjectOrder`: the groups on screen as shown, completed from `allProjectKeys` (every project in automatic order, ignoring host, agent and search), so a project hidden at that moment still gets a place. There is no reset action: the automatic order is a mode, and a move in `recent` replaces the saved order.
  - *Moving a project (`handleHeaderPointerDown`, `handleHeaderKeydown`, `commitMove`):* pointer events on the group header, never HTML5 drag and drop. A drag starts after `DRAG_THRESHOLD_PX`, captures the pointer, and the insertion position is `insertionSlot` over the `[data-reorder-block]` wrappers (header plus sessions), so a drop on a neighbour's session rows counts. Moving is enabled whenever groups are on screen (grouped by project, no search), also with an agent or host selected: `reorderProjectKeys` keeps saved keys that are not on screen next to their saved neighbour. Only a group of the main list can be moved: the rows of the "other projects" drawer get no pointer or key handler. A move in `recent` mode saves `projectOrderAfterMove` (the order on screen plus the move, completed from `allProjectKeys`) together with `manual`, and shows a one-line note for `ORDER_NOTICE_MS`.
  - *Holding still (`holdOrder`, `holdGroupOrder`):* in `recent` mode the group order is frozen while the pointer is over the sidebar, a control in it has keyboard focus (`:focus-visible`; focus left behind by a mouse click does not count), or a drag is under way. The keys on screen are remembered when the hold starts, a group that appears during it is inserted after its nearest predecessor, and the wanted order is applied when the hold ends. Sessions inside a group are not held. It uses pointer and focus events only, no timer.
  - *Animation:* the group wrappers carry `animate:flip` for `GROUP_MOVE_MS`, and 0 under `prefers-reduced-motion`. `src/testSetup.ts` (Vitest `setupFiles`) supplies the `getAnimations` and `scrollIntoView` calls jsdom lacks, so any test that mounts the sidebar can reorder groups.
  - *Status:* Working, Failed, Unread and Done (see **Session Status Symbols & Unread** below).
- **Pinned and search:** pinned sessions are removed from the groups and listed in the Pinned section in the current ordering. A search replaces both sections with one flat list in the current ordering.
- **New project and reveal:** the `+` of the Projects header calls `onAddProject`, and `App.svelte` opens `AddProjectDialog.svelte` (§8d). After a project is added or jumped to, `App.svelte` passes `revealProject` (`{ key, seq }`); the sidebar clears the search text and agent filter, uncollapses the section and the group, marks the group header as selected until a session is picked, focuses it and scrolls it into view. While grouped by project the list is a drop target for folders (`data-folder-drop="projects"`).
- **Offline banner (`OfflineBanner.svelte`, tests in `offlineBanner.svelte.test.ts`):** shown while `errors` (the agents whose session list failed to load) is not empty. Its Retry button calls `onRetry` (the sidebar's `onRefresh`, `refreshAll` in `App.svelte`) and stays disabled, with a spinner and `Retrying…`, until the returned promise settles and at least `MIN_RETRYING_MS` has passed, so an attempt that is refused at once is still visible. A rejected promise also returns the button to `Retry`. Under `prefers-reduced-motion` the spinner is a still dot.
- **Menus:** the view menu is rendered under `<body>` (`portal` in `src/lib/menuKeys.ts`) and both menus are placed with `clampPopupPosition`, because the sidebar pane has a backdrop filter that would re-base `position: fixed` and clip them at narrow widths. The view menu opens below its button, or above it (bottom edge pinned, so an opened section grows upward) when it would not fit below and there is more room above, as for the button of a header near the bottom of the window. `moveMenuFocus` provides arrow-key navigation.

### Session Status Symbols & Unread

**Rule: a session row shows exactly one status symbol, and its color belongs to the state.** The agent color is never used for the symbol; it stays on the agent name of the detail line.

**Detail line order (`SidebarSessionRow.svelte`, comfortable density only).** When the row names its project (`showProject` and the session has one), the line reads: folder icon (`SidebarIcon name="folder"`, dimmed like the line's text, never agent-colored), project name, the inferred marker and git branch, then the agent (color dot and name, when `showAgent`), with the model label pushed to the right. The project and the agent both shrink and truncate, so neither pushes the other or the model out of a narrow sidebar. When the project is not named (under a project group header, or a session without a project) there is no folder icon and the agent leads, followed by the inferred marker and branch.

- **Files:** `src/lib/sessionStatus.ts` (which symbol, and the state in words), `src/lib/unread.ts` (unread decisions and seen markers), `src/lib/components/SessionStatusSymbol.svelte` (the drawings), `SidebarSessionRow.svelte` (slot, tooltip line, unread title, title sweep), `src-tauri/src/session_seen.rs` (storage). The two `.ts` modules are plain TypeScript with tests beside them; `sessionStatusRow.svelte.test.ts` mounts the row in every state.
- **Local-only session fields:** `SessionSummary` carries `activity`, `activityTool`, `failure` and `unread`. No gateway sends them and `SessionStatus` is unchanged: `App.svelte` adds them in `sessionsWithLiveStatus`, the list every sidebar consumer receives.
- **Run overlay (`overlayRunOnSession`):** a run Iris is streaming (`ActiveRunState`) decides the status: `waiting_for_approval` gives `needs_approval`; `queued` and `running` give `running` plus an activity; `failed` and `interrupted` give `error` with `failure` set to the run status. A completed or cancelled run leaves the gateway status alone.
- **Turns started elsewhere (`src/lib/remoteRunning.ts`, `src-tauri/src/running_sessions.rs`):** the gateway's session list has no "running" flag, so a turn started by another client or another agent's message would stay invisible. `pollRemoteRunning` in `App.svelte` calls `list_running_sessions`, which asks every configured agent's `GET /api/iris/sessions/running` in parallel and returns session keys; an agent that is offline, lacks the plugin or answers with an error contributes none, and nothing is shown as an error. `overlayRemoteRunning` then turns an `idle` or `archived` session into `running` (no `activity`, so it shows thinking) unless Iris streams that session itself, and never over a failure or a pending approval. `applyRemoteRunning` asks for one `refreshAll` when a listed turn ends (new messages to count, so the session turns unread) and once per listed session the sidebar does not hold yet. The check runs every 4 s while something is running elsewhere and every 12 s otherwise, one request per agent, as a self-rescheduling timeout so two checks never overlap, and is skipped while the document is hidden. Do not replace it with a faster fixed interval: this is the only background polling of the session list.
- **Working sub-state (`deriveRunActivity`):** `queued` while the run status is `queued`; `tool` while any entry of `toolCalls` is `running` (the most recently started one is named); `writing` while the last entry of `parts` is of kind `text`; otherwise `thinking`. A running tool wins over text streamed after it started.
- **Symbol (`resolveSessionIndicator`):** the first that applies of: waiting for approval, failed, queued, thinking, using a tool, writing, unread, archived, read. A session the gateway reports as `running` with no local run has no `activity` and shows thinking. The function also returns the label used for the symbol's `aria-label` and the tooltip's status line (`Failed` or `Connection lost`; `Using <tool>` with underscores and dashes turned into spaces, or `Using a tool`), and `sweep`, true for thinking, tool and writing.
- **Drawing (`SessionStatusSymbol.svelte`):** one component, inline SVG on a 16-unit grid in a fixed 16px slot, `currentColor` only. Colors are the theme tokens `--warn` / `--warn-glow` (approval), `--err` (failed), `--info` (queued and the three working states) and `--ok` (unread). A symbol has `role="status"` and an `aria-label`; a read session renders the empty slot with no role so titles stay aligned. A theme has to define those tokens and `--status-sweep`.
- **Title sweep:** the class `title-sweep` on the title paints a gradient clipped to the text (`background-clip: text` with a transparent text fill, so `currentColor` still resolves to the row's own text color, selected or not). Only paint changes; the row has the same box with and without it.
- **Reduced motion:** under `prefers-reduced-motion: reduce` every symbol animation is off and the sweep is removed. Shapes and colors must keep every state distinguishable without motion, so a new symbol may not rely on its animation to differ from another.
- **Ordering and grouping (`sessions.ts`):** `statusPriority` orders waiting for approval, running, failed, unread, read, archived. The Status grouping has the groups Working, Failed, Unread and Done (`statusGroup`).

**Unread.** A session is unread when the user marked it as unread, or when its message count is higher than the count last seen for it on this installation, it is not working (`isWorkingStatus`), and it is not on screen. "On screen" means selected, with the sessions view showing, Settings closed and the window focused (`onScreenSessionKey` in `App.svelte`, fed by the window `focus` and `blur` events).

- **Activity marker:** `messageCount`. `updatedAt` is not used for the decision, because renaming, pinning or archiving moves it without adding anything to read. It is stored with the marker only to pick which markers to drop first.
- **Seen markers (`reconcileSeenMarkers`):** a map of session key (`<agentId>:<sessionId>`) to `{ updatedAt, messageCount }`, plus the optional flags `manualUnread` and `heldInView` (below). An effect in `App.svelte` runs it whenever the session list or the on-screen session changes. A session without a marker gets one at its current values, so the first sight of a session (first launch, new host or agent, a session created elsewhere) counts as read. The on-screen session's marker follows its current values. A marker is lowered when the message count drops below it. The function returns the same object when nothing changed, which is what keeps the effect from saving on every pass.
- **Finishing a run:** `finalizeCompletedRun` reloads the session, which raises its message count. On screen, the marker follows and the session stays read. Off screen (another session selected, Settings open, or the window not focused) the count is above the marker and the session is unread until it is on screen again.
- **Marking by hand (`markSessionUnread`, `markSessionRead`):** the session menu item **Mark as unread** / **Mark as read** calls `handleUnreadToggle` in `App.svelte`, which only rewrites the session's seen marker; nothing is sent to a gateway and no timer is involved. `manualUnread: true` makes the session unread whatever its message count or status (a working session keeps its working symbol, since that ranks higher in `resolveSessionIndicator`, and gets the unread title weight). The mark is cleared when the session is on screen at a reconcile pass, the same moment its count is brought up to date. **Exception:** a session marked while it is the selected one also gets `heldInView: true`, and a held marker is left alone while that session stays selected (`selectedKey`, the fourth argument of `reconcileSeenMarkers`; it is the selection, not the on-screen key, so losing window focus or opening Settings does not end the hold). The first pass with another selection, or none, removes `heldInView`; the mark is then an ordinary one. **Mark as read** sets the marker to the session's current values and drops both flags. The item is not offered for a session that exists only locally (`localOnly`). The sidebar has no multi-selection, so the action applies to one session.
- **Marker on group headers (`hasHiddenUnread` in `SessionSidebar.svelte`):** a group header shows a dot in the unread color (`--ok`) while an unread session of the group is not listed: any of them when the group is collapsed, otherwise the ones cut off by `GROUP_PREVIEW_COUNT`. The header's `aria-label` says so too. The dot sits in the header's text line and does not change the row height.
- **Storage (`session_seen.rs`):** `session-seen.json` beside `config.json` (so it follows `IRIS_CONFIG_PATH`), read by `get_session_seen` and replaced by `save_session_seen` through a temp file and rename. The two flags are written only when true, so a file without marks has the shape it always had, and an older Iris build reads a newer file (it ignores the flags, and drops them on its next save). It holds no secret and is never sent to a gateway; the credential store is not involved. `App.svelte` loads it before the first session list, treats an unreadable file as empty, and saves 400 ms after the last change. Nothing is unread until the load has finished.
- **Pruning (`pruneSeenMarkers`, after every successful list load):** markers of agents that are no longer configured are dropped. For an agent whose request succeeded and returned fewer sessions than the page limit (`SESSION_PAGE_LIMIT`), markers of sessions missing from the list are dropped. An offline agent, or one with a full page, keeps its markers, because a session that is merely not listed still exists. Deleting a session removes its marker at once. Beyond `SEEN_MARKER_LIMIT` markers the ones with the oldest activity go first.
- **No gateway or plugin change:** everything above uses fields the session list already returns.
- **Dev check:** `pnpm run dev`, then open `/dev-checks/session-status.html`. It mounts the real sidebar twice (comfortable and compact) over invented sessions, one per state plus one without a project and one with long project and agent names, with buttons to change the grouping (`?group=none`, `agent`, `project` or `status` opens it in that grouping). It is not part of the production build.

Secrets are referenced by `secretRef` and resolved from the OS credential store (Windows Credential Manager via `keyring`) in Rust — raw keys are never written to `config.json`.

Hosts may optionally specify `hermesHome` (local Hermes data directory), `gatewayRestartCommand` (custom shell command for restarting a local Hermes `:8642` gateway; defaults to `hermes gateway restart`), and `gatewayRestartTimeoutSecs` (overall time allowed for a restart started from Iris, from the click until `/health` is healthy again; defaults to 300, minimum 30).

### Saving the config file (`save_config`)

Every writer goes through `config::save_config`, which writes a temp file and renames it over `config.json`. Before writing, it copies fields this version of Iris does not know from the file on disk into the new content, so a save never drops them (for example settings written by a newer version). Only the fixed-shape parts are merged: the top level, `ui`, `accountSwitcher`, and the entries of `hosts`, `agents`, `projects` and `sandboxes` matched by `id`. Values inside those are never merged, so a field holding a free-form map can still have keys removed, and a removed host, agent or project is not brought back. Known fields keep the order shown above and unknown fields follow them (`serde_json` is built with `preserve_order` for this).

`IRIS_CONFIG_PATH` names a config file to use instead of the platform default. It is a development aid: together with `IRIS_ALLOW_MULTI_INSTANCE=1` it lets a test window run against a scratch file without editing your real hosts and agents.

### Hosts, Agents & Projects Settings (`workspace_settings.rs`)

The Settings sections **Hosts & gateways** and **Agents & projects** edit `hosts`, `agents` and `projects` through the `settings_*` commands in `src-tauri/src/workspace_settings.rs`. The editing rules are plain functions over `IrisConfig` (unit-tested without a running app); the commands only apply, save and announce.

- **One save path:** `apply_and_save` holds the config write lock, applies the change to a copy, calls `save_config`, and only then replaces the in-memory config. A failed validation or write changes nothing.
- **Live update:** after every successful change Rust emits `iris://config-changed` with the complete new config. `App.svelte` takes it over, drops a host filter, selection or cached agent metadata that pointed at something removed, and reloads sessions and host health, so the sidebar, the chat's agent and folder controls and the header pills follow without a restart. The two section components do not use the shared section props for this reason: they load a `WorkspaceSnapshot` from `settings_get_workspace` and every command answers with the next one.
- **Ids:** generated from the name on creation (`unique_id`: lower-case slug, numbered on collision) and never changed afterwards. A new host's credential reference is `iris:host:<id>`; renaming a host changes neither.
- **Validation errors:** commands reject with `{ message, fields: [{ field, message }] }`. `src/lib/settings/workspace.ts` repeats the same checks so an error appears next to its field before a round trip; Rust stays authoritative.
- **Access tokens:** the webview learns only `tokenSet` (and the variable name for `env:` references). `settings_create_host`, `settings_set_host_token` and `settings_clear_host_token` write the OS credential store in Rust; no command returns a token. A token typed for a new host is stored before the config is written, so a credential store failure leaves no half-configured host. Removing a host deletes its stored token unless another host shares the reference. `env:` references are read-only in the UI.
- **Connection test (`probe_connection`):** `settings_test_host_connection` checks an address and token without saving. `GET /health` (no token) decides `unreachable` or `not_a_gateway`; `GET /health/detailed` with the token decides `token_rejected` (401/403 with a token), `token_required` (401/403 without one), `degraded` or `healthy`. A gateway without `/health/detailed` (404/405) has its token checked through `GET /api/sessions?limit=1`. With no token entered, the token already stored for the host being edited is used. The probe uses its own short timeouts (4 s connect, 8 s total).
- **Removing a host:** refused while agents reference it unless the caller says what happens to them: remove them, or move them to another host (refused when that would put two agents on the same host and profile). `accountSwitcher.hostId` is cleared when it named the removed host.
- **Agents:** one agent per host and profile. `defaultProject` is stored as a folder path, as before.
- **Projects:** a project is `{ id, name, path, defaultAgentId }` and is not tied to a host; the host chosen in a form only decides where the folder is looked for (§8d). Names and folders are unique. `defaultAgentId` must name a configured agent or be empty; removing an agent (directly, or with its host) clears it on every project that named it. Renaming a project renames its key in `ui.projectOrder`; changing its folder updates every agent whose `defaultProject` was the old folder; removing it clears or reassigns those agents' `defaultProject` and drops its key from `ui.projectOrder`.
- **Profile suggestions:** the `:8642` API has no endpoint that lists profiles. `settings_list_host_profiles` therefore lists the sub-folders of `<hermesHome>/profiles` for a gateway on this computer (loopback address or explicit `hermesHome`) and returns nothing for remote hosts; the UI adds the profiles other agents on that host already name and always accepts free text.
- **Live status:** the hosts section calls the existing `get_hosts_health` every 10 seconds, only while the section is mounted, visible and the window is not hidden. Nothing in either section runs while Settings is closed.
- **Frontend files:** `src/lib/settings/workspace.ts` (pure logic, tests in `workspace.test.ts`), `workspaceIpc.ts` (command wrappers and the event listener), `WorkspaceField.svelte` (labelled field with inline error), and `sections/HostsGatewaysSection.svelte` and `sections/AgentsProjectsSection.svelte`.

### Session Project Resolution & `Unassigned`

- **New sessions (`+ New` / `Ctrl+N` / `/new` / project group `+`):** Iris resolves `cwd` in order: explicitly chosen folder → project currently in view → `agent.defaultProject` → omitted (unassigned). Both the frontend (`startPendingSession`, `withPendingFolder`) and Rust `GatewayClient::create_session` enforce the `agent.defaultProject` fallback, which is why the folder control offers **Agent default** rather than **No folder** for an agent that has a default folder. Changing the agent beside the composer preserves a pre-filled or user-chosen project folder and only switches the folder when it was following the previous agent's default (§6b). When a gateway does not echo or persist `cwd` on `POST /api/sessions` (for example without `iris-gateway-bridge`), `GatewayClient` preserves the requested `cwd` on the returned session (marked `projectInferred: true` until the gateway confirms it) and persists it in a nested JSON map in `session-folders.json` beside `config.json` across refreshes, restarts, and forks, pruning entries on delete, on full unfiltered list responses for orphaned ids, and whenever the gateway / local `state.db` records a real `cwd` or `git_repo_root`. `get_session` and `patch_session` use a single-row primary-key lookup against local `state.db` rather than scanning the full table. `iris-gateway-bridge` hooks `POST /api/sessions` via both known handler names and `_http_route_table`.
- **Existing sessions & read-only `state.db`:** Iris reads local `state.db` strictly in read-only mode (`SQLITE_OPEN_READ_ONLY`) and never mutates it. When a session has recorded `git_repo_root` or `cwd`, Iris maps it to the longest matching `projects[].path` (or folder basename) with `projectInferred: false`. When both are empty and `agent.defaultProject` is set, Iris derives the project from `agent.defaultProject` and sets `projectInferred: true` so the sidebar and header visibly mark it as inferred.
- **What `Unassigned` means:** A session shows **Unassigned** when Hermes recorded no working folder (`cwd` and `git_repo_root` are both empty) and the session's agent has no `defaultProject` configured in `config.json`.

### Deploy / Reload Banner (`build.rs`, `deploy.rs`, `DeployBanner.svelte`)

- **Build-time stamping (`src-tauri/build.rs`):** Stamps `IRIS_BUILD_SHA`, `IRIS_BUILD_DATE`, `IRIS_UI_SOURCE_SHA`, `IRIS_RUST_SOURCE_SHA`, `IRIS_PLUGIN_SOURCE_SHA`, and `IRIS_REPO_DIR` into the compiled binary (falling back to `"unstamped"` when git is unavailable) with targeted `.git/HEAD` rerun hints.
- **Backend status & actions (`src-tauri/src/deploy.rs`):** Exposed via `get_deploy_status`, `reload_or_restart_app`, `restart_local_gateway`, and `dismiss_deploy_error`. Compares stamped SHAs against the local checkout, checks whether a newer release binary exists on disk, detects `plugins/iris-gateway-bridge/` drift or local gateway health issues, and tracks in-flight active runs. Packaged binaries without a local checkout degrade cleanly to all-false.
- **Rebuilding from the running release binary:** Iris normally runs from `src-tauri/target/release/iris.exe`, the same file the build replaces, and Windows refuses to delete or overwrite a running executable. Before building, `rebuild_release_binary` compares `current_exe()` with the release binary path (canonicalized, case-insensitive on Windows) and, when they match, renames the running file to a sibling `iris.old-<pid>-<unix-seconds>.exe`, which Windows permits within one volume. The same code runs on every platform. If the build fails or produces no binary, the file is renamed back (only when no new `iris.exe` exists) so the checkout stays launchable, and the build's own error is shown. If the rename itself fails, the build is not started and the banner shows an error saying what to do. Leftover `iris.old-*` files are removed best-effort at startup and before each rebuild; one still held by a running instance is skipped and removed on a later pass.
- **"Newer binary on disk" baseline:** the running executable's modification time is captured once at startup (`DeployManager::running_exe_mtime`, falling back to process start time). It is not re-read from `current_exe()`, because after a rename-aside that path names the freshly built binary rather than the running image.
- **When the banner asks for a gateway restart (`evaluate_staleness`):** a restart prompt must be something a restart can clear.
  - *Plugin:* when an installed `iris-gateway-bridge` directory exists in the Hermes home, the only test is a byte comparison of every file a sync would copy (top-level, non-hidden files) against the checkout. The stamped `IRIS_PLUGIN_SOURCE_SHA` is consulted only when no installed copy exists and `hermesHome` is set explicitly, so that a sync would install one. Nothing about plugin state is kept in memory, so the answer is the same after an Iris relaunch.
  - *Health (`classify_gateway_health`):* each probe is classified as `Healthy`, `Transitional` (status or `gateway_state` mentions starting, restarting, draining, stopping), `Unhealthy` (error, failed) or `Offline`. Only `Unhealthy` and `Offline` ask for a restart. `degraded` counts as `Healthy`, in either field: it is what Hermes reports while the API serves and something beside it is wrong (a messaging platform that failed to connect, disk space), the answer itself came from the API, and a restart cannot fix a missing credential. Treating it as unhealthy also kept a finished restart on "still starting" for good, because that state only clears on `Healthy`. What is wrong is carried in `HostHealthStatus.issues` (`platform_issues`: failed platforms with their reason, cut short) and shown in the tooltip of the host's amber dot. The banner names the host (`localGatewayHostName`) and says that agents on other hosts are not affected: the gateway a copy of Iris can restart is the one on the machine Iris runs on, which for the web app is the server, not the device in the user's hand. An HTTP 401 from `/health/detailed` (`auth_error`) counts as `Healthy`: the API server is up and a wrong API key is not fixed by restarting. An unknown status word is not a reason to restart either.
  - *Restart in flight:* while a restart started from Iris is being tracked, `gatewayNeedsRestart` is always false.
- **Local gateway restart contract (`restart_local_gateway`):**
  - *Success is health, not the command's exit.* Iris syncs the plugin, launches the restart command, and then probes the local gateway about once per second (`GATEWAY_RESTART_POLL_INTERVAL`). The restart has succeeded when the gateway is `Healthy` after having been seen `Offline` or `Transitional`. If it was never seen down, a healthy answer is accepted only once the command has exited successfully and `GATEWAY_RESTART_SETTLE` (10 s) has passed, so the old process is not mistaken for the new one.
  - *The command is never killed.* A helper thread waits on it for as long as it runs. Its stdout and stderr go to a uniquely named temp log file, never to pipes (the gateway process it spawns inherits the handles, and a pipe would never reach EOF). A non-zero exit is reported as a failure with the last lines of that log, whenever it arrives.
  - *Budget:* `GATEWAY_RESTART_BUDGET` (5 minutes) per restart, overridable per host with `gatewayRestartTimeoutSecs`. Stopping the old gateway, the restart command and a cold boot together can take several minutes.
  - *Stages* (`DeployStatus.gatewayRestartStage`, with `gatewayRestartElapsedSecs`): `preparing` (sync and launch), `stopping` (the old process still answers `/health`), `starting` (the port has stopped answering), and `still_starting` (see below). `restartingGateway` is true for the first three.
  - *Budget expiry:* if the gateway is still down or booting, the result is `still_starting`, not an error. The restart stays in flight: the action is rejected by the backend and not offered by the banner. Each `get_deploy_status` call reconciles this state and clears it as soon as the gateway is `Healthy`; dismissing the notice also ends it. If instead the gateway never went down, or came back unhealthy, the restart is reported as failed.
  - *No double restarts:* a new restart is refused while one is in flight and also while the previous restart command is still running, because a second `hermes gateway restart` stops the gateway the first one is starting.
  - *Testability:* `RestartWait::observe` is the pure decision step (elapsed time, command state, probe); `drive_restart_wait` is the loop with the probe, command state, clock and sleep injected, so tests run it with a scripted gateway and a fake clock.
- **One update check for every surface:** `get_deploy_status` is the only update check. `DeployBanner` is its only caller and reports each answer through its `onStatus` prop; `App.svelte` keeps the latest answer and the time it arrived, and the status bar (§8b) renders from that. Do not call `get_deploy_status` from a second place or add another timer. Fields added for the status bar: `commitsBehind` (`git rev-list --count <build>..HEAD` in the checkout, cached in `DeployManager::behind_cache` and recomputed only when the checkout's head changes; `None` for an unstamped build or when git cannot answer), `repoHeadVersion` (the `[package]` version in the checkout's `src-tauri/Cargo.toml`) and `runningExeModifiedSecs`. "Latest" means the head of the local checkout, the same thing **Rebuild & Restart** builds; nothing is fetched from a remote.
- **Bringing a dismissed banner back:** `DeployBanner` takes `revealRequest`, a counter. Increasing it clears the dismissal and checks again at once. The status bar's update marker does this.
- **Top banner (`src/lib/components/DeployBanner.svelte` + `src/lib/deploy.ts`):** Polls lazily (pausing when hidden), warns when runs are active with inline confirmation, reloads the WebView directly for UI-only dev changes, runs `pnpm run tauri build --no-bundle` and relaunches for release/Rust updates, and syncs `iris-gateway-bridge` + restarts the local gateway in one click.

---

## 5. Model Picker

**Rule: every place where the user chooses a model renders `src/lib/components/ModelPicker.svelte`.** Do not add a `<select>` of models or copy the picker's markup into a surface.

- **One component:** `ModelPicker.svelte` is a trigger button showing the current choice plus the popover it opens (`ModelPickerPopover.svelte`, a non-modal `role="dialog"` with no backdrop, used only through `ModelPicker`). Grouping, collapsing, search, favorites, the not-connected badge and keyboard handling live there once.
- **Surfaces:**

  | Surface | File | Model list comes from | No-selection row |
  |---|---|---|---|
  | Composer bar (and `/model`) | `ChatWorkspace.svelte` | the session's agent, cached per agent in `App.svelte` | **Agent default**, only in a new session that has not sent its first message; an existing session always has a model |
  | Settings → Agents, **All agents**: default model and each fallback | `settings/sections/AgentsSection.svelte`, `settings/agents/FallbackModelsList.svelte` | the union of every reachable host (`mergeModelOptions`) | **Each agent's own default** (default model only) |
  | Settings → Agents, one agent: default model and each fallback | `settings/agents/AgentModelCard.svelte`, `FallbackModelsList.svelte` | that agent | the inherited value, shown model first with a muted **inherited** or **host default** |

- **The surface owns the data.** The picker makes no gateway request. A surface passes `options` (the `GET /api/model/options` answer of the agent it is about), `loading`, `loadError`, `onRefresh`, the shared `favorites` list with `onToggleFavorite`, and the current choice with `onSelect`. The surface reloads `options` when its host or agent changes. The popover renders the loading, failed (reason plus **Try again**) and empty states itself; the no-selection row and favorites stay usable while the list is unavailable.
- **Props that differ per surface:** `defaultOption` (`{ label, hint, model?, provider?, triggerOrder? }`) adds the no-selection row as the first row, and `onSelect(null)` reports it; `triggerOrder: 'model-first'` shows the resolved model first and the label after it in muted text (an inherited value). `disabledModels` (`{ provider, model, reason }[]`) lists models that cannot be picked here; their rows are disabled and show the reason (a fallback list passes the default model and its other entries). `unset` says that nothing is chosen yet and no model stands in for it (a new fallback row): no row is marked and the header reads "None selected". In `defaultOption`, `model` is the model that choice currently resolves to, shown beside the label. With it, nothing in the list is marked while no model is chosen; without it the gateway default is marked (`resolvePickerSelection`). `showReasoning` shows the reasoning effort control (composer only: nothing else can carry the value), and `reasoningEffort` is the level already chosen for what is being picked for (see **Reasoning effort** below). `title`, `activeLabel` ("active" in the composer, "selected" elsewhere), `sourceNote` (whose models are listed), `prefer` (`above` or `below`), the trigger's classes, `placeholder` (trigger text while no model is chosen and there is no no-selection row), `triggerSize` and `showProvider` (the provider beside the chosen model; left out when it only repeats the lab's name), and `focusOnClose` (the composer sends focus back to its text box instead of the trigger).
- **Positioning:** the popover is rendered under `<body>` (`portal` in `menuKeys.ts`) with `position: fixed` and `z-index` above modal dialogs, so neither an ancestor's `overflow` nor an ancestor's `backdrop-filter` (every dialog has one, which would re-base fixed coordinates) can clip or misplace it. `computePopoverPlacement` places it from the trigger's bounding rectangle on open, on window resize and when a pane behind it scrolls: on the preferred side, flipped to the other side when the preferred side has less than `POPOVER_COMFORTABLE_HEIGHT` and the other has more room, with width and maximum height clamped to the window so it scrolls internally.
- **Inside a dialog:** the popover listens for `Esc` on the window in the capture phase and stops the event, so the dialog or Settings view underneath (closed by `App.svelte`'s window handler) stays open. A pointer press outside the popover closes it. On close by `Esc` or by a pick, focus returns to the trigger. Because the popover is outside the dialog's DOM subtree, a click in it does not reach the dialog's backdrop handler.
- **Logic module:** `src/lib/modelPicker.ts` is plain TypeScript with no Svelte or DOM dependency (tests in `modelPicker.test.ts`). It owns provider sorting (connected first), the full model list per provider (`models`, falling back to `featuredModels`), search filtering with auto-expansion, the chosen-model marker, the trigger text (`describePickerSelection`), popover placement, and favorites (toggle, sanitize on load, resolve against the gateway's current offer).
- **Component tests:** `src/lib/components/modelPickerSurfaces.svelte.test.ts` mounts the picker and the settings section in jsdom (`// @vitest-environment jsdom` at the top of the file; every other test file runs in Node) with `getModelOptions` mocked. `vite.config.ts` selects Svelte's browser build while Vitest runs. The composer's picker is mounted inside the chat view by `sessionSetupControls.svelte.test.ts`. A new surface gets a block in one of the two.
- **Adding a surface:** load the agent's `getModelOptions` answer in the surface (reload on agent change), render `ModelPicker` with it, pass the favorites list `App.svelte` owns and its toggle handler, and add a row to the table above.
- **Reasoning effort (`src/lib/reasoningEffort.ts`, tests in `reasoningEffort.test.ts`):** the levels are `none` (Off), `low`, `medium` (Med) and `high`; there is no "leave it to the gateway" choice. `resolveReasoningEffort` turns a missing, empty or unknown value into `medium` (`DEFAULT_REASONING_EFFORT`) and keeps any value that names a level, which is how everything stored before this rule is read.
  - *Control:* on every open the popover starts on `resolveReasoningEffort(reasoningEffort)`, so a level clicked without picking a model is not kept. A picker with `showReasoning` always reports a level in `ModelPickerSelection.reasoningEffort`; a picker without it reports none, and its surface sends none.
  - *Sending:* the level travels as `model_options.reasoning_effort` of `POST /api/sessions/{id}/model`, together with the model. The composer picker sends it on every pick. A new session gets it with its first message (§6a).
  - *Remembering:* the gateway does not report a session's level, so `App.svelte` keeps it: on the pending session until the session exists, then in `sessionEfforts`, a map of session key to level stored in `session-state.json` (§6a). Only levels other than `medium` are listed, the map is capped at `SESSION_EFFORT_LIMIT` entries (oldest choice dropped first), and deleting a session removes its entry. A session Iris has no entry for shows and sends `medium`.
- **Collapsed by default:** the set of expanded provider slugs is component state reset on every open. With a search query the module returns only matching providers, all expanded; with no query, expansion follows that set.
- **No filtering of the gateway's answer:** every provider and every model from `GET /api/model/options` is listed. Providers that are not connected are sorted last and badged, never hidden.
- **Favorites storage:** one list for every picker. A favorite is `{ provider, model }` (provider slug plus model id) and applies across all agents. Favorites live in `ui.favoriteModels` of the user config file and are written through the existing `save_ui_preferences` command; `App.svelte` owns the list and always sends the complete `ui` object, so saving the session dials never drops favorites and vice versa. Nothing is kept in browser storage. A favorite the current gateway does not offer is kept and rendered as unavailable (not selectable, still removable), because another agent's gateway may still offer it.

---

## 5a. Model Names and Logos

**Rule: a model is only ever shown through `src/lib/components/ModelLabel.svelte`, and only `src/lib/modelDisplay.ts` turns a model id into words.** No component prints a model id or formats one itself. The raw id stays the value for every request, config entry, favorite and comparison; only the display changes.

- **Display module (`src/lib/modelDisplay.ts`, tests in `modelDisplay.test.ts`):** plain TypeScript.
  - `describeModel(id, { provider?, displayName? })` returns `{ id, lab, labName, icon, name, stamp, via }`. Results are cached per id.
  - `labelModels(refs)` and `labelModelIds(ids, provider?)` label the models of one list and add a `tag` where two entries would read the same.
  - `modelDisplayName`, `modelAccessibleName` (lab plus name, for `aria-label`) and `modelTooltip` (raw id plus provider) are for text that cannot hold an icon.
  - `modelMatchesSearch` is what the picker search uses: every word of the query must occur in the raw id, the readable name or the lab name.
  - `describeProvider(slug, models)` picks the logo of a provider row.
  - `MODEL_ICONS` is the table that says which logo a model gets (see **Which logo** below).
- **How the lab is decided, in order:** the vendor segment of the id when it names a lab (`anthropic/…`, `vendor:model`, a cloud `region.vendor.model` id); then the model family (`FAMILY_LAB`, keyed by the leading word of the id); then the provider, but only one marked `firstParty` in `PROVIDERS` (it serves only its own lab's models). Otherwise the lab is `null` and the neutral icon is used. A reseller or router never decides the lab.
- **Which logo (`MODEL_ICONS`, the one table to change):** the logo is the product's own where it has one, in full colour.
  - `MODEL_ICONS.family` is looked up first, by the leading word of the id: `claude` is the Claude mark, `gemini` the Google Antigravity mark, `grok` the Grok mark, and likewise Gemma, Kimi, Nova and Hunyuan.
  - `MODEL_ICONS.lab` gives the logo of every other model of a lab. Anthropic's is the Claude mark and xAI's the Grok mark; the Anthropic and xAI marks are not bundled.
  - The provider is never consulted, so a model offered through a router or a cloud keeps its own logo (`anthropic/claude-…` through a router shows Claude).
  - A family logo applies only to the lab that publishes the family. An id whose vendor segment names another lab (`nvidia/llama-…`) takes that lab's logo.
  - The accessible name stays the lab's name (`LABS`), whichever logo is drawn.
- **Provider logos (`PROVIDERS`):** a rule names the lab behind a provider slug, a logo of the service's own, or both. A rule with only a lab shows `MODEL_ICONS.lab` for it, so a group header matches its rows; the Gemini and Google providers show the Antigravity mark like the Gemini rows. A provider without a rule takes the logo its models share, the lab's logo when they are one lab's with different logos, and the neutral icon otherwise.
- **How the name is derived:**
  1. Brackets (`[1m]`), an `@suffix`, a cloud revision suffix (`-v1:0`), `provider:model` prefixes, a trailing `:tag`, path segments and a region/vendor dot prefix are split off. Context and tag suffixes are kept as trailing words; prefixes become `via`.
  2. Date stamps are removed from the tokens and kept as `stamp`: `YYYYMMDD`, `YYYY-MM-DD`, `YYMMDD`, `MMDD`, `YYMM` and `latest`. The first token is never treated as a date.
  3. A leading company word (`amazon-…`) and the word `claude` are dropped. Family names that are also the lab's name (Gemini, GPT, DeepSeek, Grok, Kimi, GLM, Qwen, MiniMax) stay, because they are the model's name.
  4. Two short digit groups in a row become one version (`5-2` → `5.2`). An older id with the version first (`claude-3-5-haiku`) is reordered so the tier leads.
  5. Each token is cased: `WORDS` holds brand and acronym casing; sizes and single-letter versions are upper-cased (`120B`, `1M`, `K3.1`); everything else is capitalised.
  6. Families whose official name is hyphenated keep the hyphen (`GPT-6.2 Sol`, `GLM-5.3`, `DeepSeek-V4 Pro`, `Phi-4`); the o-series stays lower case (`o4-mini`); `NAME_OVERRIDES` holds the few official names the rules cannot produce.
- **A name supplied by the gateway** (`displayName`) wins over the derived name when it is usable (not the id again, no path characters, not overly long). `GET /api/model/options` lists model ids only today, so every name is currently derived; pass `displayName` through when a gateway starts sending one.
- **Collisions:** entries of one list with the same name get the first of these that tells all of them apart: the date stamp, the provider (name, else slug), the routing prefix, the raw id. An entry without that detail stays plain (the undated build next to a dated one). List owners compute the tags and pass `tag` to `ModelLabel`: the picker per provider group (over the provider's whole list, so a search never changes a name) and for Favorites, the settings favorites list, and the sidebar over the distinct model ids of its sessions.
- **`ModelLabel.svelte`:** props `model`, `provider`, `providerName`, `displayName`, `size` (`dense` for the sidebar and composer bar, `normal` elsewhere), `tag` and `class`. Text size and colour are inherited from where it is placed. The raw id (and provider name) is the `title` tooltip and `data-model-id`; it is never visible text.
- **`LabIcon.svelte`:** one logo as an inline `<svg>`, sized in `em` with a 12px floor. Every logo is drawn in the same square box with no backing shape, so the set reads as one family. With a `label` it is `role="img"` named after the lab or service; without one it is decorative. The name is never rendered as text. `muted` draws it grey and faint (a provider that is not connected). A drawing that defines gradients, masks or filters gets ids unique to each copy (`scopeSvgIds` with the component's `$props.id()`), so copies never share them.
- **Colour and dark surfaces:** one rule for the whole set, and no chip behind any logo.
  - A logo is drawn in its official colours.
  - A mark that is officially black with a white variant (OpenAI, Grok, Z.ai, Ollama and others) is bundled as a file that draws with `currentColor`. It is the black mark on a light theme and the white one on a dark theme. The same holds for dark lettering inside a colour logo (Kimi, AWS).
  - A colour too dark to see on a dark surface is listed per logo in `DARK_FILLS` (`labIcons.ts`) and drawn through `var(--logo-dark-fill, <official colour>)`. A theme with a dark surface sets `--logo-dark-fill: currentColor` (`dusk.css` does); a light theme leaves it unset and the official colour is used.
  - No logo paints a fixed black or white.
- **Logos (`src/assets/lab-icons/`, registry in `src/lib/labIcons.ts`):** unmodified SVG files from Lobe Icons (`@lobehub/icons-static-svg`, MIT; the licence text, the source and a table of every file are in that folder's `README.md`). The colour file is taken where the package has one, the plain file for the black-or-white marks. Each is imported by name with `?raw`, so only the listed files are bundled and nothing is fetched at run time; there is no icon package dependency. `labIcons.test.ts` fails when a file is not imported, is not listed in the README, is not on a 24 by 24 view box, references anything outside itself, paints a fixed black or white, or when a logo without colour is not in its `INK_ICONS` list. The neutral icon is Iris's own drawing.
- **Dev check:** `pnpm run dev`, then open `/dev-checks/model-logos.html`. It draws every logo at 12, 14, 16 and 24 pixels, model labels of each family and provider headers, on the theme's surface and on a light one. It is not part of the production build.
- **Unknown ids:** in a development build `describeModel` logs each id without a lab once (`console.debug`, prefix `[modelDisplay]`), which is the list to extend the tables from.
- **Extending:**
  - *A new family of a known lab:* add the leading word to `FAMILY_LAB`.
  - *A new lab:* add it to `LabId` and `LABS`, its vendor spellings to `VENDOR_LAB`, its families to `FAMILY_LAB`, its logo to `MODEL_ICONS.lab`, and the file as described in `src/assets/lab-icons/README.md`.
  - *A product logo for a family:* add the file, then the leading word to `MODEL_ICONS.family`.
  - *A provider logo:* add a rule to `PROVIDERS` (and `SERVICE_NAMES` when the logo is a service's own).
  - *A wrong name:* fix the rule if it is general, otherwise add the id (without prefix, date and tags) to `NAME_OVERRIDES`.
  - Add a row to the tables in `modelDisplay.test.ts` in every case; the logo tables there include the reseller cases.
- **Guard tests:** `modelDisplaySites.test.ts` reads the source of every component and fails when markup prints a model id, or puts one in `title`, `aria-label` or similar, without going through the helpers above. `components/modelLabel.svelte.test.ts` mounts the label, the picker and a sidebar row in jsdom and checks that no raw id is visible text.

---

## 5b. Session Model Choice

**Rule: the model the user picks for a session is kept by Iris, sent with every run of that session, and is the model the session shows.** Do not rely on the gateway to remember it, and do not start a run for a session through any path other than `GatewayClient::start_run`.

- **Why Iris keeps it:** `POST /api/sessions/{id}/model` stores a model lock on the gateway, but `POST /v1/runs`, the path every turn uses, does not read that lock. It serves a run with the `provider` and `model` the run request names and falls back to the agent's default model when the request names none. The session's `model` in `GET /api/sessions` is the model of the last turn, so it follows the run back to the default. Only the fallback endpoint `POST /api/sessions/{id}/chat/stream` honours the lock. The gateway's fork route copies the transcript but not the lock.
- **Storage (`src-tauri/src/session_models.rs`):** `session-models.json` beside `config.json` (so it follows `IRIS_CONFIG_PATH`), written as temp file plus rename on every change. It holds model and provider ids only, no credential, and is never sent to a gateway as a whole. A missing or damaged file is an empty store.

  ```json
  {
    "version": 1,
    "sessions": {
      "local-root": {
        "sess-1": {
          "model": "alpha-large",
          "provider": "provider-alpha",
          "modelOptions": { "reasoning_effort": "high" },
          "updatedAt": 1700000000
        }
      }
    }
  }
  ```

- **When a choice is recorded (`GatewayClient`, all in Rust):**
  - `set_session_model`, after the gateway has accepted the request. A refused choice (unknown session, a model that cannot be routed) is not recorded and the error reaches the picker. `model_options` (the reasoning effort) is stored with it.
  - `create_session`, when the request carries a starting model.
  - `fork_session`, which copies the choice of the forked session to the fork. This also covers the automatic fork made when a message is sent in a session that is not writable.
  - A session whose `parent_session_id` names a session with a choice, and that has none of its own, takes over the parent's the first time it is listed or fetched (`SessionModelStore::inherit`). That covers a fork made elsewhere and a session the gateway continued under a new id. The copy is made once; later changes to either session do not affect the other.
- **How it is applied:**
  - *Runs:* `start_run` passes the body through `SessionModelStore::apply_to_run_body`, which adds `model`, `provider` and the stored `model_options` for the body's `session_id`. A body that already names a model or provider, or a session without a choice, is sent unchanged. Because the model travels with every run, nothing needs to be re-applied after a gateway restart, a reconnect or an account switch.
  - *Display:* `finish_session` wraps `normalize_session` for every session Rust returns (list, get, patch, create, fork) and replaces `model` and `provider` with the choice. The sidebar row, the composer's model button and the status bar read those fields, so they show the model the next turn will ask for. The frontend holds no second copy and needs no logic for this.
- **What the user still sees of the served model:** `run.completed` reports the model that served the turn (`ActiveRunState.servedModel`), which `overlayRunOnSession` and the composer show until the finished turn has been reloaded from history. If the gateway's fallback chain served the turn with another model, that model is visible for that moment; the session then shows the choice again, which is what the next run asks for. A choice whose provider is no longer signed in fails the run with the gateway's error instead of being served by the default.
- **A session without a choice** sends no model, runs on the agent's default, and shows what the gateway reports.
- **Removal:** deleting a session through Iris removes its choice. Choices are not pruned against the session list, because a session missing from one list answer still exists; instead each agent keeps at most `SESSION_MODEL_LIMIT` (2000) choices and the least recently chosen are dropped beyond that.
- **Pending sessions (§6a):** before its first message a new session exists only in Iris and its model is kept on the pending session. `sendFirstTurn` creates the session with that model (recorded by `create_session`) and applies its reasoning effort (the level picked, else `medium`; §5) with `set_session_model` before it starts the run.
- **Tests:** `session_models.rs` (store, restart, inheritance, run body), and `a_chosen_session_model_is_sent_with_every_run_and_survives_refresh_restart_and_fork` in `gateway.rs`, which runs the client against a scripted gateway that, like the real one, reports its default model on the session and serves each run with what the run names.

---

## 6. New Session Defaults

- **Storage:** `ui.newSessionDefaults` is `{ hostId, agentId, projectId, autoName, namingModel }`, each optional (`config.rs` `NewSessionDefaults`). `autoName` is written only when it is `false` (naming is on by default) and `namingModel` is a `{ provider, model }` pair; both belong to session naming (§6b). `projectId` is a `projects[].id`. The default model is not part of it any more: it lives in `agentSettings` (§6c), and a `model` key found in an older file is migrated there (§4). Ids are stored as given and are not validated against the roster on save, because the roster can change later anyway.
- **Saving:** the dedicated command `save_new_session_defaults` writes only this object, through the same `save_config` path as every other setting (temp file plus rename). It trims ids and drops blank or half-filled values. `save_ui_preferences` still replaces the rest of the `ui` section, and treats a payload without `newSessionDefaults` as "not sent": `UiPreferences::carrying_over` keeps the stored value. A caller that saves sidebar dials or favorites therefore never has to know about this field.
- **Logic module:** `src/lib/sessionDefaults.ts` is plain TypeScript (tests in `sessionDefaults.test.ts`). `resolveNewSessionPrefill` decides what a new session starts with. For each field the order is: the explicit context of the click (the `+` on a sidebar group, an agent filter, `/new` in a chat), then the saved default, then the behavior that existed before defaults (agent and project of the session in view, then the first agent). The project in view is only carried over when the new session stays on the same agent. Since §6c, `App.svelte` (`startNewSession`) takes the project and agent from `planNewSession` instead, which adds the project's own agent and uses the same saved defaults; the result becomes a pending session with `startPendingSession` (§6b).
- **Missing values fall back silently:** a default naming a removed host, agent or project resolves to nothing and the next step in the order applies. `describeNewSessionDefaults` reports each field as `unset`, `ok`, `missing`, or (model only) `unknown`, and the Settings section shows `missing` as "No longer available".
- **Default host and agent:** the default agent wins when it exists; otherwise the first agent on the default host. Choosing a host in Settings clears a default agent that lives on another host (`withDefaultHost`).
- **Default model:** not part of these defaults; it is an Agents setting (§6c). It cannot be validated until an agent's `GET /api/model/options` answer is known, so it is applied to the new session in view after that answer arrives, and only if the gateway offers that provider and model (`withDefaultModel` in `sessionSetup.ts`, given the answer of `resolveSessionStartModel`; one effect in `App.svelte`). Changing the agent beside the composer withdraws a default that was applied automatically and re-evaluates it for the new agent; a model picked by hand, or an explicit choice of **Agent default**, is left alone (`PendingSession.modelChosen`). When the request fails, the session stays on the agent's own default.
- **Settings section (`src/lib/settings/sections/NewSessionDefaultsSection.svelte`):** asks one agent's gateway for its models (the agent new sessions would start on) when the section is shown and when that agent changes, only to mark favorites that agent no longer offers. There is no timer, and nothing runs while Settings is closed. In place of the old default-model control it has a card that points to **Agents**.
- **Favorites:** the same section lists `ui.favoriteModels` with move up, move down and remove (`moveFavorite`, `removeFavoriteAt`). It edits the list `App.svelte` owns, the same list the model picker stars write to, so both views always agree.
- **Dev check:** `pnpm run dev`, then open `/dev-checks/settings-sections.html` (add `?missing=1` for defaults that no longer exist, `?agents=1` for saved agent model settings, some of them stale). It mounts the New session defaults, Agents and Keyboard shortcuts sections (so also the shared model picker of §5) over an invented roster, with a button that prints what a new session would start with, with a faked backend, one agent of which is offline. It is not part of the production build.

---

## 6a. Pending Sessions and Empty-Session Cleanup

**Rule: a session is created on the gateway when its first message is sent, not when the new session is opened.** Until then it is a *pending session* that exists only in Iris, so a session that never gets content leaves nothing on any gateway or disk and can be dropped by forgetting it.

- **Why deferred creation instead of delete-on-leave:** deleting needs a reachable gateway at the moment the user navigates or closes the app, which cannot be guaranteed and must never block navigation. A session that was never created needs no cleanup at all. Delete-on-leave survives only as the fallback for the one case deferral cannot cover (see *First message* below).
- **Logic module:** `src/lib/pendingSessions.ts` is plain TypeScript (tests in `pendingSessions.test.ts`). `App.svelte` holds the state (`pendingSessions`) and calls it.
- **Shape:** a `PendingSession` is `{ id, agentId, request, createdAt, pinned, reasoningEffort?, folderAuto?, modelChosen? }`, where `request` is the `CreateSessionRequest` that will be sent later and `id` starts with `pending-`. `folderAuto` and `modelChosen` record how the folder and the model were decided (§6b) and are stored with the record. `reasoningEffort` is absent until a level is picked in the composer picker, and an absent, empty or unknown value is read as `medium` (§5). `buildPendingSummary` turns it into a `SessionSummary` with `localOnly: true`, which is what the sidebar and chat render; pending summaries are prepended to the gateway sessions in `sessionsWithLiveStatus`. Any code that would call the gateway for a session must check `localOnly` first: rename, pin and the choice of agent, folder and model are stored on the pending session, delete forgets it, and history is not loaded. Fork, Archive and Reload transcript are not offered.
- **Empty:** no sent message, a composer draft that is blank after trimming, and no attachment chips (`hasComposerContent`). Model, agent, project and title are not content.
- **Leaving:** `App.svelte` derives `sessionInView` (the selected session, or nothing while Settings or the Crons view is shown). One effect watches it and calls `leaveSession` for the session that was just left, which covers every way of leaving with a single code path. `shouldDiscardOnLeave` discards only a pending session that is empty, not pinned, and not in the middle of sending its first message. Gateway sessions are never discarded on leave.
- **First message (`sendFirstTurn`):** create the session, apply its reasoning effort (the level picked, else `medium`), start the run, and only then replace the pending session with the real one (moving the selection and any draft typed meanwhile to the new key). The effort is sent only when a model was chosen for the new session (from the saved default model, or in the composer picker): the gateway takes it together with a model, and sending a model pins the session to it, so a session left on the agent's own default model gets no request and follows the gateway's configuration. A level the user picked must be accepted before the run starts (a failure fails the send, as before); the `medium` nobody picked is sent best-effort, so a gateway that rejects it never blocks a first message. The swap happens after the run is accepted so the composer's own error handling still sees the session it sent from. If the run cannot be started, the pending session stays as it was and the session just created is deleted again; if that delete fails, its id is kept in `orphanedSessions` and retried at the next launch. A first message sent before the agent's model list was known asks for that list first (only when a default model is saved that could apply), so it does not go out on another model than the Agents settings name; if the list cannot be loaded the session starts on the agent's own default. The pending session is marked as sending before that request, so it cannot be discarded on leave or moved to another agent or folder while the list loads; a model picked during the wait is kept.
- **Local session state (`src-tauri/src/local_state.rs`):** `session-state.json` in the same folder as the config file (so `IRIS_CONFIG_PATH` isolates it too), read and written by `load_local_session_state` / `save_local_session_state` as temp file plus rename. Rust treats the content as an opaque JSON object; `parseLocalSessionState` owns the shape and drops anything malformed. A missing or damaged file is an empty state, never an error.

  ```json
  {
    "version": 1,
    "pendingSessions": [
      { "id": "pending-abc", "agentId": "local-root", "request": { "cwd": "/path/to/demo-app" },
        "createdAt": 1700000000, "draft": "unsent text", "pinned": false, "reasoningEffort": "high" }
    ],
    "orphanedSessions": [{ "agentId": "local-root", "sessionId": "sess-1" }],
    "leftoverCleanupAgents": ["local-root"],
    "titleRecords": {
      "local-root:sess-2": { "phase": "settled", "title": "Fix the login page" }
    },
    "sessionEfforts": { "local-root:sess-2": "high" }
  }
  ```

  `sessionEfforts` holds the reasoning effort chosen per gateway session (§5). It and a pending session's `reasoningEffort` are optional, so a file written by an earlier version loads unchanged and reads as `medium`.

  `titleRecords` preserves the displayed names of sessions Iris has named or protected (§6b).

  Only pending sessions with a non-blank draft, attachment chips or a pin are written (`pendingRecordsToPersist`), and only those are restored (`restorePendingSessions`), so closing the app is what removes an empty one. A record's optional `attachments` array holds the chips (id, name, size, thumbnail), never file content; see §8f for what happens to them at launch. Saves are debounced by 250 ms and flushed on `beforeunload`; a failed save is silent and retried on the next change. Drafts of sessions that already exist on a gateway are still kept in memory only.
- **Launch cleanup (`cleanUpEmptyGatewaySessions`):** runs once per launch after the first session list. It handles `orphanedSessions` and, once per agent, leftovers from versions that created sessions immediately. `selectLeftoverCandidates` shortlists sessions that are untitled (no gateway title and no title shown from a preview), have no preview and no messages, are idle, not pinned, not archived, were created through the gateway API, and are not in use. `cleanupEmptySessions` then loads each one's message history and deletes it only when that history is positively empty. An unreachable host, an unrecognised answer or a failed delete leaves the session alone and reports it as unresolved; an HTTP 404 counts as already gone. An agent is added to `leftoverCleanupAgents` only when its session list loaded and nothing of its own is unresolved (`agentsDoneAfterCleanup`), so an offline host is retried at the next launch and a finished agent is never scanned again. Nothing here shows an error or blocks the UI.

---

## 6b. Session Names (`src/lib/sessionTitles.ts`, `session_titles.rs`, `session_titles.py`)

**Rule: name the session from its first message once. Only an intentional rename or Regenerate title can replace a visible name, including a first-message fallback.**

### What Hermes does on its own, and why Iris did not show it

Hermes names sessions itself (`agent/title_generator.py`). At the start of a session's first turn it stores an instant title cut from the first line of the message (48 characters and an ellipsis, provenance `derived`), then asks a model for a better one on a background thread and stores that as provenance `llm`. A greeting gets a placeholder that is retried on the next two turns. The model is the `auxiliary.title_generation` task of the gateway's `config.yaml` (`enabled`, `model_upgrade_enabled`, `provider`, `model`, `timeout`); with `provider: auto` and no model it is the session's main model. A self-hosted model defers the request to the end of the turn. A title set through `PATCH /api/sessions/{id}` has provenance `user` and is never replaced by Hermes; titles are unique per gateway and at most 100 characters.

Iris did not show any of it because it never read the session again during the first turn. `POST /api/sessions` answers before a message exists, so the row it returned had no title and a message count of 0, and the next read of the session happened only when the turn ended. A long first turn therefore sat on "Untitled session" and "0 msgs" for its whole length.

### Mechanism

- **History is loaded per session, not per summary.** `ChatWorkspace.svelte` keys its history request on the session's agent and id. The summary object it receives is replaced on every stream event of a running turn, and keying on that object fetched the whole history again for each event.
- **Live re-reads.** After a first message is accepted, `App.svelte` reads `GET /api/sessions/{id}` at 1.2, 2.5, 4, 6, 9, 13 and 20 seconds (`TITLE_WATCH_DELAYS_MS`), and again whenever a step of the turn finishes (at most once every 5 seconds). `mergeLiveSummary` takes the fresh row but never lets the message count or the time of last activity go backwards. This is what makes the count, the last-activity time and a gateway-written title appear during the turn. There is no polling outside a running turn.
- **Answers older than the screen (`src/lib/sessionList.ts`).** A session list is read a moment before it arrives, so `mergeSessionList` keeps three things it cannot know yet: a session Iris created after the list was requested (`createdHereAtMs`), the message count and last activity of a session whose turn is running (`mergeLiveSummary`), and a name given after the request (`titleRevision` and the per-session `renamedAt` map). The answer to a pin, archive or rename is a whole session summary. `applySessionChange` takes only the fields that were asked to change from it (`withFields`), so it cannot take back a counted message or a newer name. A pending session counts its first message while that message is being sent (`firstTurnSentAt`).
- **Who writes the title (`chooseTitleMechanism`).**
  - `native`: the gateway names sessions with a model and no naming model is chosen in Iris. Iris only watches for the title. If none has arrived after `NATIVE_GRACE_MS` (8 s), it asks the title route itself.
  - `bridge`: the gateway does not name with a model, or a naming model is chosen in Settings (a choice only the title route can honour). Iris asks the title route at once.
  - `watch`: the gateway has no title route, or could not be asked. While **Naming…** is visible, `isDerivedGatewayTitle` treats an unmarked first-line echo, an ellipsized prefix and Hermes's “Friendly greeting” placeholder as temporary. It ignores the duplicate suffix (such as ` #2`) only for this comparison. A reported title source takes precedence. Iris waits for the first real name and shows the fallback after `TITLE_TIMEOUT_MS` (20 s).
  - `off`: Iris shows the first message locally and sends no automatic generation or rename request. The gateway can still run its own naming independently.
- **The title route** is `POST /api/iris/titles` of `iris-gateway-bridge`: one stateless completion through Hermes's auxiliary client (`call_llm`, task `title_generation`, reasoning off, 256 output tokens at most). It carries no session id, writes nothing, and so cannot appear in a transcript, a prompt cache or a turn. The provider credentials are the gateway's; Iris never calls a model provider and holds no provider key. `GET /api/iris/titles` reports whether the route can run and whether Hermes's own naming is on. The plugin also adds `title_source` (`derived`, `llm`, `user`) to session rows.
- **Storing.** Before each title `PATCH /api/sessions/{id}`, Iris re-reads the session and checks that the request still owns the naming attempt. This also covers numbered variants after a uniqueness conflict (`titleVariants`). A rename from this window waits for an already dispatched title write. The gateway has no conditional title write, so changes from another client between the last read and the write cannot be detected atomically.
- **Rust (`session_titles.rs`).** `get_title_capabilities` and `generate_session_title` resolve the bearer token in Rust like every other gateway call. `generate_session_title` never rejects for a gateway reason: it returns an outcome (`ok`, `no_title`, `no_bridge`, `unreachable`, `failed`), so the frontend has no error to show. `normalize_session` reports `titleOrigin` (`gateway`, `preview`, `none`) and `titleSource` beside the title text.

### Decisions (`sessionTitles.ts`, plain TypeScript)

- **Cleaning (`cleanGeneratedTitle`, mirrored by `clean_title` in the plugin).** Takes the first line, unwraps think blocks, code fences and `{"title": ...}`, removes labels, markdown, quotes, emoji, control characters and trailing punctuation, replaces a URL by its host and a path by its last segment, and caps the result at 60 characters on a word boundary. It rejects an empty answer, a refusal, an answer longer than 110 characters or 12 words (a sentence, not a title), and anything that looks like a key, token or email address. A rejected answer is treated like a failed request.
- **Completion (`rememberVisibleTitle`).** Previously a short prompt triggered another title request with the reply, whether the reply or first name arrived first. A failed request could also send the visible fallback back to **Naming…** for a retry. Iris remembers the name when a session opens, when it sees a remote turn start and before fetching completion metadata. Completion never starts a request. The original first-message request can finish if **Naming…** is still showing.
- **Records.** A `pending` record holds the prompt and attachment names in memory. A `settled` record holds only the displayed title. On disk an interrupted request becomes its first-message fallback when available. Older `named` and `provisional` records retain their text without reviving retry flags. No existing gateway sessions are rewritten on load.
- **Fallback (`fallbackTitle`).** A failure or timeout shows the first useful line, cleaned and cut at a word boundary at 48 characters, or an attachment name. Iris keeps this text locally without patching the gateway.
- **Display and refresh.** The sidebar and header share `describeSessionTitle` in `sessionsWithLiveStatus`. `reviewGatewayTitle` reconciles list, live and completion reads before replacing raw metadata. A `derived` cut hidden behind **Naming…** can still receive its first model name. Once a name is visible, only `titleSource: user` identifies a rename elsewhere. Without provenance Iris keeps the displayed text. Rename, `/title` and **Regenerate title** invalidate older attempts. Only explicit regeneration uses replies and subsequent messages.
- **Regeneration during first naming.** The sidebar disables regeneration while the first name is pending. The handler checks the current record too, so a menu opened earlier cannot invalidate the initial request and its fallback timer.
- **Naming model (`pickNamingModel`, `resolveNamingModel`).** `ui.newSessionDefaults.namingModel`, or a small model picked from the agent's `GET /api/model/options` answer: signed-in providers only, the provider in use first, then the smallest family by name (`haiku`, `flash-lite`, `nano`, `flash`, `mini`, ...). When nothing fits, no model is sent and the gateway uses its own. The same happens for 10 minutes after a request with an automatic pick failed or timed out (`AUTO_MODEL_BACKOFF_MS`), so a model the account cannot use, or one that is slow to start, costs one attempt and not every one. A model the user chose is always sent.
- **Catching up old sessions (`createTitleBackfillQueue`).** A session that has messages but no title, settled record or usable preview is queued only when its row scrolls into view (`IntersectionObserver` in `SidebarSessionRow.svelte`) or it is opened. The queue runs one request at a time, starts at most one every 4 seconds and at most 12 in 5 minutes, and takes each session once per run of the app. Only the first available user message is sent.
- **Empty-session cleanup is unaffected.** Naming starts only after a run is accepted, never for a pending session. `selectLeftoverCandidates` additionally requires `titleOrigin` to be `none`, and a session with a naming record counts as in use.
- **Resilience.** On reconnect, `reconcileTitleRecords` refreshes capabilities and retries interrupted lookups only for sessions that still lack a useful name. A returned list cannot requeue a settled fallback. Naming failures remain quiet.

### Tests

`sessionTitles.svelte.test.ts` mounts the app with isolated gateway responses and checks both arrival orders, fallback stability, reloads, overlapping reads, title writes and manual overrides. `sessionTitles.test.ts` covers cleaning and validation, records, the mechanism choice, the naming model pick, the history excerpt and the queue's rate limits with a hand-driven clock. `session_titles.rs` tests the request body, answer parsing and outcome mapping. `tests/test_session_titles.py` covers the plugin's cleaning, request bounds, the model call, both routes, failure and timeout.

---

## 6b. Starting a New Session: Agent and Folder Beside the Composer

**Rule: there is one way to start a session.** Every entry point (`+ New`, `Ctrl+N`, the `+` of a project or agent group, `/new`) calls `startNewSession(trigger)` in `App.svelte`, which opens a blank pending session (§6a) with the project and agent of §6c and puts the cursor in its composer. There is no dialog. What the session starts with, and every later change, is a field of the pending session; nothing reaches a gateway before the first message.

### What the gateway allows after the first message

- **Folder:** `PATCH /api/sessions/{id}` accepts `title`, `pinned`, `archived`, `hidden`, `unread` and `end_reason`, and answers 400 (`unsupported_session_field`) for anything else, so it cannot carry `cwd`. The bridge plugin writes `cwd` once, on create, and only while the stored value is empty. Hermes itself records the folder as the agent's tools use it. There is therefore no supported way to move an existing session to another folder.
- **Agent:** a session is a row in the session store of one profile on one host; no route moves it.
- **Consequence:** once a session exists (`!session.localOnly`), `SessionAgentControl` and `SessionFolderControl` render a plain label with a `title` explaining why (`AGENT_FIXED_NOTE`, `FOLDER_FIXED_NOTE`, repeated in visually hidden text) instead of a button. They are not disabled buttons: nothing in the row looks editable and fails. The same switch happens while the first message is being sent. If a gateway route for changing the folder appears later, make `setupEditable` in `ChatWorkspace.svelte` depend on it and add the call next to `handleSelectFolder`.

### Logic module (`src/lib/sessionSetup.ts`, tests in `sessionSetup.test.ts`)

Plain TypeScript, no Svelte or DOM dependency.

- `startPendingSession(prefill, agents, identity)` turns the `prefill` of `planNewSession` (§6c) into the pending session: the pre-filled agent, and the pre-filled folder or else that agent's `defaultProject`. With neither, `request.cwd` is absent and the control shows **No folder**. It returns `null` when no agent is configured, and `App.svelte` then shows a message instead of opening a session.
- **`folderAuto`** is true while the folder was not chosen for this session. The invariant: while it is true, `request.cwd` is exactly the agent's `defaultProject` (or absent). `withPendingFolder(pending, path, agent)` sets a chosen folder (`folderAuto: false`), or with `null` hands it back to the agent. `withPendingAgent(pending, agent)` moves the session to another agent; a folder with `folderAuto` follows the new agent, a chosen one stays.
- **`modelChosen`** is true once the user picked a model or picked **Agent default** (`withChosenModel`). Until then `withDefaultModel` applies the saved default model whenever the agent's model list offers it, and withdraws it when it does not. It returns the same object when nothing changes, which is what keeps the effect in `App.svelte` from looping.
- `describeSessionFolder` gives the control's text for any session: the project name, else the folder's own name, else **No folder**.
- `recentSessionFolders(sessions, projects, hostId)` is the **Recent folders** list: folders recorded for the newest sessions on that host that are not a configured project's own folder, at most `RECENT_FOLDER_LIMIT`. Nothing is stored for it; it is derived from the session list Iris already holds, and limited to one host because a path only means something where it was recorded.
- `groupAgentsByHost` and `agentProfileLabel` feed the agent chooser.

### Changing the agent changes the session key

A session key is `<agentId>:<sessionId>`, and drafts, attachments and the selection are keyed by it. `handleSelectAgent` in `App.svelte` therefore replaces the pending session, moves its composer state with `rekeyComposerState` (`pendingSessions.ts`) and moves the selection, in one step. This is not a "leave": the leave effect (§6a) looks up the old key, finds no pending session and discards nothing.

### Components

- **`SessionAgentControl.svelte`, `SessionFolderControl.svelte`:** rendered by `ChatWorkspace.svelte` between the attach menu button and the model picker, with the same trigger classes as the model picker's trigger (`SETUP_TRIGGER_CLASS`), so the three read as one set. Both report a choice through a callback (`onSelectAgent`, `onSelectFolder`) and own no session state.
- **`SetupPopover.svelte`:** the popover of both. It is placed with `computePopoverPlacement`, rendered under `<body>`, layered at `z-[60]`, closed by `Esc` in the capture phase or by a press outside, and walks `[data-nav]` elements with the arrow keys, all exactly as `ModelPickerPopover.svelte` does. Focus starts on the row marked `data-current`. On close by `Esc` or a pick, focus goes to the composer (`focusOnClose`).
- **Folder rows:** the first row is **Agent default: <name>** when the agent has a `defaultProject` and **No folder** otherwise (Rust fills in `defaultProject` when `cwd` is omitted, so "no folder" cannot be sent for such an agent). Then the configured projects, then recent folders. The shared `FolderChooser` (§8d) for any other folder is the popover's `footer`, outside the scrolling rows, so it stays in view however many projects are configured. A folder picked there is applied only after its check came back usable (`handleVerdict` waits for the `checking` verdict of that folder first, so a verdict left over from the folder before is never taken for it); a refused folder stays in the chooser with the reason and the session keeps its folder.
- **Cursor in the composer:** `startNewSession` stores the new session's key in `composerFocusKey`; `ChatWorkspace.svelte` receives `focusComposer` while it shows that session, focuses its text box (also when it is mounted for it, which is the case when no session was open before) and calls `onComposerFocused`, which clears the key. Selecting a session in the sidebar does not set it, so keyboard navigation in the sidebar keeps its focus.
- **Tests:** `components/sessionSetupControls.svelte.test.ts` mounts the real chat view in jsdom for both states.

### What the removed dialog offered, and where it is now

| Dialog field | Now |
|---|---|
| Agent (grouped by host) | Agent control beside the composer |
| Project folder, agent default, another folder | Folder control beside the composer |
| Starting model, **Agent default** | The composer's model picker; the **Agent default** row is offered while the session is new |
| Title (optional) | `/title <name>` or rename in the sidebar; both work on a pending session |

## 6c. Agent Model Settings and Fallback Models

**Settings → Agents** (`settings/sections/AgentsSection.svelte`, registry id `agent-settings`; `agents` is the id of **Agents & projects**, the roster) holds the default model and the ordered fallback models, once for all agents and once per agent.

- **Storage:** the top-level `agentSettings` object of the config file (§4), written by its own command `save_agent_settings`, which replaces only that object through `save_config`. Overrides are keyed by `hostId` and `agentId`. `AgentSettings::normalized` (Rust) and `parseAgentSettings` (TypeScript) trim ids, drop half-filled models, remove repeats inside a chain (ignoring case, as `agent_models.rs` and the plugin do), cut a chain at `MAX_FALLBACK_MODELS` (10) and drop an override that sets nothing. Nothing in it is a secret, and nothing is kept in `localStorage`.
- **One module decides:** `src/lib/agentModels.ts` (tests in `agentModels.test.ts`), plain TypeScript. **Every place where a new session picks its model calls it; do not read `agentSettings` elsewhere to choose a model.**
  - `resolveDefaultModel(settings, agent, options)`: the agent's own model, then the global one, then none (the host decides). A saved model the agent's host does not offer (`modelAvailability` against that agent's `GET /api/model/options` answer) is skipped and reported in `skipped`; the saved value is never changed. With an unknown model list nothing is called missing and no model is chosen.
  - `resolveFallbackChain` / `resolveAgentModels`: the agent's own chain when it has one, even an empty one, otherwise the global chain; never a merge. Each entry gets a state: `ok`, `missing` (not offered on this host), `duplicate` (the model the session starts on, or an earlier entry) or `unknown`.
  - `resolveSessionStartModel` is what callers use. `App.svelte` (`startModelFor`) hands its answer to `withDefaultModel` (§6b) for the new session in view, again whenever that session's agent, its model list or the settings change, and once more in `sendFirstTurn` when the first message is sent before the list was known. The composer picker of a new session shows the result. Crons do not pick a model in Iris; an unpinned job runs on its profile's model and chain.
  - `nextFallbackModel` / `walkFallbackChain` define the order of a walk (forward only, skipping missing and already-tried entries, stopping when the chain is used up). They are the reference for the contract below and are used by tests; Iris does not walk a chain itself.
- **Applies at once:** `App.svelte` holds `agentSettings` in state, `handleAgentSettingsChange` replaces it before the save returns (and rolls back if the save fails), and new sessions read it when they are started. Existing sessions keep the model they have.
- **A session's model travels with each run** (§5b): Rust remembers the model a session was created with or switched to and adds it to every run of that session, which is what makes a default model from these settings hold for the whole session. Naming the model does not stop the gateway from moving along its fallback chain.

### Fallback chain contract

Hermes already has an ordered, unbounded fallback chain per profile (`fallback_providers` in the profile's `config.yaml`) and walks it itself while a turn is being answered: when the model in use is rate limited, out of quota, overloaded, unauthorized or not found, the gateway moves to the next usable entry and sends the same conversation again, so no tool runs twice. It skips entries it cannot use and never goes back to one it tried; the primary model is restored at the start of the next turn. **Iris therefore stores the chain on the gateway and never retries a turn on another model itself.** A retry from the client would start a new run, and a turn that had already called tools would call them again.

- **Plugin routes (`plugins/iris-gateway-bridge/model_chain.py`),** registered through `_http_route_table`, so they also exist under `/p/<profile>` and act on that profile:
  - `GET /api/iris/model/fallback` → `{ bridge: { version, write }, chain: [{ provider, model }] }`. Only provider and model are returned; endpoint URLs and key names of an entry stay on the gateway.
  - `PUT /api/iris/model/fallback` with `{ "chain": [...] }` replaces the chain (at most 32 entries; an empty list means no fallback). An entry that was already in the chain keeps its other keys. The gateway reads the chain when it builds the agent for a run, so a change applies to the next run without a restart. `501` when this Hermes version offers no way to store it.
  - `GET /api/iris/sessions/{id}/model-events` → `{ bridge, now, events: [{ seq, at, kind: "fallback", from, to, reason }] }`: the switches recorded for a session since the gateway started (in memory, capped per session and across sessions). The plugin records them by listening to the agent's status callback; the listener that was already there still runs.
- **Rust (`agent_models.rs`):** `get_agent_fallback_chain`, `set_agent_fallback_chain` and `get_session_model_events`. `404`, `405` and `501` mean "no plugin" and come back as `bridgeAvailable: false`, never as an error. Answers are rebuilt from an allow-list; a chain to write is trimmed, de-duplicated and refused past the cap.
- **Displayed chain:** `settings/agents/hostChain.ts` classifies a successful bridge read against the saved agent override or global list. An ordered, case-insensitive match to the saved list or its host-filtered form identifies the source. Otherwise the card shows the list as configured directly on the host. The bridge has no ownership flag. Only the returned chain supplies rows, even when the model picker cannot load. Read-only and over-limit chains are viewable without offering edits that would truncate them. Missing or failed bridge reads never establish an empty chain.
- **Editing:** `AgentModelCard.svelte` starts from the current profile list. **Keep host list** and **Set for this agent** save that list as an override without a PUT. **Use global** removes the override. `gatewayChainFor` filters new entries by host availability but preserves remaining entries already on the host, including custom routes absent from the picker. Default changes use a separate save path.
- **Writes and confirmation:** `AgentsSection.svelte` serializes edits. A global change considers only agents with a changed applicable chain (`agentsWithChangedChain`) that already match the previous global list and have writable profiles and known options. Each proposed write checks fresh options and the host chain. A single `confirmDialog` (§7a) covers clearing saved lists and every nonempty profile that would receive an empty list after filtering. Cancellation precedes both local persistence and gateway writes. After the settings save, each write checks the profile again and sends only its reviewed target. The bridge has no atomic compare-and-set. A host can still change between the final GET and PUT.
- **Recovery:** The card keeps the last confirmed rows while a write is pending. Iris checks the returned list and reads the profile again after a failed or unconfirmed PUT. The retry action repeats the availability and confirmation checks. Nothing queues a write on load, health recovery or reconnect.

- **Scope:** the chain belongs to the Hermes profile, so it also applies to turns of that agent started from another client, and to its unpinned cron jobs.
- **Without the plugin:** the card says that the host keeps its own fallback configuration. Default models, overrides and the per-run model still work, since they need only stock routes.
- **Chat notice (`modelNotices.ts`, `ModelNoticeLine.svelte`):** a run that moved to another model gets one quiet line under its turn, outside the activity list so folding cannot hide it: the models that could not answer and the one that did, or every model tried when the turn failed. `App.svelte` asks for a session's model events when a run's first output arrives and again when the run ends (`refreshModelNotice`), and keeps those recorded since the run started (`switchesOfRun`, which compares the gateway's own clock with the run's age). That window is loose by a few seconds, so each switch is counted for the first run that sees it and left out for later runs of the session (`claimSwitches`); a turn sent right after one that fell back does not repeat its notice. On a gateway without the plugin, `deriveModelNotice` falls back on the finished run's `runtime`: `runtime.requested.model` is the model Iris asked for and `runtime.model` the one that answered. A run for which Iris named no model is not guessed at. Notices are kept in memory and move from the live turn to the stored turn like fold choices do. The stored history can load before the notice exists (the model events are still being fetched), so the run's stored turn id is remembered (`rememberNoticeAnchor`) and `upsertModelNotice` applies it when the notice arrives. The two questions of a run are numbered and only the newest may answer, so a slow answer from mid-run cannot replace the notice of the finished run.
- **Settings UI:** `settings/agents/AgentModelCard.svelte` is one agent's card (rows of label, help and control, plus an `extra` snippet for further per-agent settings) and `FallbackModelsList.svelte` the ordered list (one `ModelPicker` per entry, **Add fallback**, remove, move buttons, arrow keys on the handle, and dragging with pointer events because HTML5 drag-and-drop is taken by folder drops). The global pickers list the union of every reachable host (`mergeModelOptions`); a global choice counts as missing only when every host answered and none offers it. Overrides of agents that are no longer configured (`orphanedOverrides`) are kept and listed under **No longer available**.
- **Keyboard focus during fallback edits.** WebView2 blurs controls when the save lock makes the cards inert. `settings/agents/fallbackFocus.ts` captures the opener before that lock, passes it back through the confirmation flow and restores focus after the next render. When a write replaces the editor, the provider, model and action identify the same control. A disabled move button yields to its reorder handle and a deleted row yields to a nearby picker. Component tests simulate the blur because jsdom does not enforce inert focus behavior.
- **Offline:** the section loads profile chains and model options independently, with sequence numbers to ignore superseded reads. Every 10 seconds while visible it checks host health for failed reads and reloads those agents once reachable. Nothing polls while Settings is closed.
- **Tests:** `agentModels.test.ts`, `modelNotices.test.ts`, `sessionSetup.test.ts`, `settings/sections/agentsSection.svelte.test.ts`, `components/modelNoticeLine.svelte.test.ts`, the config tests in `config.rs`, `agent_models.rs`, and `plugins/iris-gateway-bridge/tests/test_model_chain.py`.

---

## 6c. Which Project and Agent a New Session Starts With (`src/lib/quickSession.ts`)

**Rule: `startNewSession(trigger)` asks `planNewSession` what the blank session of §6b opens with.** The plan is either `{ kind: 'create', prefill, agentSource }`, whose `prefill` goes to `startPendingSession`, or `{ kind: 'reuse' }`. Nothing here blocks or asks: agent, folder and model stay changeable beside the composer, so a starting point that is not what the user wanted costs one click.

- **Trigger (`NewSessionTrigger`):** what the action was taken on. `agentId` is an agent the action names itself (an agent group header, `/new` in a chat). `preferredAgentId` is the sidebar's agent filter. `projectPath` and `projectName` are the project group whose `+` was used; `noProject` marks the group of sessions without a project. `Ctrl+N` passes `null`.
- **Session in view:** the planner is given the session on screen only (`sessionInView`). A session left selected behind Crons or Settings lends nothing. Its project folder comes from `sessionProjectPath`, which uses the precedence the sidebar groups by (recorded repository root, then recorded folder, then the listed project, then the agent's default folder), so New from a chat and the `+` of the group that chat is listed in mean the same project, also when a repository root and a folder nested in it are separate projects.
- **Project:** the project the action was taken on; else the project of the session in view, unless the action names another agent or sets `noProject`; else the saved default project; else none, and the session follows its agent's `defaultProject`. A project borrowed from the session in view is the configured project that owns the session's folder (`findMatchingProject`, longest match), so a session in a subfolder starts the new one in the project's folder, as the project's own `+` does. A folder outside every configured project is used as it is.
- **Agent of a project (`resolveProjectAgent`):** used when the project came from the action or the session in view. A folder inside a configured project is treated as that project. The first that names a configured agent of:
  1. `projects[].defaultAgentId` (a removed agent is skipped);
  2. the agent whose `defaultProject` is the project's folder, compared with `normalizePathKey`. Only a single match decides; several fall through;
  3. the agent of the most recently updated loaded session in the project. A session belongs to a configured project when `findMatchingProject` maps its recorded folder to it (so a nested project is kept apart), to an unconfigured folder when its recorded folder is that folder or below it, and, without a recorded folder, when it is listed under the project's name. Sessions that exist only in Iris are not counted;
  4. `resolveDefaultAgent` (the saved default agent, else the first agent on the saved default host).
  An agent named by the action itself wins over all four.
- **Folder follows the agent only for that agent's own default:** `prefill.projectExplicit` is false only when the project was inferred from an agent's default folder and the session opens on that same agent (compared by agent id, never by folder spelling). When the project's rules pick another agent, the folder is kept as chosen, so `startPendingSession` does not swap it for the other agent's default.
- **Agent filter:** a way of looking at the list. It never decides the agent of a project. Without a project it is used in place of the default agent.
- **Without a project:** the agent named by the action, else the filtered agent, else `resolveDefaultAgent`.
- **When no rule names an agent (`agentSource: 'fallback'`):** the filtered agent, else the agent of the session in view, else the first agent.
- **Going back to the empty session in view (`reuse`):** decided before any agent is worked out. When the session in view is a pending session with no draft, no attachments and no first message on its way (`isEmptyPendingSession`, `pendingSessions.ts`), and the action asks for the same project (compared by owning configured project, else by folder; or no project on both sides), `startNewSession` only puts the cursor back in it. Its agent, folder and model, which may have been changed beside the composer, are kept. An action that names another agent starts a new session.
- **`resolveNewSessionPrefill` (§6)** is no longer called by `App.svelte`; it remains the answer the Settings dev check prints for the saved defaults alone.
- **Settings:** **Default agent** in the project form of `AgentsProjectsSection.svelte` (saved through `settings_create_project` / `settings_update_project`).
- **Tests:** `quickSession.test.ts` (resolution order, subfolders, the agent filter, reuse, fallbacks), `pendingSessions.test.ts` (`isEmptyPendingSession`), `components/newSessionSidebar.svelte.test.ts` (what each sidebar control passes), `workspace_settings.rs` and `config.rs` (the config field).

---

## 7. Keyboard Shortcut Registry

- **One source:** `src/lib/shortcuts.ts` defines every shortcut as `{ id, description, area, scope, when?, keys, kind }`. Keydown handlers do not compare keys themselves; they call `matchesShortcut(event, id)`. The Keyboard shortcuts section of Settings (`src/lib/settings/sections/KeyboardShortcutsSection.svelte`) renders `buildShortcutGroups` from the same list, so the reference cannot drift from behavior. To add a shortcut, add one entry and call `matchesShortcut` with its id in the handler.
- **Chords:** a `KeyChord` is `{ key, mod?, shift?, alt? }`. `key` is compared with `KeyboardEvent.key`, case-insensitively. `mod` is the primary modifier: Ctrl or Cmd both satisfy it on every platform. A modifier that is `true` must be held, `false` must not be held, and one that is left out is not checked.
- **Where handlers live:** global shortcuts in `App.svelte` (`handleKeydown`); the new-project dialog's `Esc` in `AddProjectDialog.svelte` (window listener in the capture phase, so the key does not reach the app underneath); composer and slash palette keys in `ChatWorkspace.svelte` (`handleComposerKeydown`); project move and drag cancel in `SessionSidebar.svelte`, rename keys in `SidebarSessionRow.svelte`; close and row navigation in `ModelPickerPopover.svelte` (every model picker, §5) and in `SetupPopover.svelte` (the agent and folder choosers, §6b). The confirmation dialog's `Esc` and `Tab` handling (§7a) is fixed dialog behaviour and is not in the registry. `scope` records this, and the registry test rejects two shortcuts with the same keys in one scope.
- **Attach menu and file list:** `composer.openAttachMenu` and `composer.screenshot` are global and handled by a window listener in `ChatWorkspace.svelte` (ignored while a modal dialog is open); the menu's own keys are in `AttachMenu.svelte`, and the `@` file list's keys (`mention.*`) in `handleComposerKeydown`.
- **`kind: 'builtin'`:** behavior of the text field itself (`Shift+Enter` for a new line, `/` opening the palette as the draft starts with it). These entries are listed for reference and are never overridden.
- **List continuation in the composer:** the one place a `builtin` key is looked at. `handleComposerKeydown` asks `continueListInTextarea` (`src/lib/composerLists.ts`) on `composer.newline`, after the `@` list and the `/` palette had their turn and never during IME composition (`event.isComposing`). It cancels the key only when that function returns `true`; every other new line stays the text field's own.
  - *Text logic:* `continueList(text, selectionStart, selectionEnd)` is pure and returns the new text and caret, or `null` when the caret is not in a list item, is inside the marker, or is inside a fenced code block. It continues numbered (`1. `, `1) `), bulleted (`- `, `* `, `+ `) and task items, ends the list on an empty item, and renumbers the following items of the same indentation and delimiter for as long as their numbers carried on from the current item.
  - *Applying it:* `minimalEdit` reduces the change to one replacement, which is applied with `document.execCommand('insertText')` (or `'delete'`), so the web view fires its normal `input` event and records one undo step. Do not assign the draft instead: setting a text field's value from script clears its undo history. `setRangeText` with a dispatched `input` event is the fallback where the commands do not exist (jsdom).
  - *Scrolling* — Renumbering can temporarily shorten the draft and move the scrollbar. `continueListInTextarea` restores the selection and previous scroll position. `ChatWorkspace.svelte` then cancels any frame queued by intermediate input events and reveals the final caret immediately.
- **Composer scrolling** — Native input (including plain newlines, wrapping and paste), composition completion and programmatic caret restoration schedule a single animation frame to measure the updated draft. A wheel or pointer action, blur or a new composition cancels pending work.
  - `composerScroll.ts` adjusts only the textarea's `scrollTop` for a collapsed caret. At the end of the draft the native scroll height includes soft wraps and trailing empty lines. For an earlier edit, a temporary hidden sibling with the same text styles and client width measures the wrapped line, including the rest of the word at the caret. The minimum resize height fits one line and its padding.
  - `composerLists.test.ts` covers list edits and viewport restoration. `composerScroll.svelte.test.ts` exercises the mounted component with simulated layout. For real layout, run `pnpm run dev` and, with Python Playwright and Chromium installed, run `python src/dev/check_composer_caret.py`. The check uses the real composer on `/dev-checks/chat-width.html` with sample messages and no gateway. On that page, also drag the box shorter and taller, type past a wrap and paste several lines. Check that the whole active line appears immediately, the transcript stays put and scrolling the draft by hand still works.
- **Labels:** `shortcutLabel(id)` and `chordParts` produce platform-correct text (`Ctrl`/`Alt` on Windows and Linux, `Cmd`/`Option` on macOS) from `detectPlatform()`. Use them rather than writing a key name into markup.
- **Rebinding (not offered yet):** handlers and labels both read keys through `shortcutKeys(id)`, which returns an entry from the overrides map set by `setShortcutOverrides` before falling back to the default. Adding rebinding means: store a map of shortcut id to chords in the `ui` section of the config, call `setShortcutOverrides` with it at startup and after each change, and add an editor to the Settings section that rejects a chord already used in the same scope. No handler needs to change.

---

## 7a. Confirmation Dialogs

**Rule: every confirmation goes through `confirmDialog()` in `src/lib/confirmDialog.svelte.ts`.** The webview's own `confirm`, `alert` and `prompt` popups and the Tauri dialog plugin's message popups are not used; `src/lib/nativeDialogs.test.ts` scans `src/` and fails when one appears. The one native dialog Iris opens is the system folder picker (§8d): the scan allows the dialog plugin in `src/lib/projectFolderIpc.ts` only, and only its `open` function, and the capability file grants `dialog:allow-open` and nothing else, so the plugin's message commands are refused at runtime as well.

- **Helper:** `confirmDialog({ title, message, detail?, confirmLabel, cancelLabel?, destructive?, returnFocus? })` returns a promise of `true` (confirmed) or `false` (Cancel, `Esc`, a click on the backdrop, or replaced by a newer request). `quoteSubject(name, fallback)` puts an item name in quotes for the message, collapses whitespace and cuts it at `SUBJECT_MAX_LENGTH` characters.
- **Host:** `src/lib/components/ConfirmDialogHost.svelte` renders the dialog and is mounted once, at the end of `App.svelte`. A component never mounts its own. A test that needs to answer a dialog mounts the host next to the component under test.
- **Wording:** the title is a question naming the action ("Delete session?"), the message names the item, `detail` is a consequence line used only where it is true ("This cannot be undone."), and `confirmLabel` is the action verb. Buttons are never labelled OK.
- **Behaviour the host guarantees:** `role="alertdialog"` with `aria-modal`, labelled by its title and described by its body. With `destructive` the confirm button uses the danger style and focus starts on Cancel, so `Enter` cannot delete by accident; otherwise focus starts on the confirm button. `Tab` cycles between the two buttons and focus that lands outside is brought back. While the dialog is open its window key handler runs in the capture phase and stops every key event, so no app shortcut or dialog underneath reacts. On close, focus returns to the element that was focused when the dialog was requested, or to `returnFocus`.
- **One at a time:** a request made while a dialog is open resolves the earlier one to `false` and replaces it.
- **Calling from a menu:** close the menu first, then call the helper, and pass `returnFocus` (the element that opened the menu), because the clicked menu item no longer exists when the dialog closes. `SessionSidebar.svelte` (`confirmDelete`) is the example.
- **Layering and motion:** the dialog sits at `z-[70]`, above modal dialogs (`z-50`) and the model picker popover (`z-[60]`). It reuses `iris-modal-backdrop`, `iris-float`, `iris-control`, `iris-btn-danger` and `iris-btn-primary`; the `iris-confirm-*` rules in `glass.css` add the entrance animation (switched off under `prefers-reduced-motion`), wrapping of long names and an always-visible focus outline.
- **Call sites include** clearing fallback models in Settings → Agents (§6c), deleting a session (`SessionSidebar.svelte`) and deleting a scheduled job (`CronsWorkspace.svelte`). Component tests for the helper and both call sites are in `src/lib/components/confirmDialog.svelte.test.ts`.
- **Not covered:** the inline two-step confirmations inside Settings sections and the deploy banner are in-page controls, not popups, and stay as they are.

---

## 8. Settings View & Chat Width

### Settings view (`src/lib/settings/`)

- **Entry points:** the gear button at the right end of the top bar and `Ctrl+,` (`Cmd+,` on macOS; `app.openSettings` in the shortcut registry), both handled in `App.svelte`. `Esc` (`settings.close`), the **Close** button, the gear button or the shortcut close it.
- **Mounted only while open:** `App.svelte` renders `SettingsView.svelte` inside `{#if settingsOpen}` and loads it with a dynamic `import()`, so the view and its sections are a separate chunk that is not parsed at startup and holds no memory while closed.
- **The workspace stays mounted underneath:** the view is an absolutely positioned layer over the workspace row (sidebar and main content), below the top bar and banners. The workspace is not unmounted, only marked `inert`, so the open session, its transcript scroll position, drafts and running streams are untouched when the view closes. Do not turn the view into a branch of the `activeView` switch: that would unmount `ChatWorkspace`.
- **Section registry:** `src/lib/settings/sections.ts` exports `SETTINGS_SECTIONS`, the one list the view renders its section list and pages from. Each entry is `{ id, label, summary, component }`.
- **Adding a section:**
  1. Create `src/lib/settings/sections/<Name>Section.svelte`. Its props are `SettingsSectionProps` (`src/lib/settings/types.ts`): `ui` (current values), `app` (version, build stamps, config path), `config` (hosts, agents, projects) and `onUiChange(patch)`. A section may declare only the props it uses.
  2. Add one entry to `SETTINGS_SECTIONS`.
  3. For a new preference, add the field to `UiPreferences` in `src-tauri/src/config.rs` with a serde default, to `UiPreferences` in `src/lib/types.ts`, to `SettingsUiState`, and to `currentUi()` and `handleSettingsChange()` in `App.svelte`.
  `SettingRow.svelte` (label, help text, control) and `ChoiceGroup.svelte` (a radio group of buttons) keep sections short.
- **Persistence.** Individual controls call `onUiChange` immediately. Forms such as the Smart Folder editor call it on Save. `currentUi()` in `App.svelte` assembles the complete `ui` object for `save_ui_preferences`. Favorites and new-session defaults have their own handlers (`handleFavoriteModelsChange`, `handleNewSessionDefaultsChange`), which roll back and reject on failure so the section can show the error. Settings and sidebar controls share the same configuration fields.
- **No secrets:** the view only receives `ui` values, the app version, build stamps and the config file path. `get_app_bootstrap` returns `buildSha` and `buildDate` from `BuildStamps::compiled()`. **Open containing folder** calls `open_config_folder`, which takes no argument from the webview: Rust opens the parent folder of its own config path in the system file manager.
- **Appearance** holds chat width, the two text sizes (§8e), activity detail and message timestamps (`showMessageTimestamps`, §8c), session list density, menu transparency (`menuTransparency`, §8g) and the status bar switch (`statusBarVisible`, §8b).
- **Sections today:** Appearance, Sidebar, Hosts & gateways and Agents & projects (§4), Agents (§6c), Sandboxes (§8i), Browser (§8m, with Import sign-ins, §8n), New session defaults (§6), Models & providers and Accounts (§8a), Keyboard shortcuts (§7) and About. The Sidebar section and the sidebar's own view menu change the same config fields.

### Chat width (`src/lib/chatWidth.ts`, `ChatArea.svelte`, `app.css`)

**Rule: the chat width is relative to the chat area's own box, never to the window.** Panels next to the chat (the sidebar today, a side panel later) take space from the chat area, and the chat content squeezes and expands with it. No setting changes when that happens.

- **Modes:** `narrow` (40rem), `comfortable` (48rem, the default), `wide` (64rem) are maximum widths of a column centered in the chat area. `full` has no maximum and fills the chat area inside its normal gutters. The mapping lives in `CHAT_WIDTH_OPTIONS`.
- **One mechanism:** `ChatArea.svelte` is the chat area root. It sets `--iris-chat-max-width` from the mode and has the class `iris-chat-area` (`min-width: 0`, so it can shrink as a flex child). The transcript column and the composer both use the single class `iris-chat-column` (`width: 100%; max-width: var(--iris-chat-max-width); margin-inline: auto`), so they always have the same width and position. `iris-chat-scroll-gutter` (transcript) and `iris-chat-static-gutter` (composer) give both the same side gutters; the transcript always reserves its scrollbar width (`scrollbar-gutter: stable`) and the composer adds the same amount, so the two do not drift apart when the transcript starts to scroll.
- **Small chat areas:** because every mode is only a maximum, all four modes use the full available width once the chat area is narrower than the limit.
- **What not to do:** no viewport units (`vw`), no `@media` width breakpoints and no JavaScript reading `window.innerWidth` for the chat column. Use `max-width` on the column or container queries on the chat area.
- **Side panels:** a panel sits next to the chat area as a flex sibling (of `<main>` in `App.svelte`, or of `ChatArea` inside `<main>`), has a width and `shrink-0`, and the chat side keeps `min-w-0 flex-1`. Nothing inside `ChatWorkspace.svelte` needs to change. The right rail (§8h) is built this way.
- **Quick change:** `Ctrl+Shift+W` (`app.cycleChatWidth`) cycles Narrow, Comfortable, Wide, Full from anywhere in the app and saves the choice.
- **Layout check:** run `pnpm run dev` and open `http://localhost:1420/dev-checks/chat-width.html` in a browser. The page mounts the real `ChatArea` and `ChatWorkspace` with invented messages between a stand-in sidebar and a stand-in side panel. Drag the two sliders to squeeze the chat area and watch the content reflow in each mode. **Run check** (or `?auto` in the URL) measures all four modes against several panel widths and reports, for each, that the column has the expected width, that transcript and composer line up, that the column stays inside the chat area, that all modes converge when the chat area is small, and that every bubble sits on its own edge within its share (see below). The result is also set as `document.body.dataset.chatWidthCheck` (`pass` or `fail`). **Stream a reply** (or `?stream`) plays a reply word by word and reports whether the streaming bubble changed width or an earlier message moved (`document.body.dataset.streamCheck`). Repeat it at a few window sizes. The page lives in `dev-checks/` and `src/dev/` and is not part of the production bundle. It replaces the backend with invented data, which the app window does not allow, so open it in a browser and not inside the Iris window. The arithmetic it compares against, `resolveChatColumnWidth` and `resolveBubbleMaxWidth`, is covered by Vitest.

### Chat bubbles (`src/lib/chatBubbles.ts`, `app.css`)

**Rule: your messages are anchored to the right edge of the chat column, the agent's to the left edge, and both may grow to the same share of the column.** Long messages from the two sides overlap across the middle; only the outer strip on each side belongs to one side alone.

- **One dial:** `BUBBLE_MAX_SHARE` (0.82) is the share of the chat column one bubble may take. With it, long messages overlap across the middle 64% and each side keeps an 18% strip. `BUBBLE_FULL_WIDTH_BELOW_REM` (24) is the width a bubble may always have, so in a column of 24rem or less both sides use the full width. Between that and about 29rem the limit stays at 24rem, so there is no jump at a breakpoint.
- **How the values reach CSS:** `ChatArea.svelte` adds `bubbleAreaStyle()` to its inline style, which sets `--iris-bubble-max-share` and `--iris-bubble-full-below` on the chat area root. `.iris-bubble` is `width: fit-content; max-width: min(100%, max(share, floor))`. The percentage resolves against the chat column, so the rule holds in every chat width mode and when a panel squeezes the chat area. No viewport units, no breakpoints, no number repeated in CSS.
- **Classes:** `bubbleClass(side, width)` returns `iris-bubble iris-bubble-user` (`margin-left: auto`) or `iris-bubble iris-bubble-assistant` (`margin-right: auto`), plus `iris-bubble-wide` (`width: 100%`, which the maximum turns into the full allowed width). `ChatWorkspace.svelte` puts it on every user bubble (steering messages included) and every reply bubble; it carries no other width or indent utility. The activity stream between the bubbles is not a bubble and keeps the full column.
- **Text stays left-aligned:** the bubble never sets `text-align`. Only the **You** label is right-aligned, and the attachment row of a user message is packed to the right (`justify-end`).
- **Which agent bubbles are wide (`assistantBubbleWidth`):** every reply of a turn that is still running (`turn.live` with outcome `running`) is wide, so it has one width from the first token to the last and nothing reflows sideways while text arrives. A finished reply is wide when it holds fenced code, a table or an image (`hasWideContent`), or attached images. Everything else shrinks to fit; a long paragraph reaches the full allowed width by itself. The consequence is one width change, never during streaming: a short plain reply shrinks when its turn ends.
- **Tests:** `chatBubbles.test.ts` covers the share, the overlap at every chat width, the small-column rule, content detection, and the stylesheet contract (the classes exist with these rules and the share is written in one place only).

---

## 8a. Provider Sign-in and Account Settings

Two sections of the Settings view (§8): **Models & providers** and **Accounts**. Each is one component under `src/lib/settings/sections/`, registered in `SETTINGS_SECTIONS`. They take no values from `SettingsSectionProps`: each loads its own data when shown, and because the view is mounted only while open, nothing here runs while Settings is closed.

### What Hermes offers, and what Iris does with it

| Question | Finding | Consequence in Iris |
|---|---|---|
| What does stock `:8642` say about providers? | `GET /api/model/options` lists every canonical provider with `authenticated`, `models`, `total_models`, and for providers that are not connected `auth_type`, `key_env` (a variable name) and a one-line `warning`. `?refresh=true` re-probes every catalog. There is no account label, no expiry, no error reason, and no endpoint that starts a sign-in or stores a key. | Without the plugin the section shows signed in / not signed in / unknown and a command to run on the host. |
| How do providers authenticate? | API key in the Hermes `.env` (most providers); OAuth device code (a code plus a verification page, then token polling); OAuth with a pasted callback code; an external CLI that owns the login; cloud SDK credential chains. | The sign-in method is per provider and comes from the gateway, never from a list in Iris. |
| Which flows can run over HTTP? | Hermes implements device-code sign-in as start / poll / cancel helpers for its own local dashboard server, which is a different listener from `:8642`. API keys are saved through one Hermes helper that also updates the live process. Some logins are deliberately terminal-only in Hermes (it marks them `external`), including subscription logins whose provider does not permit a scriptable sign-in. | The plugin serves the device-code helpers and the key save on `:8642`. It never turns an `external` login into an HTTP one. |
| What is impossible for a remote host? | Running an interactive `hermes auth add ...` there. Reading its credential files. | Iris shows the exact command and a re-check button, and says that it can only show status. |

### Bridge plugin routes (`plugins/iris-gateway-bridge/provider_auth.py`)

The plugin wraps `APIServerAdapter._http_route_table`, so the gateway registers each route natively and under `/p/<profile>`; the profile prefix middleware scopes them like its own routes. Every handler first runs the gateway's own bearer check (`_check_auth`) and refuses with 503 if that method is missing.

- `GET /api/iris/providers/auth` → `{ bridge: { version, device_login, api_key_write }, providers: [...] }`. Each provider row: `id`, `name`, `auth_type`, `flow` (`device_code`, `pkce`, `api_key`, `external`), `account_card`, `key_env`, `cli_command`, `docs_url`, `can_device_login`, `can_set_api_key`, and `status` (`logged_in`, `source_label`, `expires_at`, `has_refresh_token`, `error`, `inherited`). Status dicts from Hermes are rebuilt from that allow-list: `api_key`, `access_token`, token previews and every other field are dropped, and free text goes through Hermes's redactor. Reading status never refreshes a token.
- `POST /api/iris/providers/{id}/login` starts a device-code flow and returns `session_id`, `user_code`, `verification_url`, `expires_in`, `poll_interval`. Refused with 400 for a provider whose flow is not `device_code`.
- `GET` / `DELETE /api/iris/providers/{id}/login/{session}` poll or cancel. Sessions live in gateway memory for 15 minutes and are lost on a gateway restart; Iris reports a missing session as expired.
- `PUT /api/iris/providers/{id}/api-key` with `{ "api_key": "..." }` stores the key in the environment variable the Hermes provider registry names for that provider. The client cannot choose the variable. Error responses never contain the key or the underlying exception text.

Each Hermes helper is imported lazily. If one is missing (older or newer Hermes), the matching `bridge` capability is `false` and Iris stops offering that action; the rest keeps working. The tokens a sign-in produces are saved by Hermes on the gateway host and never appear in a response.

### Rust (`provider_auth.rs`) and frontend (`src/lib/settings/providerAuth.ts`)

- `get_provider_auth(agentId)` returns `ProviderAuthSnapshot`. HTTP 404, 405 or 501 means the plugin is absent and yields `bridgeAvailable: false`, not an error; an offline host, a missing gateway key or a 401 is an error. Rows are rebuilt from an allow-list a second time in Rust, so an unexpected field from a gateway cannot reach the webview.
- `refresh_model_options(agentId)` is `GET /api/model/options?refresh=true` with a 90 second timeout; the model picker keeps using the cached form.
- `start_provider_login`, `poll_provider_login`, `cancel_provider_login`: provider and session ids are restricted to `[A-Za-z0-9._-]` because they become URL path segments. A verification link that is not `https` is rejected.
- `set_provider_api_key(agentId, providerId, apiKey)`: the key is validated, sent once in the request body, and not logged, stored or echoed. The webview holds it only in the password field until it is sent.
- `open_external_url(url)` opens an `https` link with the operating system's URL handler, passing the link as a single argument (no shell).
- `providerAuth.ts` is plain TypeScript (tests in `providerAuth.test.ts`). `buildProviderViews` merges the model catalog with the plugin rows into one row per provider, decides the status, and decides which action is offered. A sign-in action is offered only when the gateway row sets `can_device_login` or `can_set_api_key`; otherwise the row carries the command and a sentence saying Iris can only show status. When the catalog serves a provider that its account card calls signed out, the provider counts as signed in, because another credential is serving it.
- `ProviderHostCard.svelte` loads one host on mount and on request. `ProviderRow.svelte` polls only while a device-code sign-in started in that row is pending, and stops when the row is destroyed.

### Accounts (`switcher_settings.rs`, `accountSwitcherStore.svelte.ts`)

- Configuration commands: `get_account_switcher_config`, `validate_account_switcher_config` (never writes), `save_account_switcher_config`, `remove_account_switcher_config`. A save loads the current config, replaces only `accountSwitcher`, and writes through `save_config` (temp file, then rename). An enabled switcher is stored only when validation finds nothing; a disabled one may be stored incomplete.
- Validation (`validate_with`, filesystem access injected for tests): the interpreter is a bare command name or an existing file; the folder exists and contains the switcher; the host id, when set, is a configured host.
- Status, preflight and switching still use `get_account_switcher_status`, `run_account_switcher_preflight` and `start_account_switch` in `switcher.rs`.
- `accountSwitcherStore.svelte.ts` exports one `accountSwitcher` object holding status, preflight, the selected accounts and switch progress. `AccountSwitcherPill.svelte` and `AccountsSection.svelte` both render it through `AccountSwitchPanel.svelte`, which is why they cannot disagree. The pure decisions (which providers to switch, when a switch counts as finished) are in `accountSwitcher.ts` with tests. A completed switch is reported only after the target host answers `/health` again; the store polls every 2 seconds, and only while a switch it started is running.

---

## 8b. Status Bar

A single line across the bottom of the window (`src/lib/components/StatusBar.svelte`), rendered by `App.svelte` as the last child of the root column, so it sits below the sidebar, the chat, the Settings layer and any future side panel. Session items are on the left, version items on the right.

### Where each figure comes from

| Segment | Source | Without the bridge plugin |
|---|---|---|
| Context window | Plugin route `GET /api/iris/sessions/{id}/metrics`: `context.used` is the provider's token count for the session's most recent model request, `context.max` the context window of the model that answered it, both read from the agent that ran the turn | Empty ring and a dash; tooltip names the plugin. The stock gateway reports neither figure |
| Prompt cache | Same route: `cache.warm_until` from Hermes's own prompt-cache clock (last cache-reading or cache-writing request plus the lifetime that request declared or the provider proved) | `Cache —`; the last turn's cached-token counts still come from `run.completed.usage` |
| Turn tokens | The selected run's `usage`, falling back to the last usage reported for that session in this window | Works unchanged |
| Tokens per second | Iris, from the run event stream (`turnTiming.ts`) and `run.completed.usage.output_tokens` | Works unchanged |
| Version, commit | `get_app_bootstrap` (`CARGO_PKG_VERSION`, `IRIS_BUILD_SHA`, `IRIS_BUILD_DATE`) | n/a |
| N behind, update marker, tooltip | The existing update check, `get_deploy_status` (§4, Deploy / Reload Banner) | n/a |

**Rule: an unknown figure is a dash with a tooltip saying what is needed.** No segment estimates silently or shows zero for "unknown". The places where a number is approximate mark it with `~`: a context percent whose size the gateway estimated or whose limit is the gateway's default, and the tokens-per-second figure while a turn is streaming.

**Rule: the context figure is the provider's count, or it says it is not.** `used` is what the provider reported as the prompt size of the latest model request (uncached input, cache reads and cache writes), never a sum over requests and never a figure from an earlier request. `max` is the window Hermes resolved for the model on the agent, from the provider plugin, the model catalogue or the runtime; Iris holds no table of windows. Neither figure is clamped or adjusted on the way: a `used` above `max` is shown as a full ring with both figures in the tooltip, because it means the limit is wrong.

### Bridge plugin (`plugins/iris-gateway-bridge/session_metrics.py`)

- The figures live on the agent that runs a turn, and the gateway may drop that agent the moment the turn ends, so they are captured at the two places an agent is handed a turn. `install` wraps both, each through `MetricsRegistry.tracked`, which keeps a weak reference to the agent by session id for the length of the turn and records one snapshot in a `finally` block. A failed turn still leaves a snapshot and its error propagates unchanged.
  - `TurnRunner._run_conversation_with_approval` (`gateway.run_turn_runner`): a gateway with a session authority runs every turn here, whichever route or platform started it (`POST /v1/runs`, the session chat route, a messaging platform), on an agent the gateway builds itself. `APIServerAdapter._create_agent` is never called on such a gateway, which is why hooking only that left every answer at `stored` with no context size.
  - `APIServerAdapter._create_agent`: a gateway that builds an agent per API request. The instance's `run_conversation` is replaced with a tracked wrapper.
  - Hooking `AIAgent.run_conversation` for the whole class was rejected: auxiliary agents (a background review, a compaction helper) can run under a session's id and would overwrite its figures.
- Nothing is read from an agent between turns. A kept agent can be evicted, replaced on a model switch or dropped at turn end (a run that names its model), so only the snapshot is trusted then.
- `HermesAccess.usage_stats` is Hermes's `usage_stats` with two corrections that only read what the agent already holds: when several models answer one turn Hermes folds the advisers' prompts into the compressor's figure, so the answering model's own prompt size (`_last_prompt_size_tokens`) is used when it belongs to the same response; and `max_defaulted` is set when the compressor recorded that the window is the resolver's default.
- Token counters on a kept agent count from when it was built; the snapshot reports the difference since the turn began, so `tokens` is always one turn.
- The route answers from the running agent once it has made a model call (`source: "live"`; an agent that has not is never read, so the route cannot race the agent's own setup), else from the snapshot (`"last_turn"`). After a gateway restart both are gone and it answers from the session store (`"stored"`): cumulative token counters and the saved cache clock, validated by Hermes (`stored_prompt_cache_warm_until`), with `context: null`. An unknown session answers 200 with `source: "none"`, so a 404 always means "no plugin".
- Figures come from `gateway.session_usage.usage_stats` and `agent.prompt_cache_clock`, imported lazily inside `HermesAccess`. A missing helper empties its part of the answer. `build_metrics` copies an allow-list of numbers and short labels.
- A compression can move a turn to a new session id; the snapshot is filed under both ids, and the route asks the session store for every id of the conversation (`lineage`, `chain`) and answers with the newest figures. After a compression Hermes holds no real prompt size until the next response, so `context` is `null` for that moment and never the pre-compression size. Snapshots are capped at 256 (oldest dropped first).
- What each kind of provider yields, as read from Hermes: the built-in model loop records the provider's `usage` of each response (exact; a provider that sends none yields `null`, or Hermes's estimate marked `estimated` once it has one); a provider plugin that returns usage in the same shape is exact in the same way, with the window the plugin declares; the Codex app-server runtime reports the last request's input tokens and its own `model_context_window`.
- `now` (the gateway's clock) is returned with every answer because `warm_until` is on that clock.

### Rust (`session_metrics.rs`)

`get_session_metrics(agentId, sessionId)` calls the route through `GatewayClient::agent_json`. HTTP 404, 405 or 501 yields `bridgeAvailable: false`; an offline host or a rejected token is an error, which the frontend ignores and keeps what it shows. The session id is restricted to `[A-Za-z0-9._-]` because it becomes a path segment. The answer is rebuilt from an allow-list a second time (`parse_metrics`): negative or non-numeric values become `None`, context needs a positive limit, and `used` is passed through unclamped.

### Frontend

- **`src/lib/statusBar.ts`** (plain TypeScript, tests in `statusBar.test.ts`) holds all logic. Each segment has one `describe…` function returning a `StatusSegment` (`id`, `side`, `icon`, `text`, `compactText`, `tone`, `tooltip`, `meter`, `action`). `StatusBar.svelte` renders the list and knows nothing about what a segment means.
- **Context ring.** `describeContext` returns `icon: 'ring'`, `meter` (0–100, or `null` for unknown) and the percent as text, padded with figure spaces to the width of `100%` so the items after it do not move as the number changes. `StatusBarIcon.svelte` draws the `ring` icon from `meter`: a faint full circle and an arc from 12 o'clock clockwise (`pathLength="100"`, so the dash length is the percent), in `currentColor`, so the segment's tone colours it in any theme. A non-zero percent never draws less than a visible sliver. Compact mode is the ring alone (`compactText: ''`); the hidden screen-reader text still reads `Context window: 42%`.
- **Adding a segment:** write its `describe…` function, add it to the `segments` list in `StatusBar.svelte`, and give it a place in `COLLAPSE_STEPS`. A new icon goes in `StatusBarIcon.svelte`. Nothing else changes.
- **Turn tokens.** `App.svelte` looks up both `activeRuns` and `lastUsageBySession` with the status bar's session key. `describeTurnTokens` uses `runUsage ?? lastUsage` as a single report. A partial report leaves a dash for the missing count. Never fill a gap from a different turn, a rate estimate or bridge metrics, which can include whole-session totals. The focusable segment points to a tooltip with the report's scope, exact counts and any cache reads and writes. The existing run stream and recovery path supply all updates. No usage is rendered in the chat header.
- **Tokens per second (`src/lib/turnTiming.ts`, tests in `turnTiming.test.ts`).** Definition: output tokens divided by generating time. `applyRunStreamPayload` folds every event into `ActiveRunState.timing`. A generating stretch opens at the first `message.delta` or `reasoning.available` after the run starts or after a tool, and closes at `tool.started`, `subagent.start`, `approval.request` or the terminal event. The wait for the first token of every model call, tool execution and approval waits are therefore excluded. Times are the gateway's `timestamp` on each event, so frames replayed in a burst after a reconnect measure the same as live ones.
  - *While streaming:* the gateway usually reports token counts at the end of a turn, so the live figure divides streamed characters by 4 and is always marked `~`.
  - *When the turn ends:* `finalizeCompletedRun` computes `finalTurnRate` from `usage.output_tokens` and stores it per session. If the end of the run was learned by polling (`applyPolledRunStatus`) the last stretch is closed at the last event seen and the figure stays marked `~`.
  - *Known limits:* a model call that streams no text before calling a tool contributes its output tokens but no generating time, and reasoning the provider does not stream is counted the same way, so the rate of such a turn reads slightly high. Time to first token is the one figure on the local clock: from just before `POST /v1/runs` to the arrival of the first token frame. The stream has no event marking the start of a run, and the gateway's clock need not agree with this computer's.
- **Prompt cache countdown.** `toSessionMetricsView` converts `warm_until` to the local clock using the gateway's `now` at the moment the answer arrived, so a clock difference between the two machines does not shift the countdown. `cacheState` is `warm` before the deadline, `cold` at or after it (and for `0`), `unknown` for `null`. `StatusBar.svelte` runs the bar's only timer: one `setTimeout` armed for `cacheNextChangeDelayMs`, which is the moment the text next changes (once a minute, then once a second in the last minute), and only while the cache is warm and a session is in view. The time the state is judged against is read afresh on every tick and whenever the deadline changes.
- **When figures are fetched (`App.svelte`, `refreshSessionMetrics`).** Never on a timer. A fetch happens when a session comes into view, when a tool finishes in the session in view (at most every 5 seconds), when a turn ends, and after `refreshAll`, which is also what runs after a gateway restart or an account switch. A request that arrives while one is in flight runs once it finishes.
- **Across a gateway restart (`mergeSessionMetrics`).** A measured answer (`live`, `last_turn`) replaces what Iris holds. A `stored` or `none` answer never erases a measured one: the context figures are kept, and only a cache deadline the store still knows replaces the old one. If the plugin is gone after the restart the dashes return.
- **Narrow windows (`resolveSegmentModes`).** `bind:clientWidth` on the bar gives its width; segment widths are estimated from text length. `COLLAPSE_STEPS` is the ordered list of what gives way (collapse to `compactText`, or hide) and steps are applied until the segments fit. The turn counts hide together after the rate and before the context ring loses its label. The version is never hidden. Each side clips overflow independently so the tooltip can extend above the bar.
- **Visibility.** `ui.statusBarVisible`; the bar is not mounted while hidden. Session segments are produced only when a session is in view (`activeView === 'sessions'`, Settings closed, a session selected).
- **Styling.** `.iris-statusbar*` and `.iris-status-*` in `src/theme/glass.css`, tokens only. Compact density uses a shorter bar. Tones map to the semantic inks: `ok` (warm cache), `warn` (cold cache, context from 70%, update available), `danger` (context from 90%).

---

## 8c. Chat Transcript & Activity Stream

**Rule: only a user message and a written reply get a bubble.** Tool calls, tool results, reasoning and status updates are items of an activity stream: small gray lines with no background, border or pill. Do not put a box inside the transcript for them, and do not render an assistant bubble that has no text.

### One model for stored and live turns (`src/lib/transcript.ts`)

Plain TypeScript with no Svelte or DOM dependency (tests in `transcript.test.ts`). Two builders produce the same structure, which is why a turn looks the same while it streams and after it is reloaded:

- `buildHistoryTurns(messages)` groups the rows of `GET /api/sessions/{id}/messages`. A turn starts at a user message and runs to the next one.
- `buildLiveTurn(run)` builds the turn of an `ActiveRunState` from its event timeline (`run.parts`).

A `Turn` is a list of blocks in the order things happened: `user` (a bubble; `steer: true` for a mid-turn steer), `reply` (a bubble, never empty) and `activity` (the stream). Text, tools, text is three blocks: reply, activity, reply. `mergeTurns` appends the live turn to the stored ones.

| Source | Becomes |
|---|---|
| Assistant row with `tool_calls` and no text | tool items only; no bubble |
| Assistant `tool_calls` entry plus the `tool` row with the same `tool_call_id` | **one** tool item (arguments, result, state, duration) |
| `tool` row whose call is outside the loaded window | one tool item without arguments |
| `reasoning` / `reasoning_content` | a reasoning item, before the text of the same row |
| `display_kind: hidden`, role `session_meta` or `system` | nothing |
| User row with `display_kind: steer` | a `user` block inside the running turn (a delivery envelope around the text is removed by `unwrapSteer`) |
| User row with `display_kind` `model_switch`, `async_delegation_complete`, `process_complete` | a status item (a gateway notice, not something the user typed) |
| Assistant row with `display_kind: failed_turn` | turn outcome `failed`, the text as an error status item |
| Hidden row with `finish_reason: interrupted` | turn outcome `stopped` |

- **Tool state in stored turns:** there is no error flag on a stored result, so `isToolResultError` judges the top-level shape of a JSON result (non-zero `exit_code`, `success: false` with a message, or a non-empty `error`), never words in the text. A call with no result is `unknown`, not `running`.
- **Live order:** the gateway reports `reasoning.available` once a model response is complete, so it arrives after that response's text. `buildLiveTurn` moves reasoning that directly follows text in front of it, which is the stored order.
- **Timing:** `applyRunStreamPayload` stamps every timeline part with `at` (and `endAt` for text) and the run with `endedAt`. A block's duration runs from the previous boundary of the turn (the user message, or the end of the previous text) to the end of the block; stored turns use message timestamps for the same boundaries. Stopped and failed blocks state the time since the start of the turn. Live and reloaded figures can differ by about a second. A `tool.completed` event with no duration (or 0) is timed with the local clock.
- **Summary line:** `activitySummary(block)` gives `Worked for 2m 13s · 5 tool calls`, `Stopped after …`, `Failed after …`, `Thought for …` (reasoning only), with `· N failed` when tool calls failed.
- **Folding:** `isActivityOpen(block, mode, userChoice)` is the single rule. The user's choice for that block always wins; otherwise a running block is open unless the mode is `hidden`, and a finished block is open only in `expanded`. Every block of a running turn has state `running`, so nothing folds before the turn ends. `foldedVisibleItems` returns the items that stay on screen while folded: failed tools and error status items.
- **Needs the user:** a pending approval is `Turn.needsInput` and is never an activity item, so no mode or fold can hide it. It is rendered as `ApprovalCard`.

### Message times (`src/lib/messageTime.ts`, `MessageTime.svelte`)

**Rule: a bubble shows the time of its own message, or nothing.** A time is never taken from the session or from a neighbouring message.

- **Where a time comes from:** `UserBlock.atMs` and `ReplyBlock.atMs` (milliseconds since the epoch, or `null`), filled by the two builders. Activity blocks and their items carry none, so there is one time per bubble and none per tool call.

  | Bubble | Stored turn | Live turn |
  |---|---|---|
  | User message | `timestamp` of its row | `run.timing.sentAt`, else `run.startedAt` (the pending turn: the moment of the send) |
  | Steer | `timestamp` of its row | `at` of the `steer` part |
  | Reply | `timestamp` of its assistant row, which the gateway writes once that model response is complete | the newest part of a run that has not ended: `at` (first text); any other text part: `endAt` (last text); a note: `at` |

  The gateway returns `timestamp` (epoch seconds, the host's clock) on every row of `GET /api/sessions/{id}/messages`; no plugin route is involved. Live times are this computer's clock, so a time can shift slightly when the stored turn replaces the live one. A missing, zero, negative or unparseable value is `null` (`validTimeMs`), and a `null` renders no element.
- **Label (`formatMessageTime(atMs, nowMs)`):** calendar days are compared in the local time zone, never elapsed hours. Same day: the time. One day back: the locale's word for yesterday (`Intl.RelativeTimeFormat`, `numeric: 'auto'`) and the time. Two to six days back: short weekday and time. Otherwise (also a time a day or more ahead of this clock): short month, day and time, with the year when it differs from the current one. Everything is `Intl.DateTimeFormat` with no locale argument, so the wording, date order and hour cycle are the webview's; there is no date library. Formatters are cached by shape. `formatFullMessageTime` is `dateStyle: 'full'` with `timeStyle: 'long'` (seconds and zone). The `MessageTimeFormat` argument (locale, `hour12`, time zone) exists for the tests.
- **Hour cycle:** the webview derives 12 or 24 hours from its locale. An operating system clock format that was changed away from the locale's default is not visible to the webview and is not read.
- **One timer (`watchDayChange`):** a label depends on the current day only, so `ChatWorkspace.svelte` holds one `clockMs` that changes once a day. The watch is a single `setTimeout` for the next local midnight that sets itself again, plus a `visibilitychange` listener that compares the day when the window returns (a suspended computer fires the timeout late). It runs only while timestamps are shown. Do not give `MessageTime` a timer or a "minutes ago" label: that would need one update per message per minute.
- **Element:** `<time datetime="…ISO…" title aria-label data-full tabindex="0">`. The pointer gets the full time from `title`; keyboard focus draws `data-full` in a `:focus-visible::after` note, which is why the element is a tab stop.
- **Layout (`.iris-msg-time`, `.iris-bubble-timed` in `app.css`):** the element is a child of the bubble, absolutely positioned beside it and vertically centred (`top: 50%` with `translateY(-50%)`), on the side facing the middle of the chat: `right: calc(100% + gap)` for the user side, `left: calc(100% + gap)` for the assistant side. It takes no space in the flow, so a bubble's height and the gaps between bubbles are the same with timestamps on or off. To keep room beside even a full-width bubble, `.iris-bubble-timed` caps its width at `min(100% - var(--iris-msg-time-lane), max(share, floor))`: the lane (`MESSAGE_TIME_LANE_REM`, 4.5rem at text size 1, in `chatBubbles.ts`) is only taken off where the share would otherwise leave less than that. The label is `max-content` up to the lane minus the gap and wraps onto a second line beyond it. The keyboard note opens over the bubble, away from the column edge. `src/dev/ChatWidthCheck.svelte` checks in a real layout that each timestamp is outside its bubble, inside the column and centred on it. Font size, lane and gap multiply by `--iris-text-scale` (§8e), with a floor of 8px. Colours are `--text-dim`, `--text-muted`, `--text` and the `--float-*` tokens.
- **Copying:** `user-select: none` keeps the label out of a selection and so out of the clipboard.
- **Tests:** `messageTime.test.ts` (every label range, year, midnight, 12 and 24 hours, a second locale, the day watch, the stylesheet contract), `transcript.test.ts` (**message times**: stored, missing, streaming then finished) and `components/messageTimestamps.svelte.test.ts` (the mounted chat: element, missing time, setting off, midnight, a streamed reply).

### Forking at a saved message

Stock `POST /api/sessions/{id}/fork` receives `{}`, ends the source as branched and copies the full transcript. The sidebar, `/fork` and the automatic fork on a read-only send retain that contract. Never send a cutoff to this endpoint.

For message forks, Rust opts into `X-Iris-Fork-Revision: 1` on the existing latest-page request. The optional [bridge](plugins/iris-gateway-bridge/README.md#message-forks) returns an opaque revision in the same header. Rust exposes it as `forkRevision` and keeps the bearer in the backend. A redirected or multi-session transcript cannot establish a single physical prefix. A missing revision, missing or unsafe id, active turn or failed reload also blocks the action with an explanation.

`buildHistoryTurns` carries the saved row id and owning session on each user or assistant bubble. A multipart row has one boundary. Live blocks, tool lines and notices have none. `MessageTime` places a 14px icon in a 28px button beside the bubble, reserving 36px plus the scaled label width. With no time it reserves just 36px. The focused date hint opens towards available space inside the scroll area.

Desktop and web dispatch `fork_through_message` to the same authenticated profile route. A retry of the same cut after an error reuses the request id. Rust checks the echoed cutoff, revision, parent and writable child before inheriting the source folder fallback and model choice. The app copies reasoning effort, keeps the source and its draft, and selects the child only if the source is still selected. The handler never enters the send path. Coverage includes the mounted chat and app, the Rust scripted gateway and the bridge’s SQLite fixtures.

### Reloading the open transcript

`SessionSidebar.svelte` offers **Reload transcript** in the open saved session's actions menu. The menu disables it while `ChatWorkspace.svelte` is loading history. The menu and the inline **Retry** call `App.svelte`'s `reloadTranscript`, which rechecks the agent and session key against `sessionInView`, rejects pending sessions and overlapping manual requests, and increments only that key's `historyVersion`. Host and list refresh (`Ctrl+R`) still goes through `refreshAll`.

Opening a saved chat or changing its history version triggers `getSessionMessages(agentId, sessionId, 200)`. An automatic update such as turn completion can supersede a manual read. Effect cleanup discards late results. A same-chat reload keeps the transcript mounted, including on failure, so a reader who scrolled up stays in place. Switching chats clears the old history before the new response arrives. See `src/reloadTranscript.svelte.test.ts`.

### The live turn is not shown twice

The gateway stores a run's user message when the run starts and each step as it completes. Reloading history while a run is going (Reload transcript, switching sessions and back, a run that ended without `completed`) therefore returns part of the same turn that the live view shows. That used to render the message twice; it was a rendering duplicate, not a second send.

`findLiveTurnInHistory` identifies the stored copy: only the last stored turn can be it, its user text must equal what was sent (`runInputText`, the same text `buildRunInputPayload` sends), and its message id must be higher than the highest stored id known when the message was sent (`highestMessageId`, kept per run id in `ChatWorkspace.svelte`). When no id is known for the send, the message timestamp must not be older than the run's start by more than ten minutes. An earlier message with the same text is therefore kept. `mergeTurns` leaves the copy out and shows the live turn, which holds everything the copy does.

When a completed run is replaced by its stored turn, `carryFoldChoices` moves the user's fold choices from the live block ids (`run:<runId>/a0`) to the stored ones (`m<messageId>/a0`); block ids differ only in the turn id.

### Components

- `ChatWorkspace.svelte` derives `turns` and renders them. It owns the fold choices and the set of expanded lines (reset when the session changes), and the transcript's `role="status"` live region, which announces `describeTurnAnnouncement` (working, waiting for approval, finished with the summary). Lines and the timer are not announced.
- `ActivityStream.svelte` renders one activity block. Open (running, or finished and listed): the lines in the activity window described below. Running: `LiveStatusLine` underneath. Finished: the summary line as a toggle, and `foldedVisibleItems` when folded.
- `ActivityLine.svelte` is one line: state glyph, tool name, one-line summary, duration. Clicking it shows arguments and result in a plain `<pre>`. `formatToolArgs` and `formatToolResult` run only while the line is expanded.
- `LiveStatusLine.svelte` holds the only timer of the transcript (one `setInterval` per running turn). Lines have no timers.
- Styles are the `iris-activity-*` rules in `app.css`.

### The activity window (`ActivityStream.svelte`, `src/lib/activityScroll.ts`)

**Rule: every open list of lines is the same capped window, whatever the state of the turn.** There is one element (`.iris-activity-window`, `data-activity-window`) and one cap; do not add a second list variant for finished turns or for a detail mode. (The cap was once applied to running streams only, which left reopened turns and Expanded mode growing without limit.)

- **Cap:** `ACTIVITY_WINDOW_ROWS` (10, in `transcript.ts`). The component passes it as `--iris-activity-rows` and `app.css` sets `max-height: calc(rows * (1.55em + 2px))`. One row is one line: `.iris-activity-line` has that same `min-height`. Because the unit is `em` of the stream's scaled font size, the cap follows the chat text size (§8e) with no code.
- **Below the cap** the window is a plain group: `data-scrollable="false"`, no `tabindex`, no mask, no scrollbar, no reserved space, no wheel listener.
- **Past the cap** (`scrollEdges`): `data-scrollable="true"` and `tabindex="0"`, so arrow keys, PageUp and PageDown scroll it natively; `role="group"` with the label `Agent activity, N lines`. The scrollbar is the app's slim one with a transparent thumb until the region is hovered or holds focus, and it sits in the chat gutter (negative right margin of `--iris-chat-scrollbar`), so lines keep their width when scrolling starts.
- **Fades:** `data-fade-top` and `data-fade-bottom` set the two lengths of one `mask-image` gradient, each only while lines are hidden on that side.
- **Following (`nextFollowing`):** a running window is put at its end after every new line and every height change (a `ResizeObserver` on the window and its lines covers expanded details, text size and chat width). On a scroll event it follows when within `ACTIVITY_FOLLOW_GAP_PX` of the end, stops only when the position moved up, and otherwise keeps its state; growth underneath never counts as scrolling away. The end test is `isNearScrollEnd` from `textZoom.ts`, the same function the transcript's own stick-to-end uses, with a smaller gap. Opening a line's details also stops following. A finished window is never moved and starts at its first line.
- **Wheel (`handleWindowWheel`):** the webview scrolls the window, and a wheel gesture that starts at an end scrolls the transcript by itself. A gesture that started inside the window stays attached to it, so once the window reaches its end the remaining events of that gesture (within `WHEEL_GESTURE_MS`) are applied to the `[data-transcript-scroll]` element by hand. The listener is non-passive, attached only while the window scrolls, and ignores Ctrl/Cmd+wheel (text size).
- **Failed lines out of view (`hiddenLines`):** counted per side from the positions of the failed lines in the DOM and shown as a small text button at that edge of `.iris-activity-region` (`data-activity-jump`), outside the masked window. A click centres the nearest one and focuses it.
- **Details:** inside the window a `<pre>` has no height limit and no scroll of its own; it uses the window's scroll. Only details of failed lines under a folded summary (outside any window) keep `max-height` and their own scroll.
- **Text size:** the window carries `data-zoom-scroll` (`follow` while it follows, otherwise `keep`) and its lines `data-zoom-anchors`, so a text size change keeps its reading position like the transcript's (§8e).
- **Transcript stick-to-end:** a capped window does not change height while it streams, so the transcript only moves for what is added outside it. `ChatWorkspace` still scrolls to its end on every turn update while pinned.
- **Tests:** `activityScroll.test.ts` (rules and the stylesheet contract) and `components/activityStream.svelte.test.ts` (jsdom, with supplied geometry: below the cap, past it, finished and Expanded, follow and unfollow, wheel hand-over, error count and jump). jsdom does no layout, so real heights are checked on the dev check page.

### Layout stability

- Reloading the session in view keeps the scroll position; only opening a session jumps to its end.
- When a block folds without a click (the turn ended) and it lies above the visible part of the transcript, `ActivityStream` corrects the transcript's `scrollTop` by the change in height, so text the user is reading does not move. With the end of the transcript in view, the end stays in view.
- The activity window is `position: relative`. Visually hidden labels inside it are absolutely positioned; without a positioned ancestor they would not scroll with the window and would add blank height to the transcript.

### Limits

- A running stream keeps the newest `ACTIVITY_LIVE_RENDER_LIMIT` (150) lines in the DOM and a finished one the first 150; a button adds `ACTIVITY_RENDER_STEP` more.
- Live tool previews and result previews are capped at `LIVE_DETAIL_LIMIT` (4,000 characters) in the reducer. Expanded details are cut at `ACTIVITY_DETAIL_LIMIT` (20,000 characters) with a note of how much is not shown.
- While a tool runs, only the gateway's short `preview` is known. Full arguments and results come from the stored messages, so the one-line summary of a line can read differently live (the gateway's wording) and after a reload (`summarizeToolArgs`).
- Motion is a fade-in for new lines of a running stream and a spinner; both are off under `prefers-reduced-motion` (the spinner becomes a still dot).

### Dev check

`pnpm run dev`, then open `/dev-checks/activity-stream.html`. It mounts the real `ChatWorkspace` over an invented transcript and a stand-in gateway (`src/dev/activityStreamBackend.ts`) that plays scripted runs with the real reducer and stores messages the way a gateway does: a short run, a run with 70 tool calls, one that asks for approval and one that fails. The stored transcript includes a turn with 24 tool calls, for the window of a reloaded turn. The header also sets the chat width and the chat text size, because the window is capped in rows of text. The chat's own Stop, Steer and approval buttons work on the scripted run. **Run check** verifies the structure on screen (no empty reply bubble, nothing boxed inside a stream, no stream inside a bubble, every open list inside a window no taller than its cap in rows and marked as scrolling exactly when it overflows, no details scrolling by themselves inside a window, no user message twice in a row) and sets `document.body.dataset.activityStreamCheck` to `pass` or `fail`. It is not part of the production bundle.

---

## 8d. Folder Chooser, New Project Dialog and Folder Browser

**Rule: every place where the user gives Iris a folder renders `src/lib/components/FolderChooser.svelte`.** Do not add a text field for a folder path.

### Local and remote hosts

- **A host is local when its gateway address is a loopback address** (`127.0.0.1`, `localhost`, `::1`): `is_local_base_url` in `deploy.rs`, `isLocalBaseUrl` in `settings/workspace.ts`, `folderSourceForHost` in `projectFolder.ts`. Nothing else is consulted. A gateway reached through a forwarded loopback port therefore counts as local although its disk is elsewhere; **Enter path manually** covers that case.
- **Projects are not tied to hosts or agents.** A project is a name and a folder path; a session belongs to it when its recorded folder is that path or below it, whichever host the session runs on. Agents are tied to a host (`agent.hostId`) and may name a folder as `defaultProject`. The forms that add a project therefore ask **Folder is on** only to know where to look, and do not save the answer.

### Surfaces

| Surface | File | Host the folder is looked for on | Duplicate check |
|---|---|---|---|
| **New project** dialog (sidebar `+`, folder drop) | `components/AddProjectDialog.svelte` | chosen in the dialog; starts on the sidebar's host filter, else the first local host | yes, with **Go to …** |
| Settings, project **Folder** | `settings/sections/AgentsProjectsSection.svelte` | chosen in the form; an edited project starts on the host of an agent that has it as default | yes, opens that project's form |
| Settings, agent default folder (**Another folder…**) | same file | the agent's host | no |
| New session, **Another folder** in the folder control beside the composer (§6b) | `components/SessionFolderControl.svelte` | the session's agent's host | no |
| Settings, **Hermes home** | `settings/sections/HostsGatewaysSection.svelte` | this computer | no |
| Settings, account switcher folder | `settings/sections/AccountsSection.svelte` | this computer; the section keeps its own validation (`showStatus={false}`) | no |

### How the chooser works

- **Local host: the system folder dialog.** `pickLocalFolder` (`projectFolderIpc.ts`) calls `open({ directory: true, multiple: false, defaultPath })` of `@tauri-apps/plugin-dialog`. The Rust side registers `tauri_plugin_dialog::init()` and the capability file grants only `dialog:allow-open`. A cancelled dialog resolves to `null` and nothing changes.
- **Remote host: `RemoteFolderBrowser.svelte`,** rendered inline by the chooser: breadcrumb, up one level, home and root shortcuts, a hidden-folders switch, the list of sub-folders, **Select this folder**. It asks `list_host_folders`, which calls the plugin route on the host's own base URL (no profile prefix) with the host's bearer token attached in Rust.
- **No plugin on the remote gateway:** the route answers 404, 405 or 501 without the plugin's own error marker (`error.type == "iris_bridge_error"`), which `classify_response` reports as `no_bridge`. The chooser then shows a note saying why and a typed path field in place of **Choose folder**. This is the only case in which the typed field replaces the button. A missing folder is also a 404, but carries the marker and is reported as `missing`.
- **Enter path manually:** always present, collapsed. The typed text becomes the folder on `Enter`, **Use path** or when the field loses focus, never per keystroke, so a caller that saves on change is not handed half a path.
- **Checking:** every chosen folder is checked where it lives through `inspect_folder(hostId, path)`: `fs::metadata` for a local host, the plugin route with `entries=0` for a remote one. `evaluateFolder` (`projectFolder.ts`) turns the answer into a `FolderVerdict` with `canUse`; the caller disables its submit button on it. A folder that could not be checked (`no_bridge`, `unreachable`) is `unverified` and may be saved, with the reason shown. A folder that was already saved (`baseline`) is only warned about when it is not found, because nothing records which host it is on.
- **Git:** `git_info` (Rust) and `git_info` (plugin) look for a `.git` folder, or a `.git` file pointing at a linked work tree, in the folder and its parents, and read the branch from `HEAD`. Git is never run.
- **Remembered start folder:** after a pick the parent folder is stored per host in `ui.folderStartDirs` (`remember_folder_start_dir`). `get_folder_start_dir` does not return a local folder that no longer exists. The browser falls back to the host's home folder when the folder to start in is gone (`shouldRetryFromHome`).
- **Display name:** `nextProjectName` fills the name from the folder until the user types one of their own.
- **Saving:** the dialog saves through `settings_create_project`, the same command as Settings, so there is one set of validation rules and `iris://config-changed` updates the rest of the app.

### Dropped folders

- The webview's native drag-and-drop events (`getCurrentWebview().onDragDropEvent`, wrapped by `listenFolderDrops`) carry full paths, which a DOM `drop` event does not. `App.svelte` listens once, converts the physical position to CSS pixels, and hit-tests `document.elementFromPoint(...).closest('[data-folder-drop]')`. Targets are the sidebar list while grouped by project (`projects`) and the open dialog (`dialog`); a drop anywhere else is ignored.
- A drop opens the dialog (or updates the open one) with the first dropped path and the first local host. The path is checked like any other, so a dropped file is refused. With no local host configured, the dialog explains that a dropped folder is on this computer.

- The same listener serves the chat: the chat workspace is marked `data-folder-drop="chat"`, and anything dropped there is handed to the composer as attachments (§8f). The Projects section and an open dialog keep their own marks, so a folder dropped on them still starts a project.

### Plugin route (`plugins/iris-gateway-bridge/folders.py`)

- `GET /api/iris/fs/dirs?path=<absolute folder>&hidden=0|1&entries=0|1`, registered through `_http_route_table` like the provider routes, so it also exists under `/p/<profile>`. An empty `path` means the home folder of the account the gateway runs as.
- Answer: `path`, `name`, `parent`, `separator`, `home`, `roots`, `entries` (`{ name, path }`, at most 2000, with `truncated`), and `git` (`is_repo`, `is_root`, `branch`).
- Folders only and read-only: files are never listed or opened (except `.git/HEAD`), a file path is refused with `not_a_directory`, and only absolute paths are accepted. Every request first runs the gateway's own bearer check (`_check_auth`) and is refused with 503 when that method is missing. Unexpected errors are answered without the exception text.
- Rust rebuilds the listing from an allow-list (`parse_listing`) before it reaches the webview.

### Tests

- `src/lib/projectFolder.test.ts`: path helpers, duplicate detection, name pre-fill, `evaluateFolder`, the browser's state transitions.
- `src/lib/components/projectFolderSurfaces.svelte.test.ts` (jsdom): the dialog with the IPC module mocked, for a local host, a remote host with and without the plugin, and a dropped folder.
- `src-tauri/src/folders.rs`: local checks, git detection, response classification, the allow-list, and the client against a scripted gateway.
- `plugins/iris-gateway-bridge/tests/test_folders.py`: the route, including a file path and unauthenticated calls.

---

## 8e. Text Size of the Chat and the Sidebar (`src/lib/textZoom.ts`)

**Rule: a region's text size is a scale factor its own sizes derive from, never a zoom of the page.** Do not use the CSS `zoom` property, a transform, or the webview's zoom level for this. Geometry read with `getBoundingClientRect`, pointer coordinates and popup placement therefore stay in ordinary window pixels at every size.

- **Two regions:** `chat` (the root of `ChatArea.svelte`) and `sidebar` (the `<aside>` of `SessionSidebar.svelte`). Each root has `data-zoom-region="<name>"`, the class `iris-text-scale`, and an inline `--iris-text-scale` (unitless, `1` at 100%) written by `textScaleStyle(percent)`.
- **How sizes follow the scale (`app.css`, `.iris-text-scale`):** inside a region root the Tailwind theme values that utilities are built from are redefined as `calc(<default> * var(--iris-text-scale, 1))`: `--spacing` (every padding, margin, gap, `h-*`, `w-*`, `size-*`, `min-h-*`, `max-h-*` utility) and `--text-xs` to `--text-2xl`. The root also sets `font-size` to `1rem` times the scale for anything that inherits it. The markdown styles are in `em` and follow the message's font size.
- **Writing styles inside a region:**
  - Use spacing-scale utilities for anything that should grow with the text (`min-h-11`, `pl-7.5`, `max-w-55`), not arbitrary pixel values (`min-h-[44px]`).
  - A font size in pixels is written `text-scaled-[11px]`, a utility defined in `app.css` as `font-size: calc(11px * var(--iris-text-scale, 1))`. A plain `text-[11px]` would stay 11px at every size.
  - Plain CSS multiplies by the property itself, with `1` as the fallback, as the code block and `iris-activity-*` rules in `app.css`, the icon size in `SidebarIcon.svelte` and the slot of `SessionStatusSymbol.svelte` do.
  - The same components render at the standard size wherever the property is unset (Settings, dialogs, the model picker popover).
- **What deliberately does not follow the scale:** the chat column limit (`--iris-chat-max-width`) and its gutters are in `rem`, and `rem` is not changed, so the four chat widths of §8 are identical at every text size. The sidebar pane width is set in pixels by `SidebarFrame.svelte`, outside the region root. Borders, corner radii and hairlines stay as they are. Popup menus are rendered outside the region roots and are not scaled; their placement code assumes fixed sizes.
- **Limits and steps:** `TEXT_ZOOM_MIN` 70, `TEXT_ZOOM_MAX` 200, `TEXT_ZOOM_STEP` 10. `resolveTextZoom` applies a `step`, `set` or `reset` action; `applyTextZoomAction` applies it to one region and leaves the other alone.
- **One path for every input:** `setTextZoom(region, action, announce)` in `App.svelte` is the only place a size changes. The wheel and the keyboard call it through `nudgeTextZoom` (shows the indicator, saves once 400 ms after the last change, so a turning wheel does not write the file per notch); the Settings controls call it through `handleSettingsChange` (saves at once). Settings reads the same two state values, which is why the three cannot disagree.
- **Wheel input (`installTextZoomInput`):**
  - A passive, capturing `wheel` listener on the window is always attached. It ignores events without Ctrl or Cmd, finds the region with `zoomRegionOf(event.target)` (`closest('[data-zoom-region]')`), and feeds the event to the accumulator. Being passive, it never delays scrolling.
  - A second, non-passive `wheel` listener only calls `preventDefault()` on Ctrl/Cmd+wheel, which is what stops the webview from zooming the page. It is attached on `keydown` of Ctrl or Cmd and removed on `keyup` and on window `blur`, so ordinary scrolling never passes through a blocking listener. It cancels the event wherever the pointer is, including outside both regions.
  - A trackpad pinch arrives as Ctrl+wheel without a key press. The passive listener arms the blocking one on the first such event and disarms it on the next wheel event without the modifier. The first event of a pinch is therefore not cancelled.
- **Accumulation (`createWheelZoomAccumulator`):** distance is added up until it reaches one notch (`WHEEL_NOTCH_PX`, 100), which makes one step and clears the total. A single event of at least `WHEEL_NOTCH_MIN_PX` (50) counts as a whole notch, because a stepped wheel reports fewer pixels per notch on a scaled display. The total is dropped when the direction reverses, when the pointer changes region, and after `WHEEL_IDLE_RESET_MS` (250). Steps are never closer than `WHEEL_MIN_STEP_INTERVAL_MS` (50), and one event never makes more than one step.
- **Keyboard:** `app.textSizeIncrease`, `app.textSizeDecrease` and `app.textSizeReset` in the shortcut registry (§7), handled in `App.svelte` and always cancelled. They act on `TextZoomInput.activeRegion()`: the region last pointed at (`pointerover`) or focused (`focusin`), whichever happened later; the chat before either.
- **Reading position (`captureReadingPosition`):** called before a size changes; the function it returns is called after the next update. It looks at every `[data-zoom-scroll]` element inside the region. A scroller marked `data-zoom-scroll="follow"` (the transcript) that is within `FOLLOW_BOTTOM_GAP_PX` of its end is put back at its end. Otherwise the first block reaching below the scroller's top edge is the anchor (the children of the `[data-zoom-anchors]` element inside the scroller, or the scroller's own children), together with how far into the block that edge lies, and `scrollTop` is corrected so the same point is on the edge again. To give a new scroller this behavior, add the attributes; no code changes.
- **Indicator:** `TextZoomIndicator.svelte`, rendered by `App.svelte` while `zoomIndicator` is set. It is `pointer-events: none`, positioned over the top of the region's scroller, and removed after 1.4 s, the length of the `iris-zoom-indicator` animation.
- **Tests:** `textZoom.test.ts` (Node) covers limits, stored values, actions, region lookup, accumulation, the anchoring arithmetic and the stylesheet contract. `textZoomInput.test.ts` (jsdom) covers the window wiring: which events change which region, that Ctrl+wheel is cancelled everywhere while ordinary wheel events are not, when the non-passive listener exists, and `captureReadingPosition` with supplied geometry.
- **Checking by hand:** jsdom does no layout, so proportions, clipping and the reading position are checked in the running app. Use Ctrl+wheel over each region at 70%, 100% and 200%, in both session list densities and all four chat widths, while an answer is streaming, and after a restart. A window started with `IRIS_ALLOW_MULTI_INSTANCE=1` and `IRIS_CONFIG_PATH` set to a scratch copy of the config keeps the real config untouched.

---

## 8f. Attachments (`src/lib/attachments.ts`, `src-tauri/src/attachment*.rs`)

**Rule: the webview never holds file content.** It names a file by path or by id and shows a chip made of a name, a size and, for pictures, a small thumbnail. Rust reads, fits, uploads and sends the file. This keeps large files out of the webview's memory and keeps the gateway token in Rust, since the request that carries the file is built there.

### What the gateway accepts, and what Iris does with it

Hermes's API server takes pictures as `image_url` parts with `data:` URLs (PNG, JPEG, GIF and WebP, at most 10, in a request of at most 10 MB) and has no route for any other file. It stores a message as text, with one `[Image attached at: <path>]` line per picture, the path ending in `api_<first 32 hex characters of the SHA-256 of the bytes>.<ext>`; newer gateways add one `[screenshot]` line per picture after those. A gateway that expands `@` references does so for API clients in its own working folder, not in the session's project folder, so a `@file:` reference sent as typed is looked up in the wrong place (and answered with a `file not found` warning, or with another file of the same name). A `@url:` reference has no such problem: the gateway fetches the page and appends its text for the model. From that follows how each kind of attachment travels:

| Kind (`StagedAttachment.kind`) | How it reaches the agent | Local host | Remote host |
|---|---|---|---|
| `image` | `image_url` part, fitted to the request in Rust (`fit_images`) | yes | yes |
| `text` (text file up to 256 KB) | Written into the message as `--- Attached file: name ---` … `--- End of name ---` | yes | yes |
| `file` (anything else) | Named in the message by its path on the agent's host | the file's own path | uploaded first through the plugin; without the plugin the chip is refused with the reason |
| project file, folder, `@file:` / `@folder:` reference | Named in the message by its path on the agent's host | yes | yes when the plugin serves the search; otherwise the menu entries are left out |
| web page | A `@url:` reference, which the gateway fetches; a gateway that does not leaves the address for the agent's web tools | yes | yes |

Paths are listed in one block at the end of the message:

```text
[Attached files: these paths are on your host. Open them with your file tools when you need their content.]
- file "report.pdf" (application/pdf, 1.2 MB): /workspace/demo-app/report.pdf
- folder "src": /workspace/demo-app/src
- file "README.md": /workspace/demo-app/README.md
[End of attached files]

[Attached web pages: read them with your web tools if their content is not included with this message.]
- @url:https://example.com/guide
[End of attached web pages]
```

A reference typed as `@file:README.md` is listed in the files block with its resolved path and left in the sentence as `@README.md`, a form no gateway expands (`mention_as_sent`; a value that could be read as another kind of reference, such as a drive letter, is put in backticks instead).

A message with pictures and nothing typed is sent with the question the gateway would add itself (`What do you see in this image?`), so the stored text equals what Iris sent.

### Rust

- **Staging (`attachments.rs`, `AttachmentStore`):** files live under `attachments/` beside the config file (so `IRIS_CONFIG_PATH` isolates them). `<id>.json` describes a staged attachment; `<id>.bin` exists only for bytes Iris made itself (a clipboard picture, a screenshot, pasted text). A file the user picked stays where it is and is never copied or removed. `classify` tells kinds apart from the first bytes, not from the extension.
- **Clipboard and screenshots:** `read_clipboard` (`arboard`) returns copied files, else a picture, else text. `list_capture_targets` and `capture_target` (`xcap`) list and capture screens and windows; `attachments_capture` hides the Iris window, waits for the desktop to repaint, captures, and always shows the window again.
- **Sending (`attachment_send.rs`, `send_turn`):** `compose` builds the `input` and the message text from the typed text and the chips, in chip order. `fit_images` sends a supported picture of up to 3 MB as it is, re-encodes anything else, and shrinks the largest picture step by step until the request fits; when it cannot fit, the send is refused with a message instead of a request the gateway would reject. `@file:` and `@folder:` references in the text are resolved against the session's project folder (`resolve_host_path`), added to the path block and rewritten in the text; web pages are checked (`checked_page_url`: `http` or `https`, no sign-in details, at most 5) and listed as `@url:` references. `send_turn` returns `{ runId, inputText, images }`; staged files are released only after the gateway accepted the run, so a failed send leaves the chips usable.
- **Uploads (`attachment_host.rs`):** `upload_file` streams the file from disk with chunked transfer encoding (the gateway's size check applies to `Content-Length`; the plugin enforces its own limit while reading). Progress is emitted as `iris://attachment-progress` events; `attachments_cancel_upload` and removing a chip abort the transfer and delete an uploaded copy. `host_capabilities` reports `{ local, reachable, bridge, uploads, maxUploadBytes, projectFiles, visionLookup }` per agent.
- **Project files (`project_files.rs`):** a breadth-first walk of the project folder for a local host, the plugin route for a remote one, with the same rules on both sides (dependency and build folders skipped, hidden entries off by default, bounded depth and count). Only names and sizes are read.
- **Copies of sent pictures (`SentImageCache`):** `attachments/sent/<hash>.thumb` and `.full`, keyed by the same hash the gateway uses in the stored file name. That is how a reloaded message finds its picture again without asking the gateway for it. For a local host a picture that was not sent from this Iris is read from the recorded path, but only when the file name has the gateway's `api_<hash>.<ext>` form.
- **Cleanup:** `attachments_prune` runs at launch with the ids saved drafts still use; staged records older than a day that nothing refers to are removed, and the cache of sent pictures is bounded.

### Frontend

- **`attachments.ts` (plain TypeScript):** chips and the rules for adding them (`addChips`: duplicates, at most 20 chips, 10 pictures and 5 web pages, what a remote host can receive), web addresses (`checkPageUrl`, `chipFromUrl`), chip state while uploading (`markUploading`, `applyUploadProgress`, `markUploaded`, `markFailed`, `sendBlocker`), the menu (`buildAttachMenu`), `@` references (`mentionQueryAt`, `formatMention`, `insertMention`), draft persistence (`parseStoredChips`, `reconcileStoredChips`), recent files, and reading a sent message (`parseSentMessage`).
- **`attachmentsIpc.ts`:** the commands above, and the system file dialog. It is the second file allowed to load the Tauri dialog plugin, for `open` only (§7a, `nativeDialogs.test.ts`).
- **Components:** `AttachMenu.svelte` (the plus button and its menu, built on the shared menu styling and `menuKeys.ts`), `AttachmentChips.svelte`, `AttachmentPreviewDialog.svelte`, `ProjectFilePicker.svelte`, `ScreenshotPicker.svelte`, `AttachUrlDialog.svelte`, `MentionPalette.svelte`. `ChatWorkspace.svelte` owns the actions.
- **Chips belong to a session, not to the view:** staging and uploads finish later, possibly after the user moved on, so every change goes through `onAttachmentsPatch(sessionKey, patch)` and lands in the right session's draft.
- **Menu entries are left out, not disabled, when the host cannot serve them:** the two project entries need `projectFiles`. With no project folder on the session they are shown disabled with the reason. Capabilities are asked again each time the menu opens, so installing the plugin on a host shows up without a restart.
- **Paste:** `Ctrl+V` with files or a picture on the clipboard is cancelled in the webview and read again in Rust, which gets real paths. Text longer than `LONG_PASTE_CHARS` (3000) becomes a text attachment; shorter text is pasted as usual.
- **One reading of a message for live and stored turns:** `send_turn` returns the text exactly as sent, and the live turn's user block is built from it with `parseSentMessage`, the same function `buildHistoryTurns` uses for stored messages. `findLiveTurnInHistory` compares `sentMatchKey` of both, which ignores what the gateway appends to the stored text: its picture lines, and the `--- Context Warnings ---` / `--- Attached Context ---` sections it writes after a message that holds a reference. Text that only resembles the format is left untouched.
- **Model and pictures:** while pictures are attached, the host is asked once per model whether it accepts them. `false` shows a note above the chips; Hermes then describes the pictures to the model in text. `null` (unknown, or no plugin) shows nothing.
- **When an upload starts:** an effect in `ChatWorkspace.svelte` starts the upload of every `ready` chip that `needsUpload` once the host's capabilities are known, so a file attached before they loaded or restored with a draft is uploaded too; a file the host can never receive (`uploadBlockReason`) is marked failed with the reason instead. Progress events are routed by chip id to the session the upload started in.
- **Chips without a staged file:** a project path and a web page are chips of kind `path` and `url` (`isReferenceChip`); nothing is staged, uploaded or discarded for them.
- **Persistence:** chips are saved with the draft of a pending session in `session-state.json`. At launch `attachments_lookup` says which staged files still exist; chips without one are dropped. Drafts of sessions that exist on the gateway are kept in memory, like their text. Recently attached files are a list of paths in the webview's local storage.

### Plugin routes (`plugins/iris-gateway-bridge/attachments.py`)

- `GET /api/iris/attachments/capabilities` → `{ bridge, uploads: { enabled, max_bytes }, files, vision, separator }`.
- `PUT /api/iris/attachments/uploads?name=<file name>` with the raw file as the body → `201 { path, name, size }`. The file is written to `<Hermes home>/attachments/iris_<12 hex>_<cleaned name>` through a temporary file, with a size limit enforced while reading; `DELETE ...?path=` removes a copy, and only a file of that form in that folder. Old uploads are cleared by the plugin.
- `GET /api/iris/fs/files?root=<absolute folder>&q=&limit=&hidden=` → `{ root, separator, entries: [{ path, name, kind, size }], truncated, scanned }`. Symbolic links to folders are listed but never entered.
- `GET /api/iris/models/vision?provider=&model=` → `{ supports_vision }` from Hermes's own capability lookup.
- All are registered through the gateway's route table (so they exist under `/p/<profile>`), run the gateway's bearer check first and answer 503 when that check is missing.

### Tests

- `src/lib/attachments.test.ts`: validation and its messages, chip state, the menu per host capability, `@` references, draft persistence, recent files, reading sent messages.
- `src/lib/components/attachmentSurfaces.svelte.test.ts` (jsdom): the menu and its keyboard operation, chips, both pickers, and the composer with Rust mocked, one test per menu action plus paste, drop, upload, failure, the vision note, sending, and a stored message rendered with its pictures and files.
- `src-tauri/src/attachments.rs`, `attachment_send.rs`, `attachment_host.rs`, `attachment_commands.rs`, `project_files.rs`: classification, staging and cleanup, message composition and picture fitting, the streamed upload against a scripted gateway, capability and vision answers, project search.
- `plugins/iris-gateway-bridge/tests/test_attachments.py`: every route, including limits, name cleaning, refused deletes and unauthenticated calls.

### Checking by hand

Start a test window as described in §9 and, for an agent on this computer and one on another computer, use each menu entry, send, and ask the agent to describe the picture or quote the file. Reload the session and compare the message with how it looked when sent.

---

## 8g. Floating Glass Surfaces (`src/theme/`, `src/lib/menuGlass.ts`)

**Rule: everything that floats above the app carries the class `iris-float`, and nothing else gives a floating surface a background, a blur or a shadow.** A new menu, popover or dialog gets the class and inherits the look, the fallbacks and the setting. The look is tuned in one place: the `--float-*` tokens in `src/theme/dusk.css`.

### Surfaces

| Surface | File | Kind |
|---|---|---|
| Model picker popover (composer, Settings) | `components/ModelPickerPopover.svelte` | popover |
| Agent and folder popovers beside the composer | `components/SetupPopover.svelte` | popover |
| Session actions menu (right-click, row actions button) | `components/SessionSidebar.svelte` | menu |
| Sidebar view menu (grouping, ordering, filters) | `components/SidebarViewMenu.svelte` | menu |
| Slash palette of the message box | `components/SlashPalette.svelte` | popover |
| Mention palette of the message box | `components/MentionPalette.svelte` | popover |
| Attach menu of the message box | `components/AttachMenu.svelte` | menu |
| Text size note | `components/TextZoomIndicator.svelte` | note |
| Confirmation dialog | `components/ConfirmDialogHost.svelte` | modal dialog |
| New project dialog | `components/AddProjectDialog.svelte` | modal dialog |
| Account switcher dialog | `components/AccountSwitcherPill.svelte` | modal dialog |
| Scheduled job dialog | `components/CronsWorkspace.svelte` | modal dialog |
| Attach from a web address dialog | `components/AttachUrlDialog.svelte` | modal dialog |
| Import sign-ins dialog (Settings → Browser) | `components/BrowserImportDialog.svelte` | modal dialog |
| Attachment preview dialog | `components/AttachmentPreviewDialog.svelte` | modal dialog |
| Project file picker | `components/ProjectFilePicker.svelte` | modal dialog |
| Screenshot picker | `components/ScreenshotPicker.svelte` | modal dialog |

Not floating surfaces: the Settings view (an opaque page over the workspace) and the drop-target overlays (`iris-drag-overlay`). Drawn by the webview or the system and therefore opaque by nature: the option lists of native `<select>` and `<datalist>` controls (filled with `--glass-option-bg`, the same colour as the surface) and `title` tooltips. Iris draws no tooltip of its own.

### The recipe (`.iris-float` in `glass.css`)

- **Fill:** `color-mix` of `--float-surface` at `--float-alpha` with transparent, under `--float-sheen` (a faint light gradient from the top edge).
- **Backdrop:** `--float-backdrop`, which is `blur() saturate() brightness()`. The blur turns text behind the surface into soft colour, the saturation keeps that colour alive, and the brightness below 1 darkens it so a white page behind the surface cannot wash out the text on it.
- **Edge and lift:** an inset 1px `--float-border`, an inset top `--float-highlight`, and the three outer shadows of `--float-shadow`.
- **Quiet text:** inside a surface `--text-dim` is redefined to `--float-text-dim`, and to `--text-muted` on hovered and selected rows, where the fill is lighter.

### Levels, system preferences and the fallback

The theme defines the levels (`--float-alpha-glass`, `--float-alpha-more-solid`, `--float-backdrop-glass`, `--float-scrim-blur`); `glass.css` picks the active one into `--float-alpha`, `--float-backdrop` and `--float-scrim-filter`:

| Condition | Surface |
|---|---|
| default, or `data-menu-glass="glass"` on the root element | glass level, blurred |
| `data-menu-glass="more-solid"` | more-solid level, blurred |
| `data-menu-glass="solid"` | opaque, no blur anywhere |
| `prefers-reduced-transparency: reduce`, `prefers-contrast: more` or `forced-colors: active` | opaque, no blur, whatever the setting (`prefers-contrast` also strengthens the border; forced colours draw the edge as an outline) |
| the webview has no `backdrop-filter` (`@supports not`) | opaque |

`src/lib/menuGlass.ts` names the levels of the **Menu transparency** setting (`ui.menuTransparency`) and `applyMenuTransparency` writes the attribute; an effect in `App.svelte` calls it whenever the value changes. Nothing else is done in script.

### Modal dialogs

A modal dialog is an `iris-float` panel inside an `iris-modal-backdrop`. The backdrop dims the app (`--float-scrim`) and blurs it lightly (`--float-scrim-filter`). The panel inside it has no backdrop filter of its own: the backdrop has already blurred the app, and a filter on a child of a filtered element only sees that element's own fill.

### Cost

- A backdrop filter exists only while its surface is in the DOM. Every surface above is rendered inside an `{#if}` and is removed when it closes; do not hide a floating surface with CSS.
- One blurred layer per surface: `glass.css` removes the backdrop filter of pills, controls, inputs and cards inside an `iris-float`, and of a dialog panel on its backdrop.
- A popover that must blur what is behind it cannot be a descendant of another element with a backdrop filter (the sidebar pane, the top bar, the composer, a modal backdrop), because it would then see only that element's fill. Render it under `<body>` with `portal`, or as a sibling of the filtered element.

### Readability contract

`src/theme/theme.test.ts` reads the tokens and computes the WCAG contrast of every text colour used on a surface against the lightest point of the surface (its top edge under the sheen) with a white page behind it: for a popup (white darkened by the backdrop brightness) and for a dialog (white under the modal backdrop), at both translucent levels, on plain, hovered and selected rows. Any ratio below 4.5 fails. The same file fails when the opaque fallbacks are removed, when a blur narrower than 20px is configured, and when a component reads a `--float-*` token directly instead of using the class.

### Dev check

`pnpm run dev`, then open `/dev-checks/glass-surfaces.html`. It mounts the real sidebar and chat workspace over an invented, text-heavy transcript, so the model picker, the slash palette (type `/`), the session actions menu and the view menu can be opened over a busy background, with buttons for the confirmation dialog and the text size note, the three levels, both densities, and **Bright backdrop**, which lays a white sheet with dark text under the popups. Emulate `prefers-reduced-transparency` or `prefers-contrast` in the browser's dev tools to see the opaque fallback. It is not part of the production build.

---

## 8h. Right Rail (`src/lib/rightRail.ts`, `rightRailTabs.ts`, `RightRailFrame.svelte`)

The right rail is a resizable pane on the right of the main pane with a tab strip on top: **Artifacts**, **Files**, **Terminal**, **Browser**, **Sandbox** and **Changes** (ids `artifacts`, `files`, `terminal`, `web`, `browser`, `changes`; the Sandbox tab came first and keeps the id `browser`, so the built-in browser is `web`). Every tab has a body: **Artifacts** (§8j), **Files** (§8l), **Terminal** (see **Terminal tab** below), **Browser** (§8m), **Sandbox** (§8i) and **Changes** (§8k). A tab id without a registered body shows an empty state.

**Rule: while the rail is closed it costs nothing.** `RightRailFrame` renders nothing and imports nothing while `open` is false, and a tab body is imported only the first time its tab is on screen. A tab body must not be imported statically from anywhere.

- **Placement:** `App.svelte` mounts `RightRailFrame` as a flex sibling of `<main>` inside the workspace row, above the status bar and inside the wrapper that goes inert while Settings is open. The frame is `shrink-0` with a pixel width; the main pane keeps `min-w-0 flex-1`, so the chat area re-measures its column from its own box (§8, chat width) with no chat code involved.
- **State:** `App.svelte` owns `rightRailOpen`, `rightRailWidth` and `rightRailTab`, writes them with the rest of `ui` (`currentUi()`), and changes them only through `setRightRailOpen(open, tab?)` and `handleRightRailWidthChange`. Code that needs a tab on screen (a link in the chat, a row of another tab) calls `setRightRailOpen(true, '<tab id>')`; for the Artifacts tab that call is made for you by `openInArtifacts` (§8j).
- **Logic (`rightRail.ts`, plain TypeScript, tests in `rightRail.test.ts`):** the tab list, the limits (default 420, 320–900), `clampRightRailWidth(width, viewportWidth, reservedWidth)`, the presets and the parsers of the saved values. The width shown is the saved width clamped to the window: the rail leaves the sidebar's width (`reservedWidth`) and `MAIN_PANE_MIN_WIDTH` free, never goes below its own minimum, and the saved value is not rewritten by a small window.
- **Frame (`RightRailFrame.svelte`, tests in `rightRailFrame.svelte.test.ts`):** the pane (`iris-right-rail`, the sidebar's material with the hairline on the left), a 7px handle on the left edge (`iris-resize-handle-left`: pointer capture, at most one width change per animation frame, one save on release, double-click and `Enter` reset, arrow keys, `Home`, `End`; `←` widens because the handle is on the left), the tab strip (`role="tablist"`, arrow keys, `Home`, `End`), the width preset button and the close button. Below `RIGHT_RAIL_LABELS_MIN_WIDTH` (496px: the six labels need 482px beside the rail's own buttons) the strip shows icons only, each with its name as tooltip and `aria-label`; that includes the default width. A tab never shrinks or truncates; the threshold is what keeps the labels inside the strip, so widen it if a label is added or renamed.
- **Width presets:** one button switches between **Normal** (the default width) and **Wide** (half the window, clamped like any other width). `nextRightRailPreset` offers Wide unless the rail is already as wide as Wide gets in this window. A preset is a width like any other and is saved as `rightRailWidth`.
- **Adding a tab body (`rightRailTabs.ts`):** add one entry to `RIGHT_RAIL_TAB_BODIES`, for example `files: () => import('./components/FileExplorerTab.svelte')`. The component receives `RightRailTabProps`: `active` (whether its tab is on screen), `context` (`RightRailContext`: the session open in the chat, whether its host is this computer, `project` (the id and name of the session's project, for what Iris keeps per project), `insertIntoComposer`, `projectRoot` and `attachToChat` (§8l), and `openSettings(sectionId)`, which opens the Settings view on a section; extend the interface and the `context` passed in `App.svelte` when a tab needs more) `rail` (`{ wide, toggleWide }`, the frame's own width preset for a tab that offers it beside its other controls; `null` while the rail covers the window) and `resizing` (true from the press on the resize handle until its release, for a body that shows something the interface cannot draw over, §8m). The frame's markup does not change.
- **Body lifecycle:** a body is mounted when its tab is first shown and stays mounted, hidden, while another tab is shown, so a terminal or a browser frame survives a tab switch; it should stop background work while `active` is false. Closing the rail unmounts every body, and reopening mounts only the tab on screen. A failed import shows **This tab could not be loaded** with **Try again**.
- **Shortcut:** `app.toggleRightRail`, `Ctrl+Shift+R`, always cancelled so the webview does not reload. `app.refresh` (`Ctrl+R`) requires Shift to be up, so one key press never does both.
- **Narrow windows:** below `RIGHT_RAIL_OVERLAY_BELOW` (768px, where the sidebar becomes a drawer) the rail does not dock: it covers the workspace row (`iris-float absolute inset-0`, under the Settings view), has no handle and no preset button, and its labels follow the window width. The saved width is untouched and applies again when the window grows.
- **Known limit:** the sidebar's own width limit does not know about the rail. With both panes open in a window narrower than their minimum widths plus 360 pixels, the main pane gets less than 360 pixels.

### Terminal tab (`src-tauri/src/terminal.rs`, `src/lib/terminal.ts`, `terminalIpc.ts`, `TerminalTab.svelte`)

The Terminal tab runs interactive shells on the computer Iris runs on, one per sub-tab, each in its own pseudo-terminal from the `portable-pty` crate (ConPTY on Windows, a POSIX PTY on macOS and Linux). The terminal on screen is `@xterm/xterm` with `@xterm/addon-fit`.

**Rule: a shell lives exactly as long as its sub-tab.** No shell starts while the rail is closed, closing a sub-tab ends its shell at once, closing the rail ends all of them, and none outlives Iris.

- **Commands (desktop app only):**

  | Command | Arguments | Answer |
  |---|---|---|
  | `terminal_spawn` | `cwd` (folder, or `null` for the home folder), `cols`, `rows`, `shell` (optional program) | `{ id, cwd, shell, conpty }` |
  | `terminal_write` | `id`, `data` (typed or pasted text) | nothing |
  | `terminal_resize` | `id`, `cols`, `rows` | nothing |
  | `terminal_kill` | `id` | nothing; ending a shell that has gone is not an error |

- **Events:** output arrives as `iris://terminal-data` `{ id, data }` and the end of a shell as one `iris://terminal-exit` `{ id, exitCode }` (`exitCode` is `null` when the system reports none). Output is text: `Utf8Chunker` keeps a character that is split across two reads until its rest arrives.
- **Not in `iris-web`.** The module is compiled with the `desktop` feature only, the commands are not in the web server's command table, and the events are emitted straight to the webview (`AppHandle::emit`), not through `EventEmitter`, so terminal output never reaches the event stream served to browser clients. A browser client could otherwise open a shell on the server's computer. In the browser the tab says it is part of the desktop app (`terminalAvailable()`).
- **`TerminalManager`:** a map of id to session (the pseudo-terminal's controlling end, its writer and a handle that ends the process), kept as Tauri managed state. Removing a session from the map is what ends it: `Session::drop` ends the process unless it is already known to have exited, and dropping the controlling end closes the pseudo-terminal, which also ends whatever the shell had started. `kill`, `kill_all` and dropping the manager all go through that. Each shell has two threads: one reads output until the pseudo-terminal closes; one waits for the process, removes the session, waits up to 750 ms for the last output, and then reports the exit, so the exit notice comes after the output. The sink is passed to `spawn`, which is how the tests run the manager without Tauri.
- **Exit of Iris:** `run()` builds the app and handles `RunEvent::Exit` by calling `kill_all`. If Iris is ended without that event (a crash, a forced kill), the operating system closes the pseudo-terminals with the process, which ends the shells as well.
- **Folder and shell:** a folder that is asked for has to exist on this computer, otherwise `terminal_spawn` is rejected with a message the tab shows. With no `shell`, Windows runs PowerShell 7 (`pwsh.exe`) when it is on `PATH` and Windows PowerShell otherwise; other systems run `$SHELL`, else `/bin/sh`. The shell inherits Iris's environment, plus `COLORTERM=truecolor` and, outside Windows, `TERM=xterm-256color`. At most `MAX_TERMINALS` (16) shells run at once; sizes are clamped to 2–1000 cells.
- **Where a shell starts (`terminalStartFolder`):** the working folder of the session open in the chat, else its repository root, when the session's host is this computer (`isLocalBaseUrl`, the same loopback rule as `deploy::is_local_base_url`). Without a session, or for a session on another computer, it is the home folder, and the tab says so for the remote case. `RightRailContext` carries `sessionIsLocal` for this.
- **Remote shells:** Iris has no SSH target setting for a host, so the tab offers no SSH shell. Adding one needs that setting first (a host field and its Settings form); `terminal_spawn` already accepts the program to run.
- **Loading:** `rightRailTabs.ts` imports `TerminalTab.svelte` on first show, and the component imports `@xterm/xterm`, `@xterm/addon-fit` and the library's stylesheet on mount, so none of it is in the start-up bundle. The two event listeners are registered before the first shell starts.
- **Sub-tabs (`TerminalTab.svelte`, tests in `terminalTab.svelte.test.ts`):** the first show opens one shell; **+** opens another in the folder of the session open at that moment. Each sub-tab owns one terminal, created by the `terminalView` action on its element and disposed with it; a hidden sub-tab keeps its terminal and its shell. Output that arrives before `terminal_spawn` has answered with the shell's id is kept and written once the id is known. A shell that ends on its own leaves its sub-tab open, marked **(ended)**, with the exit code on the last line.
- **Theme (`terminalThemeFrom`, `TERMINAL_THEME_TOKENS`):** every terminal color is a theme token (`--text`, `--err`, `--ok`, …; the map is the one place to change). The component resolves each token through `getComputedStyle` on a probe element, which yields a color string the terminal library can parse, and applies the result again when the root element's `data-theme`, `class` or `style` changes or the system's color scheme or contrast preference does. The font is `--font-mono`. A theme must define the tokens in the map (`terminal.test.ts` checks `dusk.css`). The surface behind the terminal is `--glass-code-bg`, painted once by the component; the library's own background layers are made transparent in the component's style so the margin and the text area match.
- **Keys:** key presses inside a terminal do not reach the app's shortcuts (the panel stops them), except `Ctrl+Shift+R`, which still closes the rail. `Ctrl+C` copies when text is selected and interrupts otherwise; `Ctrl+Shift+C` always copies; `Ctrl+V` pastes through the webview's paste event.
- **Send selection to chat:** `fencedCodeBlock` trims the padding a terminal adds to selected lines and picks a fence longer than any run of backticks in the text; `RightRailContext.insertIntoComposer` (set by `App.svelte` while a session is on screen) appends it to that session's draft with `appendBlockToDraft` and moves the cursor to the composer. Nothing is sent.
- **Tests:** `cargo test terminal::` starts real shells (`cmd.exe` on Windows, `/bin/sh` elsewhere) and covers spawn in a folder, write, resize, kill, exit code, `kill_all`, dropping the manager, the limit and the text chunker. `terminal.test.ts` covers the plain logic; `terminalTab.svelte.test.ts` mounts the tab over stand-ins for the terminal library and the backend.

## 8i. Browser Sandboxes (`sandboxes.rs`, `src/lib/sandboxes.ts`, `SandboxBrowserTab.svelte`)

The Sandbox tab of the right rail shows a remote browser the user runs themselves (noVNC, Kasm, a browser in Docker, any self-hosted remote browser) in a frame, so logins and cookies stay in the user's own environment. Iris stores a name and an address per sandbox (`config.sandboxes`, §4) and no credentials.

**Rules a change must keep:**

- **No address is built into Iris.** Every address comes from `config.sandboxes`. The starter cards fill in `example.com` patterns and `http://localhost:6901`; tests and docs use the same invented values.
- **Only `http://` and `https://`.** `sandboxes::validate_sandbox_url` is the one gate: every create and update, the connection test, a sandbox window and the system browser all go through it. It also refuses user names and passwords in the address and a `password` query parameter, which would be a credential in the config file. `sandboxUrlError` in `src/lib/sandboxes.ts` repeats the rules for the form, and `safeSandboxUrl` is applied once more right before an address is given to the frame, whatever the saved value is.
- **Never a blank frame.** The frame is mounted only after a connection test of the address has passed (`sandboxView`). A sandbox that is down, refuses to be framed, or has no usable address gets a sentence and a button.
- **Closed rail, nothing loaded.** The tab is a rail body (§8h): it is imported on first use and unmounted when the rail closes, which removes the frame. It must stay out of every static import.

### Rust (`src-tauri/src/sandboxes.rs`)

Plain functions over `IrisConfig`, unit-tested without a running app, with thin commands below them.

- **List edits:** `create_sandbox`, `update_sandbox`, `rename_sandbox`, `remove_sandbox`. Names are unique (case-insensitive), at most 60 characters; descriptions at most 200; at most 24 sandboxes. Errors are `SettingsError` with a message per field (`name`, `url`, `description`), as for hosts and agents (§4). An update without `displayMode` keeps the saved mode, and one without `agentTools` keeps the saved list. `agentTools` is stored trimmed, without blanks or repeats: at most 20 entries of at most 100 characters (field `agentTools`).
- **Commands:** `sandboxes_list`, `sandboxes_create`, `sandboxes_update`, `sandboxes_rename`, `sandboxes_remove`. Each change goes through `workspace_settings::apply_and_save` and answers with the new list. Rust then emits `iris://sandboxes-changed` with the list, which the Sandbox tab and the Settings section both listen to. It is a separate event from `iris://config-changed` on purpose: that one makes `App.svelte` reload sessions and host health, which a sandbox change does not need.
- **Connection test (`probe_sandbox`, command `sandboxes_test_connection { url, embedderOrigin }`):** one `GET` with 4 s connect and 8 s total timeouts, redirects followed, body not read. The outcome is `reachable`, `server_error` (HTTP 5xx: something answered, the sandbox behind it probably did not), `unreachable` or `invalid_url`. A 401 or 403 counts as reachable (a protected sandbox) and a 404 as reachable with a note. The result carries `displayMode`, a `reason` code and `message`, the sentence shown to the user (`frame_reason_text`).
- **Untrusted certificates:** when an `https://` request fails for a reason other than a timeout, it is repeated once with certificate checks off. If that answers, the certificate is the problem: the result is `reachable`, `window`, reason `untrusted_certificate`, because a frame with a certificate error stays blank while a window shows the webview's own warning page. Nothing but the request line is sent on that second request.
- **Framing verdict (`frame_verdict`, a pure function):** decides from the headers of the final response whether the page may be framed by `embedderOrigin`, the origin the Iris interface is loaded from (the webview sends `window.location.origin`; it is only compared, never fetched).
  1. Iris served over `https://` and a plain `http://` sandbox that is not a loopback host: `window` (`mixed_content`).
  2. Any `Content-Security-Policy` with a `frame-ancestors` directive decides alone, and `X-Frame-Options` is then ignored, as browsers do. A header value may hold several comma-separated policies and every policy must allow the embedder; only the first `frame-ancestors` of a policy counts. A source matches when it is `*`, a scheme (`http:` also covers `https:`), `'self'` with the same origin, or a host source whose scheme, host (`*.` wildcard) and port (`*`, a number, or the scheme's default when absent) match. No match: `window`, with reason `frame_ancestors_none`, `frame_ancestors_self` or `frame_ancestors_other`.
  3. Otherwise `X-Frame-Options`: `DENY` anywhere gives `window`; `SAMEORIGIN` gives `window` unless the origins are equal. `ALLOW-FROM` and unknown values are ignored, as current browsers ignore them.
  4. Otherwise `embedded`.
  `Content-Security-Policy-Report-Only` restricts nothing and is not read.
- **Sandbox window (`sandboxes_open_window { sandboxId }`, desktop only):** an `async` command (creating a window from a synchronous command deadlocks on Windows) that reads the address from the config, never from the webview, and opens a `WebviewWindow` with the label `sandbox-<id>`, or focuses the one that is open. The window gets no access to Iris commands: `capabilities/default.json` grants the app's permissions to the `main` webview only, remote pages are not listed in any capability, and the command handler refuses every webview but `main` (`main_webview_only`, §8m). Keep it that way.
- **System browser (`sandboxes_open_external { sandboxId }`):** also reads the address from the config and hands it to the system URL handler as a single argument. It exists because `open_external_url` accepts `https://` only, and a local sandbox is usually `http://localhost`.
- **Web server:** `web_server.rs` dispatches the list, edit and test commands. The two open commands are desktop only; in a browser the frontend opens a browser window instead (`sandboxesIpc.ts`).

### Frontend

- **`src/lib/sandboxes.ts`** (plain TypeScript, tests in `sandboxes.test.ts`): the address and form rules, the starter cards (`SANDBOX_TEMPLATES`), the Docker example (`DOCKER_EXAMPLE_COMMAND`), the wording of a test result (`describeProbe`), and `sandboxView(sandbox, connected, probe)`, which names what the tab shows: `frame`, `window`, `blocked`, `unreachable`, `checking`, `disconnected` or `invalid`.
- **`src/lib/sandboxesIpc.ts`:** command wrappers. The web transport delivers a command error as JSON text; `readCommandError` turns it back into the `{ message, fields }` object the desktop app delivers.
- **`SandboxForm.svelte`:** name, address, description, **Open when an agent uses these tools**, **Test connection** and **Where it is shown**. Saving always follows a test of the address in the form: a click on the save button runs the test first when there is none for that address. A reachable sandbox is saved with the mode the test found, unless the user picked the other one afterwards. One that does not answer is not saved until the button, now **Save anyway**, is clicked again.
- **`SandboxSetupGuide.svelte`:** the three steps (why, starter cards with the collapsible Docker example, the form). The Sandbox tab shows it while the list is empty; Settings → Sandboxes shows it while the list is empty and for **Add sandbox**.
- **`SandboxBrowserTab.svelte`** (the rail body, registered in `rightRailTabs.ts`):
  - *Two tests, two jobs.* `gate` is the test a frame waits for, taken when the tab connects, the sandbox is switched or edited, or **Try again** is clicked. `live` is the most recent test and only feeds the reachability indicator. A later failed check therefore never takes a working frame away.
  - *Indicator.* Refreshed every `REACHABILITY_POLL_MS` (30 s) while the tab is `active` and the document is visible, and not otherwise.
  - *Lifecycle.* Closing the rail unmounts the component and with it the frame. While the rail is open and another tab is shown the frame stays (the body is hidden, not unmounted). **Disconnect** removes the frame until **Connect**. With **Keep connected when I switch tabs** off, leaving the tab disconnects and returning reconnects. That switch and the selected sandbox are module state of the component: they last while the app runs and are not saved.
  - *Frame attributes.* `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock"` leaves out `allow-top-navigation`, so the framed page cannot navigate the Iris window; `allow` grants clipboard, fullscreen and autoplay; `referrerpolicy="no-referrer"`. The frame is recreated (`{#key}`) by **Reload** and when the sandbox or its address changes.
  - *Toolbar.* Selector (more than one sandbox), reachability, Reload, Wide (the `rail` prop of §8h), Open in dedicated window, Open in external browser, Disconnect or Connect, and a link to Settings (`context.openSettings('sandboxes')`).
- **Opening for an agent.** A sandbox lists in `agentTools` the tools that work in it. `App.svelte` keeps the sandbox list (`listSandboxes` plus `iris://sandboxes-changed`), and in `handleRunStreamEvent`, when a run gains a tool call, asks `sandboxForTool(sandboxes, tool, preview)` (`sandboxes.ts`) which sandbox it belongs to. On a match it calls `showSandbox(id)` (`sandboxes.ts`; the tab subscribes with `onShowSandbox` while mounted and selects and connects that sandbox, and a request made while the rail is closed waits for the tab's next mount. It lives outside the component so `App.svelte` does not import the tab, which stays a lazily loaded chunk) and `setRightRailOpen(true, 'browser')`.
  - *Matching.* Tool name and entry are compared as lower-case words (every run of other characters becomes one space), and the entry has to occur in the tool name, so `remote_browser` matches `mcp__farm__remote_browser_click`. A gateway that runs on-demand tools through its `tool_call` wrapper reports the wrapper as the tool and names the real tool in the preview, so the preview is matched for that wrapper only. The preview of any other tool is free text (a shell command) and is never matched.
  - *Only the chat on screen, once per reply.* Runs of sessions that are not selected are ignored. `sandboxShownForRun` holds the id of the run the rail was last opened for, so closing the rail during a reply is not undone by the agent's next tool call. The next reply opens it again.
  - *Another surface an agent can drive* (an in-app browser, for example) gets the same two calls at the same place: a function that names the surface for a tool call, and `setRightRailOpen(true, <tab>)`.
- **`src/lib/settings/SandboxesSection.svelte`** (registry id `sandboxes`): the list with **Test connection**, **Rename**, **Edit** and **Remove** (through `confirmDialog`, §7a). A row's test saves the mode it finds when that differs from the saved one, and says so. Like the hosts section it reads and writes through its own commands instead of the shared section props.

### The Docker example

The command shown in the setup and in `USER-GUIDE.md` uses the documented options of the LinuxServer.io Chromium image: `/config` as the persistent volume, `--shm-size`, container port 3000 for HTTP and 3001 for HTTPS with a self-signed certificate. It publishes both on `127.0.0.1` only, because the image has no sign-in by default. Its documentation says HTTPS is required for the web interface; the HTTP address is offered because browsers treat `http://localhost` as a secure context, and the HTTPS address is given as the fallback. Re-check the image's documentation when changing the command; `sandboxes.test.ts` holds the command and the Local Docker Browser card to the same port.

### Tests

`cargo test` (`sandboxes::tests`, `config::tests`): config round trip and files without the list, the address rules, list edits and their field errors, every branch of `frame_verdict`, and `probe_sandbox` against local test servers (headers, sign-in, 5xx, nothing listening, invalid address). `sandboxes.test.ts`: the same address rules in TypeScript, the form, the cards, the Docker command and `sandboxView`. `sandboxSurfaces.svelte.test.ts` mounts the tab and the Settings section over a mocked `sandboxesIpc`: the guided setup from empty to a saved sandbox, the frame appearing only after a passed test, the unreachable, blocked and invalid screens, Disconnect, leaving the tab with and without keep-alive, the selector, and add, edit, rename, remove and test in Settings.

### Known limits

- The verdict models `frame-ancestors` and `X-Frame-Options` as current browsers apply them, but a server can answer a frame differently from a plain request (by `Sec-Fetch-Dest`, cookies or user agent). When a frame turns out blank although the test passed, the user switches the sandbox to its own window under **Where it is shown**.
- Whether a sign-in prompt of HTTP basic authentication appears inside a frame depends on the webview. A sandbox protected that way may need its own window.
- A sandbox window stays open when its sandbox is removed or the rail is closed, until the user closes it or quits Iris.

---

## 8j. Artifacts Tab (`src/lib/artifacts.ts`, `ArtifactViewerTab.svelte`, `workspace_files.rs`)

The Artifacts tab of the right rail is a read-only reader for files on an agent's host: Markdown, web pages, images, PDF files, code and diffs.

**Rule: any code that wants a file on screen calls `openInArtifacts`.** It is the one way in, for the chat today and for the other rail tabs. Do not mount the viewer or switch the rail's tab yourself.

```ts
import { openInArtifacts } from './artifacts';

// A file on an agent's host. `agentId`, `base` and `sessionKey` default to the session on screen.
openInArtifacts({ path: 'docs/guide.md' });
openInArtifacts({ path: '/workspace/demo-app/report.pdf', agentId: 'agent-alpha' });
// Text the caller already has (a diff): nothing is read from disk. Opening the same `id`
// (default: the title) again replaces the text.
openInArtifacts({ title: 'src/app.ts', text: unifiedDiff, formatHint: 'diff' });
```

It returns `false` when there is nothing to show (an empty path, a web address, or a file with no agent to read it through). Otherwise it puts the item on the session's shelf and opens the rail on the Artifacts tab.

### State (`artifacts.ts`, plain TypeScript, tests in `artifacts.test.ts`)

- **Small and always loaded.** `App.svelte` and `markdown.ts` import it, so it holds no viewer code: the format table, path helpers, the shelf functions and a store. The viewer is imported on demand (below).
- **Format (`detectArtifactFormat`)** is decided from the file name: `kind` (`markdown`, `html`, `image`, `pdf`, `code`, `unsupported`), the highlight.js `language` and a `label`. An extension Iris does not know is tried as plain text (`known: false`); a known binary format (archives, programs, office documents, audio, video, fonts) is `unsupported` and is never asked of the backend.
- **Shelf.** `shelfOpen`, `shelfSelect` and `shelfClose` are pure functions over `{ items, activeId }`. Opening an item that is already on the shelf shows it in place; past `ARTIFACT_SHELF_LIMIT` (12) the oldest item is dropped; closing the shown item shows the one after it, else the one before. An item is identified by agent and path, so the same path on two hosts is two items. The identity (`artifactIdentityPath`) is the path joined to its base folder with `.` and `..` resolved and one kind of separator, so a relative link, an absolute path and a `../` path to the same file share one pill.
- **One shelf per session,** keyed by `artifactSessionKey(session)` (`<agentId>:<sessionId>`), in memory only, for at most `ARTIFACT_SESSION_LIMIT` (24) sessions. The shelf holds names and paths, never content.
- **Store.** `artifacts` follows the Svelte store contract (`subscribe`), so a component reads `$artifacts` and plain code can subscribe. `App.svelte` calls `registerArtifactRail` once (how the rail is opened) and `setArtifactSession` whenever the session on screen changes (the defaults for agent, base folder and shelf).
- **Error wording (`describePreviewProblem`)** turns a backend status into a title, a detail line and whether **Try again** is offered.

### Links in the chat (`markdown.ts`, `ReplyMarkdown.svelte`)

- The Markdown renderer emits `<button class="iris-artifact-link" data-artifact-path="…">` in place of a link or an inline code span that names a file. A button, because there is no address to navigate to, and because the sanitizer removes `href` values that are not `http`, `https`, `mailto` or `file`.
- **A link** (`artifactLinkTarget`) qualifies when its target is a path, absolute or relative, in a format the tab is known to show. **Inline code** (`artifactPathFromCode`) must also contain no spaces and be absolute or have a folder in front, so `config.json` in a sentence stays text. A trailing line reference (`:12`, `:12:3`, `#L10`) is dropped. Text inside fenced code blocks is never linked. Inline code inside a link is never linked either (`linkDepth` in `markdown.ts`): the link around it decides what a click opens, and a button inside a link or another button is invalid HTML.
- `ReplyMarkdown.svelte` handles the click with `openInArtifacts({ agentId, path })`; a relative path is resolved against the session's `cwd`. A `MEDIA:` file chip opens in Artifacts when its format is previewable (on any host) and falls back to the operating system's app otherwise.
- Inside a Markdown artifact the same buttons work, with the document's own folder as the base, so a document's relative links open as further artifacts.

### Viewer (`ArtifactViewerTab.svelte`, `artifactRender.ts`, tests in `artifactViewerTab.svelte.test.ts`, `artifactRender.test.ts`)

- **Loading order.** The tab body is registered in `rightRailTabs.ts` and imported the first time the Artifacts tab is on screen. `artifactRender.ts` (the extra highlight.js languages, object URLs, Mermaid glue) is imported only by the viewer. Mermaid itself is a further dynamic import, made the first time a Markdown document that contains a `mermaid` code block is shown. With the rail closed none of this is loaded.
- **Only the shown file's content is held.** It is read when its pill is shown (and the tab is `active`) and dropped, with its object URL, when another pill is shown or the rail closes. Switching tabs does not read the file again; **Reload**, or opening the same file again from the chat, does.
- **Markdown** goes through `renderMarkdown` (GFM, highlight.js, DOMPurify). After it is in the page, `renderMermaidBlocks` replaces each `mermaid` block with its drawing (Mermaid's `strict` security level; a block that cannot be drawn keeps its source and gets a note), and up to 24 pictures referenced by a local path are read through the preview command. Mermaid needs literal colours, so `mermaidThemeVariables` reads them from the theme tokens of the running app.
- **HTML** is shown in `<iframe sandbox="allow-scripts" srcdoc>`. Without `allow-same-origin` the page has an origin of its own: it cannot reach the app's DOM, storage or IPC, and cannot open windows or navigate the top window. Never add `allow-same-origin`, `allow-top-navigation` or `allow-popups` to this frame: any one of them gives an agent-written page a way out. To recheck after a WebView or Tauri upgrade, open a page whose script calls `window.parent.__TAURI_INTERNALS__`, `fetch('ipc://localhost/…')`, `window.top.location = …`, `window.open(…)` and `localStorage`, and confirm each one fails and no command runs. Because the page is passed as `srcdoc`, addresses relative to the file do not resolve. **Source** shows the same text in the code view.
- **Images and PDF files** arrive as base64, become a `Blob` and are shown through an object URL: an `<img>` (so an SVG's scripts never run) with **Fit** / **100%**, and an `<iframe>` that the WebView's own PDF viewer takes over.
- **Code** is highlighted as one block, with the line numbers in a separate sticky column, so long lines scroll sideways under fixed numbers. Above `MAX_HIGHLIGHT_CHARS` (400 000 characters) the file is shown without colours.
- **Styling** is in `glass.css` (`iris-artifact-*`) and uses tokens only. The checkered image backdrop is two gradients of `--glass-wash`; the page frame uses the system colour `Canvas` under `color-scheme: light`, so a page without a background of its own is not drawn on the dark pane.

### Reading a file (`workspace_files.rs`, `preview_workspace_file`)

`preview_workspace_file(agentId, path, base?)` returns a `FilePreview`: `status`, `name`, `path`, `size`, `limit`, `encoding` (`text` or `base64`), `content`, `mime`, `local`, `reason`. A refused or failed read is an answer with a status (`missing`, `too_large`, `unsupported`, `denied`, `invalid`, `no_bridge`, `unreachable`, `error`), not an `Err`, so the viewer can show the matching state. The command is also served by the web server (`web_server.rs`).

- **Local host** (loopback gateway address): `read_local_preview`.
  1. `file://` is stripped; the path must be non-empty, at most 4096 characters and free of NUL. Network (UNC) paths are refused, so a link in a reply cannot make the computer authenticate to a file server.
  2. A relative path is joined to `base`, which must be absolute; without a base it is refused. `~` is the home folder.
  3. The path is canonicalized, and **every later check uses the canonical path**, so neither `..` nor a link can lead to a refused file.
  4. Refused: anything inside `.ssh`, `.aws`, `.gnupg`, `.kube` or `.docker`, `.env` and `.env.*` (`is_denied_path`, shared with inline media), saved sign-in files (`.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`) and private key and key store files (`id_rsa`…, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.kdbx`, `*.keystore`, `*.jks`).
  5. The class comes from the canonical extension (`classify_preview`): images and PDF are bytes, known binary formats are refused, everything else is tried as text.
  6. The file is opened once; the size is checked on that handle and the read is capped at the limit plus one byte, so a file that grows cannot pass it. Limits: `MAX_TEXT_PREVIEW_BYTES` (2 MB) and `MAX_BINARY_PREVIEW_BYTES` (25 MB).
  7. Text must be UTF-8 with no NUL in its first 8 KB, otherwise it is `unsupported`. A byte order mark is removed.
- **There is no containment to the project folder.** The reader opens any file the user's account can read, apart from the refusals above, because agents work outside the project folder too and the content is only ever shown to the user. Do not reuse this command for anything that sends content elsewhere.
- **Remote host:** `GET /api/iris/fs/read` on the agent's base URL (so under `/p/<profile>` too) with the host's bearer token attached in Rust. The plugin (`plugins/iris-gateway-bridge/file_preview.py`) applies the same rules on that computer and answers with the raw bytes; Rust caps the download at the class limit and applies the same text checks. A 404, 405 or 501 without the plugin's error marker (`error.type == "iris_bridge_error"`) is `no_bridge`; with the marker a 404 is `missing`.
- **Tests:** `workspace_files.rs` (classification, relative paths, network and malformed paths, refused files reached directly, by `..` and by a link, missing files and folders, both limits, binary content, remote answer classification) and `plugins/iris-gateway-bridge/tests/test_file_preview.py` (the route, including limits, refusals and unauthenticated calls).

### Checking by hand

Start a test window as described in §9 against a gateway whose session replies contain file links and paths, and open one file of each format, a missing file, a file over the limit, an archive and a `.env` file, for an agent on this computer and for one on another computer with and without the plugin.

---

## 8k. Changes Tab (`src/lib/changes.ts`, `changesIpc.ts`, `ChangesTab.svelte`, `workspace_files.rs`)

The Changes tab has two parts: the files that differ from the last commit in the git repository the session works in, and a Markdown note kept per project (the scratchpad).

**Rule: the tab only reads the repository.** It runs `git rev-parse`, `symbolic-ref`, `hash-object`, `status` and `diff`, and nothing that stages, commits, checks out or writes. Do not add a write action to these commands; a tab that changes the repository needs its own design.

**Rule: no timer.** The list is read when the tab is first shown, when **Refresh** is pressed, and when a turn of the session finishes. A read that falls due while another tab is on screen is remembered and done when the tab is shown again.

### Changed files

- **Commands:** `get_session_changes(agentId, cwd?)` returns `SessionChanges` (`status`, `root`, `branch`, `files`, `truncated`, `local`, `reason`); `get_session_change_diff(agentId, root, path, oldPath?, untracked?)` returns `ChangeDiff` (`status`, `path`, `diff`, `reason`). As with file previews, every outcome is an answer with a status, never an `Err`: `ok`, `no_folder`, `not_repo`, `no_git`, `no_bridge`, `unreachable`, `error` for the list, and additionally `empty`, `too_large`, `denied`, `invalid`, `missing` for a diff. Both are also served by the web server.
- **Which folder:** `changesFolder(session)`: the repository root the gateway recorded for the session (`gitRepoRoot`), else its folder (`cwd`). git finds the repository root from there, so a session in a sub-folder lists the whole repository. Paths in the answer are relative to the root, with forward slashes.
- **What is run** (`collect_local_changes`), in order: `rev-parse --show-toplevel` (failure is `not_repo`; a program that cannot be started is `no_git`), `symbolic-ref --short --quiet HEAD` (the branch; none for a detached head), `status --porcelain=v1 -z --untracked-files=all`, and `diff --numstat -z <base>` for the line counts. `<base>` is `HEAD`, or the id of the empty tree in a repository without a commit, so a new repository works too. The counts are staged and unstaged changes together, against the last commit.
- **Why `--numstat` and not `--stat`:** `--stat` prints a bar scaled to the terminal width and shortens long paths; `--numstat` is the same statistic as exact numbers with full paths.
- **Parsing** (`parse_porcelain`, `parse_numstat`, `build_changed_files`; pure functions with tests): the `-z` forms are used so that a path with spaces, quotes or non-ASCII characters needs no unquoting. A renamed entry carries its old path. `change_kind` reduces the two status letters to one of `modified`, `added`, `deleted`, `renamed`, `copied`, `untracked`, `conflicted`. An untracked file is not in the diff stat; its lines are counted from the file itself (text files up to 1 MB, the first 300 untracked files) and all count as added. A binary file has no counts.
- **Limits:** 4 MB of status output and of diff stat, 2000 listed files (`truncated` is set beyond either), 2 MB per diff (`too_large`). A command's output is read through a cap and the process is ended when it passes it.
- **How git is run** (`git_command`): no console window, no prompts (`GIT_TERMINAL_PROMPT=0`), no refreshed index written back (`GIT_OPTIONAL_LOCKS=0`), paths taken literally (`GIT_LITERAL_PATHSPECS=1`), and none of the programs a repository's own configuration can name: `core.fsmonitor=false`, `--no-ext-diff`, `--no-textconv`. Error output is discarded for the long commands, because a pipe nobody reads would block git once it fills (one line-ending warning per file is enough to do that).
- **A diff** (`read_local_diff`): `path` and `oldPath` must be relative paths below the root with no `..`, drive or root part (`is_safe_repo_path`). A tracked file is `git diff <base> -- [oldPath] path`; an untracked one is `git diff --no-index -- /dev/null path`, which ends with 1 when the files differ. A file the Artifacts tab refuses to open (`.env`, key files, anything in `.ssh` and similar, judged by its name and by where a link leads) is listed by name but its diff is `denied`, so its content never reaches the webview.
- **Showing a diff:** the tab calls `openInArtifacts({ title, text, formatHint: 'diff', id })` (§8j). The id is the repository root and the path, so opening the same file again replaces its pill with the current diff.
- **Remote host:** `GET /api/iris/git/changes` and `GET /api/iris/git/diff` on the agent's base URL, with the host's bearer token attached in Rust. The plugin (`plugins/iris-gateway-bridge/git_changes.py`) runs the same commands with the same settings on that computer and returns git's raw output (`porcelain`, `numstat`) plus the untracked line counts; `changes_from_remote` feeds them to the same parser, so there is one implementation of the format. A 404, 405 or 501 without the plugin's error marker is `no_bridge`.
- **States** (`describeChanges`): no session open, no project folder, not a git repository, git not installed (saying on which computer), a remote host without the plugin, host not reachable, any other failure (with git's reason when there is one, for example a repository owned by another user), and **No changes** with the branch name.

### Scratchpad

- **Storage:** one file per project, `notes/<project id>.md` beside `config.json` (so it follows `IRIS_CONFIG_PATH`), on the computer Iris runs on, also for a session on a remote host. It is never written into the project folder and never sent to a gateway. `get_project_note(projectId)` returns the text (empty for a note that was never written); `save_project_note(projectId, text)` writes through a temp file and a rename, removes the file when the text is empty, and refuses more than 1 MB.
- **Project id and path safety:** `scratchpadProject(session, projects)` picks the configured project the session is listed under (matched by name, as the sidebar does), else the project named after the session's folder; a session with no project has no scratchpad. `noteProjectId` turns that into a file-name-safe id: lower-case letters, digits, `-`, `_` and `.`. A configured id normally passes unchanged; anything that had to be cleaned gets a short hash of the original, so two names cannot share a note. Rust does not trust this: `is_safe_project_id` accepts only that alphabet, at most 80 characters, no leading or trailing dot, no `..`, and none of the names Windows reserves (`con`, `nul`, `com1`…), and `project_note_path` refuses everything else. The webview never sends a path.
- **Saving** (`ChangesTab.svelte`): `NOTE_SAVE_DELAY_MS` (700 ms) after the last keystroke, and at once when the box loses focus, when the project changes, when the rail closes (the tab is unmounted) and on `pagehide`. Saves run one after another, so an older text cannot land after a newer one. A failed save keeps the text in the box with **Try again**. A note that cannot be read locks the box, so that typing cannot replace it with an empty one.

### Tests and checking by hand

- `workspace_files.rs`: status and diff-stat parsing, the joined list, path safety of repository paths and of project ids, note storage, the remote answer, and one test that builds a real repository in a temp folder and lists and diffs it (skipped when git is not installed).
- `plugins/iris-gateway-bridge/tests/test_git_changes.py`: both routes, refusals, limits and unauthenticated calls.
- `changes.test.ts` and `changesTab.svelte.test.ts`: the words of every state, when the list is read, opening a diff, and every way the scratchpad saves.
- By hand: start a test window as described in §9 and open sessions whose folder is a repository with changes, a clean repository, a folder outside any repository, and a session on a remote host with and without the plugin. Type in the scratchpad, close the rail or the window, and reopen.

---

## 8l. Files Tab (`src/lib/fileExplorer.ts`, `FileExplorerTab.svelte`, `workspace_files.rs`)

The Files tab of the right rail is the file tree of the folder the session on screen works in.

**Rule: a folder's children are asked for when the folder is expanded, never ahead of time.** Opening the tab reads one folder. Nothing is read while another tab is shown, and nothing is polled: the tree is read again on **Refresh** and when the tab comes back on screen.

### Root and re-rooting

- **Root (`explorerRootFor`):** the session's `cwd`, else `RightRailContext.projectRoot` (the `path` of the configured project whose name is the session's `projectName`, set by `App.svelte`). With neither, the tab says that the session has no project folder and reads nothing.
- **Scope:** the tree belongs to `<agentId>` plus the root. When that changes (another session with another folder or agent) the tree is dropped and read again: nodes, expanded folders, git status, selection, filter and the folder being browsed. Another session in the same folder on the same agent keeps the tree. A `generation` counter drops answers that arrive for a tree that is gone.
- **Browsing:** a crumb of the path bar, or **Show only this folder** on a folder row, roots the tree at another folder (`browseRoot`) until the home button or a session change returns it to the session's own. Choosing the session's own folder is the same as going back.
- **`active`:** the first read waits until the tab is on screen. Coming back on screen reads the root, every expanded folder and the git status again, because an agent may have changed files meanwhile.

### Logic module (`fileExplorer.ts`, plain TypeScript, tests in `fileExplorer.test.ts`)

- **Nodes:** the component keeps `FolderNodes`, a map from a folder's path to `{ state, entries, truncated, status, problem }`, and the set of expanded paths. `flattenTree(root, nodes, expanded, showHidden)` turns them into the rows on screen: entries, and note rows for an expanded folder that is loading, empty, holds hidden items only, was cut short or could not be read (with **Try again**).
- **Hidden entries:** `.git`, `node_modules`, `target` and `__pycache__` (`HIDDEN_NAMES`, matched whole and without regard to case) plus anything the backend marks `hidden` (the same names, and files with the Windows hidden or system attribute). Other dot files are ordinary entries. The backend always returns every entry with the flag; `visibleEntries` filters, so the **Show hidden** toggle needs no round trip.
- **Refresh (`foldersToRefresh`):** the root and every expanded folder that has an answer. Collapsed folders are forgotten and read the next time they are expanded.
- **Git dots (`buildGitIndex`, `gitDotFor`):** a file shows its own state; a folder shows the most notable state of anything inside it (modified, then added, then untracked); everything inside an untracked folder is untracked; a deleted file has no row and marks its folders as modified. Colors are the theme tokens `--warn` (modified), `--ok` (added) and `--accent-ink` (untracked) through the classes `iris-file-dot-*`; each dot has an `aria-label`.
- **Paths:** `relativePath(root, path)` gives the path below the root with forward slashes, matching either kind of slash, and null for a path outside it. It is computed against the root as the host names it (`DirListing.path`), which is what entry paths start with. `breadcrumbs` splits a POSIX or drive path into its folders.

### Backend (`workspace_files.rs`)

| Command | Local host | Remote host |
|---|---|---|
| `list_workspace_dir(agentId, path)` → `DirListing` | `list_local_dir`: `std::fs::read_dir`, one level | `GET /api/iris/fs/tree?path=` |
| `workspace_git_status(agentId, path)` → `GitStatusOutcome` | `local_git_status`: runs git | `GET /api/iris/fs/git-status?path=` |
| `open_workspace_folder(agentId, path)` | the platform file manager | refused |

- **Listing:** every outcome is a `DirListing` with a `status` (`ok`, `missing`, `denied`, `invalid`, `no_bridge`, `unreachable`, `error`); a refused or failed listing is not an `Err`. Entries carry `name`, `path` (full path on the host), `kind`, `size` and `hidden`, folders first and each group by name; at most `MAX_DIR_ENTRIES` (2000), with `truncated` set beyond that. Whether an entry is a folder is decided by what a link points at.
- **Path safety (`resolve_local_folder`):** only an absolute path (or `~`) is accepted; a relative path, a network (UNC) path, a path with a NUL or longer than 4096 characters is `invalid` without touching the disk. The path is made canonical first and every check is made on the result, so `..` or a link cannot lead into a refused folder: anything inside `.ssh`, `.aws`, `.gnupg`, `.kube` or `.docker` is `denied`. A path that is a file is `invalid`. The tree is not confined to the session's folder; it lists what the user's own account can list, as the Artifacts tab reads what it can read.
- **Git status:** `git rev-parse --show-prefix` (not a repository when it fails) and `git status --porcelain=v1 -z --untracked-files=normal -- .`, both with `--no-optional-locks`, `-c core.fsmonitor=false`, `GIT_TERMINAL_PROMPT=0`, no window on Windows, a 10 second limit and a 4 MB output cap. The status therefore writes nothing to the repository and does not run a file-system monitor hook named by the repository's own configuration. `parse_porcelain_status` removes the prefix so paths are relative to the asked folder, skips the origin record of a rename, and maps codes to `modified`, `added`, `untracked` or `deleted` (conflicts are `modified`); an untracked folder is one entry with `dir: true`. `status` is `ok`, `not_a_repo`, `unavailable` (git missing or too slow, the host unreachable or without the route) or `error`; anything but `ok` means no dots, with no message.
- **File manager:** `open_workspace_folder` is registered for the desktop app only (the web server answers 501). It refuses an agent whose host is not this computer and applies the same folder checks before starting `explorer.exe`, `open` or `xdg-open` with the canonical folder as the only argument.
- **Remote host:** both routes are called on the agent's base URL (so under `/p/<profile>` too) with the bearer token attached in Rust. A 404, 405 or 501 without the plugin's error marker is `no_bridge`, and the tab explains the optional plugin; with the marker a 404 is `missing`.

### Plugin routes (`plugins/iris-gateway-bridge/file_tree.py`)

`GET /api/iris/fs/tree` and `GET /api/iris/fs/git-status` apply the same rules on the gateway's computer: absolute paths only, network paths refused, checks on the resolved path, credential folders refused, the same hidden names, the same git invocation, and the gateway's own bearer check (a missing check answers 503). Unexpected errors answer 500 without the exception text.

### Component (`FileExplorerTab.svelte`, tests in `fileExplorerTab.svelte.test.ts`)

- **Header:** the path bar (the last three folders of the root, each a button that roots the tree there, with the folders above them folded into one `…` button and the whole path as tooltip), the home button while browsing, **Show hidden**, **Refresh**, **Open in the file manager** (disabled, with the reason as tooltip, for a host on another computer and where Iris runs in a browser) and the filter.
- **Filter:** searches the whole folder, not the loaded rows, through the existing `search_project_files` command (§8f) after a short rest in typing, and lists the matches flat with the folder each is in. Dependency and build folders are skipped by that search. Clearing the filter returns to the tree as it was. Clicking a matching folder browses it.
- **Rows:** `role="tree"` with `treeitem` rows, `aria-level`, `aria-expanded` and one tab stop; arrow keys move, `→` / `←` expand and collapse, `Enter` or `Space` activates, `Shift+F10` or the menu key opens the row's menu. A click toggles a folder and opens a file with a known viewer (`isArtifactPreviewable`) in Artifacts; a file of an unknown kind is only selected, and can be opened from its row button or menu, where it is tried as text.
- **Actions:** on hover or focus a row shows **Open in Artifacts**, **Attach to chat** and **Copy relative path**; the context menu adds **Copy full path** and, for a folder, **Show only this folder** and **Open in the file manager**. The menu is rendered under `<body>` (`portal`), because the rail's backdrop filter would re-base a fixed position.
- **Open in Artifacts** calls `openInArtifacts({ path, agentId, base: null })` (§8j) with the entry's full path.
- **Attach to chat** calls `RightRailContext.attachToChat(files)`. `App.svelte` hands the request to `ChatWorkspace` as `railAttachments` (`{ key, files, seq }`), which adds the files with `attachProjectEntries`, the same path as the project file picker (§8f): a file or folder of the session's host becomes a reference chip, and nothing is copied or uploaded. A request for a session that is not the one on screen is dropped.
- **Dev checks by hand:** start a test window as described in §9, open a session in a git repository with changes, and try the tree, the filter, both toggles, every row action and a session switch, for an agent on this computer and for one on another computer with and without the plugin.

---

## 8m. Browser Tab (`src-tauri/src/browser.rs`, `src/lib/browserPane.ts`, `browserPaneIpc.ts`, `BrowserTab.svelte`)

The Browser tab of the right rail (tab id `web`) shows one web page in a real browser engine inside the Iris window, with sign-ins that persist. It is separate from the Sandbox tab (§8i, tab id `browser`), which frames a browser the user runs elsewhere. Windows only for now; the desktop app on macOS and Linux and the web app say so in the tab and in Settings instead of showing an empty pane.

**Rules a change must keep:**

- **The page gets no Iris commands.** Three layers, each sufficient for a remote page: the pane's webview (label `web-pane`) is listed in no capability, and `capabilities/default.json` grants only to the webview `main` (`"webviews": ["main"]`, not `"windows"`, because the pane is a second webview of the same window); `main_webview_only` in `lib.rs` wraps the command handler and rejects a call from any webview whose label is not `main` before a command runs (Tauri itself lets an app command through from a page it counts as local without consulting capabilities); and the pane refuses to navigate to the address the Iris interface is served from (`AppOrigins`: `tauri.localhost`, the `tauri:`/`ipc:`/`asset:` schemes and, in a development build, the dev server), so it can never become such a local page. Tauri injects its IPC bridge object into every webview, so `window.__TAURI_INTERNALS__` exists in the page; every call through it is refused.
- **Its own data folder, never the Iris window's.** The engine's profile is `<browser root>/profile`. The browser root is `browser/` in the machine-local Iris data directory (`%LOCALAPPDATA%\iris\Iris\data\browser` on Windows), or `browser/` beside the config file when `IRIS_CONFIG_PATH` is set, so a test window keeps its own sign-ins. `WEBVIEW2_USER_DATA_FOLDER`, which would put every webview of the process into one folder, is lifted while the pane's engine is created.
- **Nothing the interface draws is ever under the page.** The page is a native window above the Iris interface; CSS cannot put anything over it. It is therefore taken off screen whenever something has to appear there (see **Hiding** below). A new floating surface must carry `iris-float`, a modal `iris-modal-backdrop`, as every existing one does (§8g).
- **Closed rail, no engine.** The webview exists only while the tab's body is mounted. Closing the rail closes it and waits for the engine's processes to exit.
- **Extension support is off** until the user adds an extension and has it switched on (see **Extensions** below): no extension process, no service worker target. Nothing is bundled, and nothing is ever fetched from an extension store.
- **Only HTTP and HTTPS in the address field.** The extensions menu can also open an installed extension’s pages. Downloads are never silent.

### Architecture

- **Child webview, not a second window.** The page is created with `Window::add_child` on the main window, which Tauri offers behind its `unstable` cargo feature (enabled by the `desktop` feature only, together with `webview2-com` and `windows-core`, the versions Tauri's runtime already builds with). A child webview is clipped to, moves with and is destroyed with the main window; an owned top-level window aligned to the rail would have to be re-positioned on every move and z-ordered by hand. With `unstable`, Tauri creates the main webview as a child that fills the window and resizes with it; nothing else changes for it.
- **Engine access.** What Tauri's `Webview` does not offer (history state, document title, focus events, the password prompt, clearing data, extensions, the engine's exit) is done through WebView2's COM interfaces inside `Webview::with_webview` on the main thread, in `mod engine` (`#[cfg(windows)]`; a stub on other systems). Completion callbacks are bridged to `async` code with one-shot channels and a time limit.
- **State.** `BrowserPane` (Tauri managed state) holds the webview handle, whether the tab owns the page or is opening one (`attached`), the engine options, the last bounds and visibility, the address to open next and the last `PaneSnapshot`. A `tokio` mutex (`lifecycle`) serialises create, destroy, restart and the temporary engine below; a plain mutex guards the fields.
- **Events to the interface.** `iris://browser-state` carries a `PaneSnapshot` (`open`, `url`, `title`, `loading`, `canGoBack`, `canGoForward`) whenever the engine reports a navigation, title or history change. `iris://browser-notice` carries a `PaneNotice` (`kind`: `download_blocked`, `scheme_blocked` or `own_address_blocked`, and the `url`).
- **Not in `iris-web`.** The module is compiled with the `desktop` feature only and its commands are not in the web server's command table. `browserUnavailable` (`browserPane.ts`) gives the message for the web app without asking the backend, and for a desktop build on another system from `browser_support`'s `reason`.

### Lifecycle

1. The tab body is imported and mounted the first time the tab is shown (§8h). It asks `browser_support`, and when the placeholder has a size calls `browser_open(bounds, false)`: the webview is created hidden, on the address it was last on in this run of Iris or `about:blank`.
2. The body's placement effect calls `browser_place(bounds | null, visible)` whenever the placeholder's rectangle or the hide reason changes, and never repeats an unchanged placement.
3. Switching to another tab keeps the body mounted (§8h) and hides the page; the engine keeps running, so the page is where it was.
4. Closing the rail unmounts the body, which calls `browser_close`: the webview is closed and `engine::destroy` waits (up to 5 seconds) for the engine's `BrowserProcessExited` event, so the profile folder is free before anything creates the next engine. Quitting Iris destroys the child webview with its window.
5. The address is remembered while Iris runs, so reopening the rail returns to the same page. It is not saved across restarts.

### Hiding (`paneHideReason` in `browserPane.ts`)

`BrowserTab.svelte` measures a placeholder element (`getBoundingClientRect`, on a `ResizeObserver`, window resizes and a change of the device pixel ratio) and reports it as whole CSS pixels, edges rounded inwards (`paneBounds`); Rust places the webview with logical coordinates, so the scale factor is applied by Tauri. The placeholder keeps 4px clear of the rail's left edge, where the resize handle is. The page is on screen only when none of these holds:

| Reason | When |
|---|---|
| `tab` | Another tab of the rail is showing (`active` is false). |
| `window` | The document is hidden (minimised window). |
| `inert` | An ancestor of the placeholder is `inert`: Settings is open. |
| `resizing` | The rail's handle is held (`resizing` prop of the frame, from the press on, before any movement). |
| `cover` | The tab shows its start screen or a message where the page would be. |
| `size` | The placeholder is smaller than 40px in either direction, or not measured yet. |
| `overlay` | An element with `iris-float`, `iris-modal-backdrop` or `iris-drag-overlay` that the placeholder is not inside of overlaps the placeholder or comes within 8px of it (shadows). |

Floating surfaces are added to and removed from the document, never hidden with CSS, so a `MutationObserver` on `document.body` finds them; while at least one exists its rectangle is read once per animation frame, because a menu can move or grow after it opened. With none there is no frame loop, and all observers run only while the tab is on screen. A surface that does not reach the rail leaves the page visible. Hiding takes one IPC round trip (a few milliseconds); the interface never waits for it. When the hidden page had the keyboard focus, `place` gives it back to the main webview, so a menu that opened over it receives keys.

### Navigation, new windows, downloads

- **Address field:** `normalizeAddress` (`browserPane.ts`) turns the text into an address: `http(s)://` as typed, a site name gets `https://` (`http://` for `localhost` and private network addresses), any other scheme is refused with a sentence, anything else is a web search. `parse_address` in Rust is the gate behind it: `http`/`https` only, and never an address of Iris itself.
- **Loading state:** a navigation the rules cancel (a `mailto:` link, a refused address) never completes in the engine, so the `NavigationStarting` handler reports `loading` only for a navigation that was not cancelled.
- **Every navigation** passes `destination_for`: `http`, `https`, `about:blank` and (only with extension support on) extension pages stay in the pane; Iris's own addresses and other schemes are refused with a notice.
- **New windows** (`window.open`, `target="_blank"`) are denied and their address is opened in the pane instead, under the same rules (`new_window_destination`). A request for an empty window (`window.open('')`, `about:blank`) is denied and nothing else happens, so the page on screen stays. The page never gets a second window.
- **Downloads are cancelled** in the engine's download-starting event and reported as a `download_blocked` notice with **Open in system browser**. The Browser tab has no downloads list, and the embedded engine runs without the reputation check a full browser applies to downloads (a default of the webview library), so the file is left to the system browser, which has both.
- **The engine's "save password" prompt is off** (`IsPasswordAutosaveEnabled`).
- **Open in system browser** (`browser_open_external`) takes the page on screen, or the address of a notice; only `http`/`https` reach the system.

### Extensions (`src-tauri/src/browser_extensions.rs`, `src/lib/browserExtensions.ts`, `browserExtensionsIpc.ts`, `BrowserExtensionsSection.svelte`, `BrowserExtensionsMenu.svelte`)

The Browser tab ships plain. A user adds their own extensions (a password manager is the main case) in **Settings → Browser → Extensions**; the module reaches the pane only through the API below.

**Storage layout.** Everything is below the browser root, beside the engine's profile, so **Clear browsing data** (which empties `profile/` through the engine) never touches it:

```text
<browser root>/
  profile/                 the engine's data
  extensions/
    index.json             { "version": 1, "extensions": [ { "id": "<id>", "enabled": true, "engineId": "<engine id>" } ], "retired": [ "<engine id>" ] }, in the order added
    <id>/                  one unpacked extension, manifest.json at its top; <id> is 16 hex characters Iris makes up
```

Name, version, description and pages are read from each folder's manifest when the list is shown; the index records order, enabled state and engine identities. An extension's own id (the one in its page addresses) is given by the engine: from the folder's path, so it stays the same for as long as the folder exists, or from the `key` in its manifest when it has one, so it is the same wherever the extension is loaded from (`identity_from_key` computes that id: the first 16 bytes of the SHA-256 hash of the decoded key, each half byte written as a letter `a` to `p`). What an extension stores in the profile is kept under that id.

**Adding** (`ExtensionStore::add_folder`, `add_zip`). The source is chosen in a system dialog that Rust opens (`tauri_plugin_dialog`'s Rust API), so no path passes through the interface. The extension is copied or unpacked into `extensions/.incoming-<id>/`, checked, renamed to `extensions/<id>/` and only then put on the list; the staging folder is removed whatever happened. The engine only ever loads the copy.

- *Manifest check (`parse_manifest`, `read_manifest`):* `manifest.json` at the top level, valid JSON (a byte order mark is allowed), `manifest_version` 2 or 3, a `name`, and a `version` of one to four numbers. A `__MSG_key__` name or description is looked up in `_locales/<default_locale>/messages.json`. The pop-up is `action.default_popup` (or `browser_action` / `page_action` in version 2), the options page `options_ui.page` or `options_page`; each must be a file inside the extension and must exist, otherwise it is left out. `extension_page_path` resolves a relative path the way the engine does (`./popup.html` and `ui/../popup.html` are `popup.html`) and refuses a scheme, a backslash, an empty step and a `..` that would leave the folder. A declared page that is not text, or a section holding one that is not an object (`"default_popup": 42`), makes the manifest invalid and names the field (`declared_page`), as does a `key` that is not a base64 public key. Whether the engine accepts the extension is the engine's decision and is reported after the restart.
- *One copy per identity (`ExtensionStore::keep`):* this check covers extensions with a manifest `key` only. One without a `key` gets its id from its folder, so adding the same source twice gives two independent extensions and is allowed. An extension whose manifest `key` gives the same id as one already on the list, switched on or off, is refused with the name and version of the listed one. The engine keeps only one of two folders with the same id, and both entries would open that one's pages. As a second guard, `usable_engine_ids` drops every folder whose engine id another loaded folder also has, so such a folder counts as not loaded rather than opening another installation's page.
- *Archive safety (`extract_archive`, `archive_entry_path`):* every entry name is checked before the first byte is written. An absolute path, a drive letter or any other colon, a `..` step, a NUL byte, or a link entry refuses the whole archive with nothing kept; the `zip` crate's own `enclosed_name` must agree. An archive that wraps the extension in a single top-level folder is accepted (`extension_root_in`).
- *Folder copy (`copy_tree`):* links are not followed. A folder inside the store itself is refused.
- *Limits (`Budget`):* 20,000 files and 512 MB per extension, counted on the bytes actually written, for a folder and an archive alike.

**The restart rule.** Extension support is fixed when the engine starts, and a second engine on the same data folder with other options fails to start. So:

- `engine_options_for(enabled_dirs)` gives the options: support on exactly while at least one added extension is switched on and still valid, with those folders. `init` (called from `setup` in `lib.rs`) reads the list at startup, sweeps leftovers and stores the options with `set_engine_options`, so the first engine of a run starts with them.
- After every change `apply` compares the options the engine has with the ones the list asks for (`pane_effect`). When what is loaded differs (the first extension, the last one, or one more or fewer) it calls `browser::restart`, which closes the webview, waits for the engine to exit and creates it again; otherwise nothing is touched (removing an extension that is switched off, for example). The command's answer says which happened (`pane`: `reloaded`, `next_open` when no page is open, `unchanged`, `failed`), and Settings says it in a sentence (`describeExtensionChange`), next to a standing note that a change reloads the page.
- *A restart that fails does not fail the change.* The list is saved before the pane is touched, so the three commands always answer the saved list. When the restart reports an error and no page exists afterwards, `pane` is `failed` with the reason in `paneError` (`outcome_of_restart`); whether a page existed before the restart is not asked, because the tab can open its page while the restart waits its turn, and a restart of a closed pane never reports an error; Settings shows the new list with a warning and how to retry (closing and opening the workspace rail closes and opens the pane, which starts the engine with the stored options). Answering an error instead would leave Settings on the old list, and a second click would add a second copy.
- **Session cookies during an extension restart.** While holding the lifecycle lock, `restart` reads the open pane's cookies through WebView2's in-process `Storage.getCookies`. Only session cookies cross the restart in Rust memory. `session_for_restart` keeps the original domain, path, flags and partition key, skips opaque partitions that cannot be restored safely, and strips the expiry. The ordinary webview cookie type loses the leading dot of a domain. The new engine stays on `about:blank` until extension checks and `Storage.setCookies` finish, including when removing the last extension. A failed handoff closes the engine and reports the failure. No debugging port, frontend data or extra file is involved. Closing the rail or quitting ends the session. Import (§8n) and clearing data take the same lock.
- *Why every change of the loaded set restarts, not only the first and the last:* `restart` is the one way the pane module offers to change what is loaded, and it gives every change the same, predictable effect.
- A restart returns to the page that was showing. When that is a page of an extension that will not be loaded any more, the pane is first sent to the blank page (`page_survives`, `leave_page_of_unloaded_extension`), so the tab shows its start screen and not a dead address. The blank navigation is made twice, because the pane remembers the address the engine reports and the engine still reports the old one while the first navigation starts. A closed pane remembers its address too, and no engine runs to say which extension a page belongs to. So after every restart, whatever the pane was doing, the remembered address is checked again (`forget_page_of_unloaded_extension`): an extension page that the running engine does not vouch for is dropped and the tab opens on its start screen; a remembered web page is kept. The check does not depend on whether a webview existed before the restart, because a webview can exist without the tab being open (the hidden one **Clear browsing data** runs for a moment) and be gone by the time the restart returns.
- **Removing** takes the extension off the list, restarts the pane (the engine has the folder's files open until it exits), then deletes the folder, retrying for two seconds. Only Iris's copy of the extension's files is deleted: what the extension stored in the profile (its storage areas, its databases) is left to the engine, and neither removal nor **Clear browsing data** is known to clear it, so the interface and the user guide promise the deletion of the copy only. A folder that still could not be deleted is reported (`folderLeft`) and deleted by `sweep` at the next start. `sweep` only removes staging folders and folders named like an extension id that are not on the list, only at startup before any engine exists, and never when the list cannot be read.
- **The index decides what may be deleted, so it must be whole.** The copy in the store may be the only copy of an extension. `read_index` therefore accepts only an index that has both `version` and `extensions` and whose version this build knows; anything else (valid JSON that lost its list, another format, an entry whose id is not one Iris writes, the same id twice, an entry without its `enabled` value) is an error, never an empty or shortened list, and nothing is listed, loaded, added, removed or swept on the strength of it. With no index file at all, nothing says which folders are wanted: `sweep` then deletes staging folders only, and `load_index` lists every extension folder it finds, switched off (`found_folders`), so an index that was lost does not take the extensions with it and nothing is loaded before the user switches it on. The next change writes a complete index again.
- **Switching off** keeps the folder and stops loading it. With other extensions still loaded, the pane module removes it from the profile, and the engine may drop what the extension stored.
- **The engine must run exactly the wanted extensions, or not run.** The profile keeps an extension until it is removed, so after loading the wanted folders the pane module lists the profile, removes everything else, and waits for every removal to answer. The profile also holds extensions of the engine itself, which cannot be removed (their removal always fails) and are none of Iris's business. What counts is an extension Iris loaded before and that is switched off or removed now.
  - *Which ids those are.* The index keeps the id the engine gave each extension (`engineId`) and the ids of removed ones (`retired`). The id is written the moment the engine reports the extension as loaded: the extensions module registers `browser::set_extension_loaded_listener` at startup, and the pane module calls it from the engine's answer for that one folder, before the engine has answered for the others and even when the answer arrives after the engine was closed. So an id is on record when the Browser tab was opened and closed without Settings or the menu reading anything, and when the engine was closed because another folder never answered. Ids are also kept in memory for the run (`remember_loaded`, `BrowserExtensions::known`): one that could not be written into the index still counts (`forbidden_engine_ids_with`), and every change writes the remembered ids down before it touches the list. Changes to the index are made under one lock of the store.
  - *When Iris checks the list.* Before creating an extension-enabled webview, the pane calls `forbidden_at_start` through `set_forbidden_extension_source`. It holds the lifecycle lock and the previous engine has exited, so the check includes ids reported while a Settings change waited for a restart. If the index has disappeared or cannot be read, creation fails before the cached folders or the profile can run. A start with extension support off needs no index.
  - *When cleanup is safe.* If an addition succeeds without a readable id, the set of wanted ids is incomplete. Once all additions have answered, `begin_cleanup` reports the failure and skips enumeration and removal entirely. During ordinary enumeration, `start_removal` drops its read borrow before recording a failure or a pending removal. It leaves an unidentified entry alone because it could be a wanted extension.
  - *What closes the engine.* A failed removal of a forbidden extension closes the engine. If any id is forbidden, a failure to reach or inspect the profile, including an unreadable entry id, also closes it. An unidentified successful addition always closes it. A refused folder alone leaves the page usable. `sync_verdict` preserves the reason for a setup error or interrupted callback. Only an expired wait reports a timeout.
  - *No address before the verdict.* The engine starts on the blank page, and its navigation handler lets nothing else through while the engine is not verified (`BrowserPane::pass_or_hold`). That covers the address field, a link, and a window a page or an extension asks for. The address is held for that engine only (`held`, apart from the address remembered across engines) and opened after a good verdict, the latest one winning (`verified_destination`). An engine that runs without the Browser tab (hidden, for a moment, for **Clear browsing data** or to write imported cookies) shows the blank page only, before and after the verdict, and holds nothing: the remembered address is left for the next time the tab opens.
  - *Telling the tab.* When a restart ends without a page, `finish_restart` clears `attached` and returns a closed snapshot with the reason in `failure`. The tab disables its controls and offers **Try again**. In the meantime, `with_engine` owns and closes any temporary webview it creates under the lifecycle lock. Retry opens the remembered address. An ordinary restart emits a closed snapshot without a failure and keeps the tab attached.
  - *Known limit.* An engine that is closed before it reported a folder at all (it never answered for it) leaves no id for that folder. If that extension did get into the profile and is switched off afterwards, a failed removal of it is not recognised as one that matters.

**The extensions menu (`BrowserExtensionsMenu.svelte`).** The page has no browser toolbar: `action.openPopup`, badges and side panels do nothing. The Browser tab's toolbar therefore has its own menu, between the address field and **Open in system browser**. `browser_extensions_menu` lists every extension that is switched on, with whether the running engine loaded it; the menu shows one group per extension with its pop-up and, where the manifest has one, its options page. `browser_extensions_open { id, page }` builds `chrome-extension://<engine id>/<page>` from the id in `browser::loaded_extensions` and calls `browser::navigate`, so the page opens in the pane like any other page (the pane's navigation rules allow extension pages only while extension support is on). An extension the engine refused is named with the reason instead of an entry. What the engine refused is also remembered for the run and shown on the extension's row in Settings (`mark_refused`) until the engine loads it, or it is switched off or removed. It is read from the engine's finished load result (`browser::extension_load`, `record_load`) every time Settings reads the list, at the end of every change, and when the menu is opened. An answer takes one look at the engine as the last thing it does (`engine_view`) and builds the rows, the names in `notLoaded` and the pending flag from it, so the three cannot contradict each other when the engine answers while a change is still running (while a removed folder is being deleted, for example). Closing the engine takes its result away, so a change also carries the result it saw as its restart returned and falls back on it when no engine runs as the answer is made (`latest_load`). It is not used in place of the result of an engine that runs and has not answered yet (the tab was closed and opened again meanwhile): whether a load is pending is decided by the running engine's own result alone, so Settings keeps reading until that engine answers, and rows keep the marks already remembered; a refusal is therefore not lost when the Browser tab is closed while a removed folder is still being deleted, and what was refused stays remembered for later reads. `notLoaded` names the refusals of the engine the change started; a change that left the engine alone names none, and the rows still show them; so a refusal that happened when the tab was opened later is on the list in Settings without the menu ever being opened. While an engine is still loading its extensions there is no finished result and nothing is concluded. The pane module also keeps the finished result of the engine that answered last after that engine is closed (`browser::last_extension_load`); with no engine running, a read of the list uses it, so a refusal is on the list in Settings also when the tab was opened and closed again without Settings or the menu being opened in between. The pane module waits a limited time for the engine's answers but records the result when the last answer arrives, however late, under the number of the engine it belongs to (answers of an engine that is gone are dropped). When a change brought the page back and no finished result is there yet, every change answers with `loadUnconfirmed`, the engine's state at that moment whatever the change did to the pane (so removing an extension that is switched off does not end a load that is still out), and `browser_extensions_list` answers `{ extensions, loadPending }`, where `loadPending` is asked afresh on every read (`load_is_pending`: an engine is running and has no finished result). Settings shows a standing note for as long as either says so, so the note is there again when Settings is closed and reopened before the engine has answered, and it reads the list again every two seconds while pending (and only then; the timer ends with the answer, with the engine, or when Settings is closed), so the late result reaches the open list by itself. A read that fails keeps the note, adds the reason to it, and is tried again with the wait doubling up to sixteen times the usual one. One flag for the component's lifetime (`gone`) is checked by the timer, by a read and by a change when they answer, so nothing that was still answering when Settings was closed starts a timer afterwards. `browser_extensions_menu` answers `{ entries, loadPending }`: while the engine has not answered for every extension, an entry that is not loaded is shown as still loading, not as refused, and the open menu reads the list again every two seconds until the answer is in. The menu asks for its list each time it opens and nothing runs while it is closed. The answer takes a moment, and it is dropped when something took the menu away meanwhile: another rail tab shown or the workspace made inert by Settings, which the keyboard can do without a press or a loss of focus (`active`, passed by the Browser tab as "shown and not inert"; the tab stays mounted while hidden), a press elsewhere, the window losing focus, the page going away; the menu also closes when another rail tab is shown. **Open in system browser** is disabled on an extension page (`isExtensionPageUrl`), which only the engine that loaded the extension can open; it is an `iris-float` surface rendered under `<body>`, so the page steps aside while it is open. **Manage extensions…** opens Settings on the Browser section.

**What an extension can do to the pane.** A new tab or window an extension opens (a welcome page after it is added, for example) is shown in the pane in place of the page on screen, under the same rules as any new window.

**Commands** (wrappers in `browserExtensionsIpc.ts`): `browser_extensions_list` (answers `ExtensionList`), `browser_extensions_add { source: "folder" | "zip" }` (answers `null` when the dialog was cancelled), `browser_extensions_set_enabled { id, enabled }`, `browser_extensions_remove { id }`, `browser_extensions_menu`, `browser_extensions_open { id, page: "popup" | "options" }`. The three that change the list answer an `ExtensionChange` (`extensions`, `pane`, `subject`, `notLoaded`, `folderLeft`, `paneError`, `loadUnconfirmed`). A lock serialises them.

**Tests.** `browser.rs` covers the shared callback state for unreadable ids during addition and enumeration, setup failures, interrupted waits, timeouts and retry after a temporary engine. `browser_extensions.rs` covers loss of the index between initialization and opening the tab, manifest validation and its reasons, page paths and relative ones, declared pages that are not text, the id a manifest key gives, a second copy with the same key, folders the engine gave one id, the mark for a refused extension, a refusal at a later open reaching the list without the menu, the outcome of a restart that lost its page, translated names, adding from a folder and from an archive, wrapped archives, every escaping entry name and that a refused archive leaves nothing behind, the size limit, list order across a restart, on and off, removal and folder deletion, the sweep, the layout beside the profile, the restart rule, which page survives a restart, the menu entries and page addresses. `src/lib/browserExtensions.test.ts`: the sentences. `src/lib/settings/browserExtensionsSection.svelte.test.ts` and `src/lib/components/browserExtensionsMenu.svelte.test.ts`: the two components against a stand-in backend.

**By hand (Windows):** in a test window started as described in §9, add an unpacked extension. The pane's target list (see **Tests and checking by hand** below) must then show a `service_worker` target of the extension, its entry must be in the extensions menu and its pop-up must open as a page. Check that both existing and imported sign-in cookies survive the reload and the subsequent removal, including session cookies. After removing it the list shows a `page` target only, no engine process carries `--extension-process`, and its folder under `extensions/` is gone. **Clear browsing data** must leave the service worker target, the menu entry and the folder in place.

**Known limits:** no installing from a store and no updating (remove and add again; an extension added again gets a new folder and, unless its manifest has a `key`, a new id, so it starts without its earlier data); the pop-up is a full page in the pane, not a small window over the page; badges, side panels and `action.openPopup` have nowhere to show; a `manifest.json` with comments is refused.

### API for other modules (`browser.rs`)

The extensions and sign-in import modules use these functions with the app handle.

| Function | What it does |
|---|---|
| `browser_root(app) -> PathBuf` | The folder for everything Iris keeps for the Browser tab. A module stores its own files in a folder of its own here, beside `profile/`. |
| `data_dir(app) -> PathBuf` | The engine's profile folder (`<browser root>/profile`). |
| `engine_options(app) -> EngineOptions` | `{ extensions_enabled, extension_dirs }` the engine is, or will next be, started with. Default: off, no folders. |
| `set_engine_options(app, options)` | Stores the options for the next engine start without touching a running page. For startup. |
| `restart(app, options).await` | Closes the webview, waits for its engine to exit, and creates it again with `options` on the page it was showing. With no page open it only stores the options. With `extensions_enabled`, each folder in `extension_dirs` (an unpacked extension) is added to the profile, extensions the profile remembers that are not in the list are removed, and the first page loads after that. An `Err` after the page was recreated names the folders that did not load. |
| `loaded_extensions(app) -> Vec<LoadedExtension>` | What the running engine loaded from `extension_dirs`: each folder with the id the engine gave it (the host of its `chrome-extension://<id>/` pages). Empty without a webview, and a folder the engine refused is not in it. |
| `extension_load(app) -> Option<ExtensionLoad>` | The finished result of the running engine's extension loading: the folders it was asked to load (`asked`) and the ones it loaded (`loaded`). `None` without a webview and until the engine has answered for every folder, so a folder missing from `loaded` was refused and is not merely still loading. Recorded when the last answer arrives, also after the time `restart` waits for it has run out. |
| `set_forbidden_extension_source(app, f)` | Before starting with extensions enabled, Iris calls `f` for the ids that must stay off. An error prevents creation. A failed removal of one of these ids closes the engine. |
| `set_extension_loaded_listener(app, f)` | `f` is called with every extension an engine loads and the id it was given, the moment the engine says so. One listener. |
| `last_extension_load(app) -> Option<ExtensionLoad>` | The same result of the engine that answered last in this run of the app, kept after that engine was closed. |
| `remembered_address(app) -> Option<Url>` | The address the page is on, or opens on the next time it is created. |
| `navigate(app, url) -> bool` | Sends the page to `url` (any address the engine can show; the caller is trusted). `false` when the tab is not mounted: the address is then where the page starts next time. |
| `set_cookies(app, cookies).await -> usize` | Writes cookies into the page's cookie store through the engine's cookie API. |
| `set_cookies_each(app, cookies).await -> Result<Vec<CookieWrite>, String>` | Writes cookies one by one and does not stop at one the engine refuses. Afterwards it reads the store back and answers, per cookie, `Stored`, `NotStored`, `NeedsOpenTab` or `Expired`. The engine answers a write before the cookie is stored and drops a cookie it does not accept without an error, so the read-back is both what makes the count true and what keeps a temporary webview open until the writes have arrived. If the read-back fails the call fails, saying that some cookies may have been written: an unconfirmed write is never counted as stored. A cookie with no expiry is written only when the tab's own webview is attached (`NeedsOpenTab` otherwise): in a temporary webview it would replace a lasting cookie of the same name and then vanish with that webview, leaving the user signed out. Each cookie's expiry is checked against the clock at the moment it is written, not when the call was made: waiting for the lifecycle lock, starting a webview or a computer that slept can put minutes in between, and the engine treats a cookie past its expiry as an instruction to delete the one it has. A cookie write issued from a worker thread is queued for the main thread and carried out later, so the whole batch is run on the main thread (`run_on_main_thread`), where the runtime hands a cookie to the engine inside the call; there `write_each_now` reads the clock and writes, cookie by cookie, with nothing queued in between. A cookie within `COOKIE_EXPIRY_MARGIN_SECONDS` (60) of its expiry is `Expired` and not written. The sign-in import (§8n) uses this one. |
| `cookies(app).await` | Reads every cookie of the store. |
| `clear_browsing_data(app).await` | Deletes cookies, site storage and cache of the profile and reloads a page that is on screen. Other folders in the browser root are not touched. |

`set_cookies`, `set_cookies_each`, `cookies` and `clear_browsing_data` work whether or not the tab is mounted: without a page, `with_engine` starts a hidden webview on `about:blank`, runs the task and destroys it again, also when creating it or the task failed.

**Interface.** In `BrowserTab.svelte`, `BrowserExtensionsMenu` sits between the address field and **Open in system browser**. Its menu uses `iris-float`, so the native page steps aside. In `BrowserSection.svelte`, `BrowserImportEntry` (§8n) comes before **Clear browsing data** and `BrowserExtensionsSection` follows it. Settings keeps the rail inert throughout the import dialog.

### Commands

`browser_support`, `browser_open { bounds, visible }`, `browser_close`, `browser_place { bounds, visible }`, `browser_navigate { url }`, `browser_back`, `browser_forward`, `browser_stop`, `browser_reload`, `browser_open_external { url? }`, `browser_clear_data`. Wrappers are in `browserPaneIpc.ts`; nothing else calls them.

### Tests and checking by hand

- `src/lib/browserPane.test.ts`: bounds rounding, every hide reason and their order, overlay detection, the address rules, the unavailable messages, the notice sentences.
- `src/lib/components/browserTab.svelte.test.ts` (backend replaced by a stand-in): the unavailable states, creation off screen, placement, hiding for another tab, a resize, a menu, a dialog, a drop target and `inert`, the toolbar, notices, destruction on unmount.
- `src/lib/settings/browserSection.svelte.test.ts`: the data folder, the confirmation before clearing, the result line, the unavailable states.
- `src-tauri/src/browser.rs`: address and destination rules, Iris's own addresses, bounds, the data folder, the snapshot's field names, and that no capability file names the pane.
- **By hand (Windows):** start a test window as described in §9 with `--remote-debugging-port=0`; the pane's engine writes its port to `browser/profile/EBWebView/DevToolsActivePort`. With no extensions installed, its target list must show one `page` target and nothing else, and `msedgewebview2.exe` processes with the pane's `--user-data-dir` must be gone a moment after the rail closes. In the page, `window.__TAURI_INTERNALS__.invoke('load_config')` must reject.

### Known limits

- Windows only. On macOS and Linux the tab and the Settings section say so.
- One page: no tabs, bookmarks, history list, find in page, zoom control or downloads.
- While the page has the keyboard focus, keys go to the page, so Iris shortcuts do not fire until the interface is clicked.
- The page disappears while a menu, a dialog or Settings is over the rail and while the rail is resized, and comes back unchanged. The tab shows a short note in its place.
- Hiding follows the interface by one IPC round trip, so a menu's first frame can be drawn before the page is gone.

## 8n. Import Sign-ins (`src-tauri/src/browser_import.rs`, `src/lib/browserImport.ts`, `browserImportIpc.ts`, `BrowserImportDialog.svelte`)

**Settings → Browser → Import sign-ins** copies cookies from another browser on the same computer into the Browser tab's cookie store (§8m), for the sites the user chooses. Windows only for now, like the Browser tab; elsewhere `browser_import_sources` answers `available: false` with a sentence. Saved passwords, history and bookmarks are not part of it.

**Rules a change must keep:**

- **Never decrypt another program's storage.** Chromium browsers on Windows encrypt their cookie files with a key bound to the browser itself. No code opens those files, reads that key or calls an operating system decryption function, and no route may be added that does. A test scans the module's own source for the names such a route would need.
- **The debugging switch belongs to the user.** Iris never turns it on, never starts the user's browser, never passes it a flag, and makes one connection with one call per import. An error is shown, not retried.
- **Filter before write.** Everything that was read is filtered to the chosen sites before one cookie is handed to the engine.
- **Memory only.** Cookies are held in Rust (`ImportState`, Tauri managed state) between the site list and the write. Nothing is written to disk but the pane's own cookie store, and the Firefox file is never copied. What is held is dropped after the write, when the dialog closes or goes back, when a newer read starts, when a write names a list that is no longer the held one, and 10 minutes after the read (`HOLD_LIMIT`).
- **No cookie leaves the module** except into the pane's store. The interface gets site names and counts; errors carry fixed sentences; the two log lines carry counts only (no site, no cookie name). `ImportedCookie`'s `Debug` output leaves the value out.
- **The result says "copied", never "signed in".** Some sites tie a session to a key held by the browser that created it, and an imported cookie for such a site does not sign in.

### Sources (`detect_sources`)

Browsers are found by their data folder, read from `LOCALAPPDATA` and `APPDATA`: Chrome, Edge, Brave, Vivaldi, Chromium (local) and Opera (roaming) as Chromium sources, and each Firefox profile listed in `Mozilla\Firefox\profiles.ini` that has a `cookies.sqlite` as a Firefox source (named `Firefox (profile)` when there are several). A source sent to the interface is `{ id, name, kind, debuggingAddress }`; its folder stays in Rust, and a read resolves the id through detection again, so the interface can never name a path. A Chromium id is a fixed word per browser. A Firefox id is `firefox-` and 16 hex digits of a hash of the cookie file's location (`firefox_source_id`): stable between detections, and it shows neither the profile folder nor its name.

### Chromium route: ask the browser (`read_chromium`, `fetch_cookies`)

1. The dialog tells the user to open `<scheme>://inspect/#remote-debugging` in the browser and switch on "Allow remote debugging for this browser instance" (a setting of Chrome 144 and later, and of browsers built on it).
2. `lockfile` in the data folder says whether the browser runs (it holds that file while it does; Windows). Missing: `not_running`.
3. `DevToolsActivePort` in the data folder holds the port on its first line and the browser endpoint path on the second. `parse_active_port` accepts a port and a path of the form `/devtools/browser/<id>` only. Missing or not of that form: `debugging_off`.
4. One TCP connection to `127.0.0.1:<port>`, upgraded to a WebSocket on that path with no `Origin` header, then one request, `{"id":1,"method":"Storage.getCookies"}`. The browser decides whether to prompt. The dialog explains before the read that a browser may answer immediately and that **Read sign-ins** requests the full cookie list. Other messages (events) are skipped until the message with id 1 arrives; then the socket is closed.
5. Outcomes: nothing listens on the port (a file left over from an earlier run): `debugging_off`. The upgrade is refused, the connection drops, or the call is answered with an error: `declined`. No answer within `CONSENT_WAIT` (2 minutes): `timed_out`. An answer that is not a cookie list: `unreadable`, with a fixed sentence (the text holds cookie values and is never quoted).

`Storage.getCookies` on the browser endpoint returns the cookies of the browser's default profile context. Cookies with a `partitionKey`, or with a `partitionKeyOpaque` field of either value and no key (set inside another site's frame), are left out and counted as skipped: the pane's cookie API has no way to write them, and written unpartitioned they would be a different cookie.

### Firefox route: read the file (`read_firefox_file_with`)

Firefox keeps cookies unencrypted in `cookies.sqlite` in the profile folder. The file is opened with a read-only SQLite address and never copied:

Which files lie beside it decides how (`read_firefox_file_with`). Each is examined first, and only "not found" counts as absent: a file that cannot be examined fails the read, before and after it.

| Beside the cookie file | What is done |
|---|---|
| A write-ahead log (`-wal`) and a shared-memory index (`-shm`): Firefox has the file open, or left both behind | Opened as a reader of the live database (`mode=ro&readonly_shm=1`), which sees the log, deletions included. With the index read-only the database library does not create, empty or rebuild it; left-over files are read through a private in-memory index. Both files are held in place during the read (`hold_in_place`: on Windows opened without sharing deletion, so an attempt to delete, rename or replace either one fails, whether by another program or by the database library; elsewhere a plain open, which does not prevent it). A failure fails the read (`unreadable`, "try again, or close Firefox"); there is no fallback to the file alone. |
| An index without a log, or a log with content without an index | Refused: "start Firefox, close it again". The files do not belong together, the cookie file alone may be out of date, and opening them would make the database library write beside it (it creates a missing log). |
| The cookie file is empty (zero bytes), whatever lies beside it | Refused before the database is opened. It holds no cookie, and the database library deletes the log of a database without pages. |
| Neither, or an empty log alone | Opened with `immutable=1` (no locks, the file as it is on disk). The cookie file, the log and the index are examined again afterwards; anything that appeared or changed fails the read. |

A read therefore either reflects every change Firefox has made or fails, and in no case writes or creates a file in the profile folder. Reading the main file while a log is pending would bring back cookies the user has signed out of or that were replaced since.

Columns are looked up by name (`PRAGMA table_info`), so older tables without `sameSite` or `originAttributes` are read. A row with origin attributes (a container tab, a private window, a partitioned cookie) is skipped. `expiry` above 10^11 is taken as milliseconds (newer Firefox), otherwise seconds. `sameSite` 0, 1 and 2 are None, Lax and Strict; any other value is unset. The file holds lasting cookies only, so Firefox contributes no session cookies.

### Sites and labels (`site_of`, `Classifier`, `list_sites`)

A site is the registrable domain of a cookie's domain under the public suffix list (the `psl` crate, compiled in): `.example.co.uk` and `accounts.example.co.uk` are both `example.co.uk`, and two shops under `co.uk` are two sites. An IP address or a single-label host is its own site. Selection, filtering and the result all use this one function.

`Classifier::built_in()` labels a site `banking`, `email` or `signIn` from three short built-in lists of well-known services, plus a few words (`bank`, `banco`, …) looked for in the name part of a site. Labelled sites are listed first, banking, then email, then sign-in services, each group alphabetically. A label only orders and marks a row; it never changes what is imported. Every site starts selected.

### Write (`browser_import_write`, `to_engine_cookie`)

`ImportState::take(token)` hands out the held cookies once; `filter_to_sites` keeps the chosen sites and drops the rest; `engine_batch` checks each remaining cookie's expiry again and converts the others, which are passed to `browser::set_cookies_each` (§8m). Each chosen cookie ends as `Written`, `Refused` (the engine did not keep it), `Expired` or `NeedsOpenTab`, and the result counts them per site and in total; a site with nothing written is not counted as copied. If the store cannot be read back the command fails with `write_failed` and a sentence saying that some cookies may have been copied. Details that matter:

- **Expiry.** The site list can stay open for up to ten minutes, so a cookie that was valid when read can be expired when written, and the engine treats an expired cookie as an instruction to delete the one it has. A cookie that expires within 60 seconds is never handed to the engine. That is checked twice: when the batch is put together (`engine_batch`), and again for each cookie at the moment the engine writes it (`set_cookies_each`, §8m), because the engine can take long to be ready.
- **Host.** `scope_of` gives the exact host a cookie is written for. A host ending in a dot (`example.com.`) is a different host from the one without, so such a cookie is left out when read rather than rewritten; `host_of`, which does strip dots, is used for grouping into sites only.

- **Scope.** The engine tells a cookie for one host (`example.com`) from one also sent to subdomains (`.example.com`) by the leading dot, and `__Host-` cookies are only accepted as the former. The cookie type Tauri uses drops one leading dot when the engine reads the domain, so a domain cookie is built with two.
- **SameSite.** `None` on a cookie that is not `Secure` is left out: the engine drops that combination, and Firefox stores it for cookies that named no rule.
- **Lifetime.** A session cookie (Chromium route only) is written as one: it lasts until the rail closes or Iris quits, including across extension changes. While the Browser tab is not open it is not written at all (see `set_cookies_each`, §8m); the result says how many were left out and to import again with the tab open.
- A page already open in the tab is not reloaded; the result tells the user to reload.

### Commands and interface

`browser_import_sources` → `{ available, reason, sources }`. `browser_import_begin` → a request number. `browser_import_read { sourceId, requestId }` → `ImportListing { token, sourceName, sites: [{ site, label, cookies }], cookies, skipped, validForSeconds }`. `browser_import_write { token, sites }` → `ImportSummary { sites: [{ site, cookies, failed, skipped }], cookies, failed, sessionCookies, expired, needsOpenTab }`. `browser_import_cancel { requestId }` cancels that request. `browser_import_drop { token }` drops the cookies held for that one list.

**Cancelling names a request, and a cancelled request never reads.** Before each read the dialog asks for a request number (`browser_import_begin`, `ImportState::issue_request`); the backend hands them out in order. `begin_read(request)` registers the read as the first thing the read command does, before browsers are looked for, and `cancel(request)` means that request and every older one:

- its read is in progress: it is stopped;
- its read is over and its cookies are held: they are dropped;
- its read has not begun: it never will. The state keeps one number, `cancelled_through`, instead of a list, so no number of later requests can push a cancellation out, and a read that arrives after a newer one has begun is refused as obsolete.

A later request's read and cookies are never touched, so the late leftovers of a cancelled read cannot stop or empty the read started after it. A cancel is also checked for at every point where a read is about to reach outside:

- after browsers were looked for (`stoppable_read`; detection runs off the async thread);
- after the port file was read and immediately before the one connection is made (`read_chromium_with`), with nothing awaited in between;
- inside the queued Firefox work, immediately before the database is opened (`read_firefox_file_with`).

Cookies are held only through `publish(id, cookies)`, which checks under the same lock that cancelling takes that this read is still the current one. The dialog does its half: **Cancel** returns to the first step at once; a request number that arrives after Cancel is never used for a read and never cancelled (it can be higher than the number of a read started since, and a cancel covers every lower number); an answer that arrives for a cancelled read is ignored, and its list is dropped by its own token (`browser_import_drop`). Errors are `{ kind, message }` with `kind` one of `unavailable`, `unknown_source`, `not_running`, `debugging_off`, `declined`, `timed_out`, `no_cookies`, `unreadable`, `cancelled`, `busy`, `expired`, `nothing_selected`, `write_failed`. Like the pane's commands they exist in the desktop app only and are refused for any webview but `main`.

`BrowserImportEntry.svelte` is the one element mounted in `BrowserSection.svelte`: a `SettingRow` with a button, and the dialog. Nothing is asked of the backend until the button is pressed. `BrowserImportDialog.svelte` is a modal dialog rendered under `<body>` (`portal`), an `iris-float` panel in an `iris-modal-backdrop`, so the Browser tab's native page is off screen while it is open (§8m, **Hiding**; Settings being open already makes the rail `inert`). Its steps are `choose` (browsers and the instructions for the one selected), `reading` (with **Cancel**), `sites` (filter, **Select all**, **Select none**, which act on the rows shown), `writing` and `done`. Closing it at any step but `writing` cancels its own waiting read (`browser_import_cancel`) or drops its own list (`browser_import_drop`), whichever it has. Wording and selection logic are in `browserImport.ts`.

### Tests and checking by hand

- `src-tauri/src/browser_import.rs`: sites and the public suffix list, labels and order with invented lists, filter-before-write, the held cookies (one use, token, cancel by request, a cancel that leaves a later request alone, a cancel before the read began that still holds after a thousand later ones, a cancel during detection and while the port file is read with no connection made, a Firefox read cancelled before its database is opened, cancel while a read finishes, a new read straight after, time limit), expiry checked again at the write, session cookies with and without an open tab, hosts with a trailing dot, the port file, the answer of `Storage.getCookies`, a stand-in endpoint on a local port (one connection and one request, refusal, hang-up, silence, nothing listening), every state of a Chromium data folder, detection in a temporary folder tree, `profiles.ini`, the Firefox reader against generated databases (plain, with a live write-ahead log held by a second connection, a deletion that is only in a log left behind, an index without its log, an empty cookie file beside a log, a failed live read, a rename and a deletion attempted during the read (Windows), a log that cannot be examined, files left behind read without a byte beside them changing, an older table, not a database), that a source id shows no path, that reading leaves both kinds of folder unchanged, and that no value appears in a log line, an error, `Debug` output or anything serialised for the interface.
- `src/lib/browserImport.test.ts`: selection, filter, the instructions per kind of browser, the result wording.
- `src/lib/components/browserImportDialog.svelte.test.ts` (backend replaced by a stand-in): nothing is asked before opening, the dialog is found by the Browser tab's overlay rule, each error kind, cancel, a Cancel before the request number arrived, a retry that finishes before the cancelled attempt's number arrives, an answer that arrives after Cancel while a new read waits or has finished (the new one can still be written), the site list and labels, what is sent on import, dropping on Back and `Esc`, the result.
- **By hand (Windows):** the folders browsers are looked for come from `LOCALAPPDATA` and `APPDATA`, so a test window (§9) started with both pointing at a scratch tree imports from invented browsers: a generated `cookies.sqlite` under `Mozilla\Firefox`, and a Chromium data folder whose `lockfile` and `DevToolsActivePort` point at a local WebSocket script that answers `Storage.getCookies`. The pane's own debugging port (§8m, **Tests and checking by hand**) then lists what reached its store. Accepting a real browser's consent prompt needs a person at that browser.

### Known limits

- Windows only.
- A Chromium browser gives the cookies of the profile it treats as default; other profiles of the same browser are not offered.
- Cookies tied to another site's frame, to a Firefox container or to a private window are not imported.
- Sites that bind a session to the originating browser's device key stay signed out.
- When Firefox's pending changes cannot be read together with its cookie file, the read fails and asks to try again or to close Firefox; nothing is imported from the file alone.
- Session cookies are imported only while the Browser tab is open.
- The built-in label lists are short. An unlisted bank without a telling word in its name is listed without a label.

---

## 9. Build, Test, and Verification

- **Toolchain verified:** `rustc 1.96+`, `node 24+`, `pnpm 11+`, Python 3.11+ (for plugin tests).
- `pnpm run check` — TypeScript + Svelte compilation checks.
- `pnpm run test` — Vitest tests: unit tests for frontend logic and jsdom component tests for the shared model picker and the surfaces that use it (session grouping/sorting, session status symbols and unread state, SSE reducer, transcript grouping, fold summaries and live/stored parity, the activity window's scroll rules, skill filtering, model naming rules and logos, the check that no component prints a raw model id, model picker filtering, placement and favorites, new-session defaults, pending sessions and empty-session cleanup, the blank new session and its agent, folder and model choices, the shortcut registry, chat width modes, text size steps, wheel accumulation and region targeting, chat bubble alignment and width, settings section registry, provider sign-in status, account switching, hosts/agents/projects settings validation, the folder chooser and new-project dialog, artifact format detection, file links in replies and the artifact shelf, status bar formatting, cache countdown, narrow-width collapsing and generation timing, menu transparency levels, browser sandbox address rules, starter cards and what the Sandbox tab shows (§8i), and the theme contract including the contrast of text on floating surfaces, §8g), jsdom component tests for the agent and folder controls beside the composer (editable and fixed), jsdom component tests for the confirmation dialog and the two delete confirmations, a jsdom component test of the session row in every status, a jsdom component test of the activity window (cap, following, wheel, hidden errors), a jsdom component test of the Artifacts tab (empty state, shelf, each format, every error state, §8j), unit tests of the file tree's rows, hidden entries and git dots and a jsdom component test of the Files tab (root and re-rooting, lazy expansion, the filter, row actions, empty and error states, §8k), and a source scan that fails on any native popup call (§7a).
- `pnpm run build` — Production Vite bundle into `dist/`.
- `cargo test --manifest-path src-tauri/Cargo.toml` — Rust config, IPC, and gateway client tests, including the session model choice (§5b), the rail's terminal, whose tests start real shells (§8h), the path-safety rules and read limits of file previews (§8j), and folder listing, its path safety and git status parsing (§8k; one test runs `git` in a temporary repository and is skipped when git is not installed).
- `python -m pytest plugins/iris-gateway-bridge/tests` — Companion plugin unit tests.
- `pnpm run tauri dev` — Launches native desktop window for interactive verification.
- **Inspecting a test window without touching the mouse (Windows):** start it with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>` and attach any Chrome DevTools Protocol client to that port to read the DOM, click and take screenshots. When another Iris is already running, also set `WEBVIEW2_USER_DATA_FOLDER` to an empty scratch folder (with `IRIS_ALLOW_MULTI_INSTANCE=1` and, to leave your real settings alone, `IRIS_CONFIG_PATH`): two WebView2 processes cannot share a data folder with different arguments, and the second one fails to create its webview. The Browser tab's page ignores that variable and keeps its own folder (§8m); with `IRIS_CONFIG_PATH` set, that folder is `browser/profile` beside the config file, and its engine writes its own `DevToolsActivePort` file there when the debugging port is `0`.
- **Status bar states:** `pnpm run dev`, then open `/dev-checks/status-bar.html`. It mounts the real `StatusBar` over invented figures with a button per state (warm, last minute, cold, unknown, no plugin, streaming, update available, no session) and a width slider.
- `pnpm run tauri build --no-bundle` — Builds the standalone release `iris.exe` with `dist/` embedded (always use Tauri CLI rather than bare `cargo build --release` so `custom-protocol` is enabled).

---

## 10. Known Limitations & Planned Extensions

- **Current milestone:** **V1 complete (M0–M5)** — Rust multi-host `:8642` HTTP/SSE client + OS keyring secrets, unified two-dial session pane with quick presets, durable `/v1/runs` streaming with `Last-Event-ID` resume, inline tool approvals + desktop alerts, mid-turn steer/stop, `/` skill & command palette, per-session model switcher, header Account Switcher pill with reconnect, and unified cross-host Crons manager.
- **Fallback models:** the chain is walked by the gateway and stored per Hermes profile, so it is shared with other clients of that profile and needs the bridge plugin to be set from Iris. Chat notices about a switch are kept in memory and are gone after a restart of Iris; on a gateway without the plugin a notice appears only for a session whose model Iris sent, and a failed turn cannot list the models that were tried.
- **Phase 2 hooks:** Modular sidebar/header slots are designed from day one to host optional extensions (standalone voice service button, lazy-loaded external workspace tab, cross-session FTS search) with zero coupling to the core chat engine.
