# Changelog

All notable changes to Iris are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Iris adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Hardened native gateway reconnect, restart, update, and sleep/wake recovery:** Invalidates stale ticket channels automatically when a restarted local gateway moves to a new loopback port (for both WebSocket reconnects and `native-http` calls), shortens the refusal coalesce window for native-capable hosts so recovery succeeds immediately after a gateway `draining`/`update_paused` cycle instead of waiting 30 seconds, auto-reconnects idle windows and clears stale `ETag` caches on disconnect so push events survive gateway restarts, adds wall-clock sleep/wake detection with an immediate bounded liveness probe, and clears session running state reliably on `message.complete` and session errors.

### Changed
- **Strict transport isolation between Native gateway mode and HTTP API (older mode):** Each host now uses one authoritative transport mode — either the native Hermes gateway connection (`Native`) or the explicit legacy HTTP API (`HTTP API — older mode (:8642)`), never mixed on the same host and never silently falling back to `:8642` when a native host is unavailable or refused. Deploy status and local gateway restart health checks also follow the host's configured transport mode, and **Settings → Hosts & gateways** clearly labels **Connection mode** (`Native gateway connection (recommended)` vs `HTTP API — older mode (:8642)`) with actionable guidance if an older gateway lacks native ticket support.

### Added
- **Full native gateway client for local hosts:** Local Hermes hosts now run end-to-end over the shared native gateway connection and authenticated loopback `native-http` routes — chat lists, stored transcripts, renames, pins, archives, deletes, forks, model catalogs, skills, metrics, scheduled jobs, provider auth, and live updates all work with zero `:8642` HTTP API traffic required. Live session and cron changes are pushed by the gateway instead of polled, a lightweight startup metadata cache keeps cold-start chat lists fast while the connection opens, turns already running when you open a chat now rebuild their accumulated text and stream live, and older HTTP-API chats stay readable and writable with a subtle **Older chat** badge so they can be told apart. Companion `plugin-rpc-v1` methods were added to `iris-gateway-bridge` (`0.9.0`) for gateway-wide approvals, custom title generation, fallback chains, and account pool edits, with clean native fallbacks when the plugin is not yet synced.
- **One shared session connection per local host:** Iris now opens a single multiplexed session connection per local gateway at startup via Hermes's persistent ticket channel (`hermes gateway tickets --serve`) instead of one separate connection per agent. Every agent on a local host connects together in one startup step, reconnects mint fresh tickets in milliseconds without re-running the CLI, and heartbeats, wake-from-sleep grace probes, stall probes, and jittered backoff keep long sessions resilient. **Settings → Hosts & gateways** now reports the single shared connection count, surfaces gateway refusals without silently falling back to the HTTP API, and displays a **Gateway contract warning** if the installed Hermes contract drifts from the version Iris was built against.

## [0.3.0] - 2026-12-12

### Fixed
- **Hardened native gateway reconnect, restart, update, and sleep/wake recovery:** Invalidates stale ticket channels automatically when a restarted local gateway moves to a new loopback port (for both WebSocket reconnects and `native-http` calls), shortens the refusal coalesce window for native-capable hosts so recovery succeeds immediately after a gateway `draining`/`update_paused` cycle instead of waiting 30 seconds, auto-reconnects idle windows and clears stale `ETag` caches on disconnect so push events survive gateway restarts, adds wall-clock sleep/wake detection with an immediate bounded liveness probe, and clears session running state reliably on `message.complete` and session errors.

### Changed
- **Strict transport isolation between Native gateway mode and HTTP API (older mode):** Each host now uses one authoritative transport mode — either the native Hermes gateway connection (`Native`) or the explicit legacy HTTP API (`HTTP API — older mode (:8642)`), never mixed on the same host and never silently falling back to `:8642` when a native host is unavailable or refused. Deploy status and local gateway restart health checks also follow the host's configured transport mode, and **Settings → Hosts & gateways** clearly labels **Connection mode** (`Native gateway connection (recommended)` vs `HTTP API — older mode (:8642)`) with actionable guidance if an older gateway lacks native ticket support.

### Added
- **Browse beside a chat on Windows.** Open a site in the workspace rail’s Browser tab and keep its sign-ins separate from your everyday browser. Import sign-ins for selected sites, add your own extensions from a folder or ZIP file, and open their pop-ups from the toolbar. Changing extensions keeps sign-in cookies. Clearing browsing data signs you out and leaves extensions installed.
- **A workspace rail for project work.** Read artifacts, browse files, run terminal sessions, review changes, keep project notes and connect to a remote browser sandbox without leaving the conversation.
- **Iris on the web.** Run the web server and install the responsive web app on a phone or tablet. Pull to refresh, reconnect after resuming and update the server from Iris.
- **More ways to organize sessions.** Use Smart Folders across projects, mark chats read or unread, choose the starting agent, and fork a conversation at a saved message.
- **More context while you work.** See message times, work started in other clients, the active fallback model, context usage and turn token counts. Reload the open transcript from the session menu.
- **Agents carry on by themselves when background work finishes:** For a gateway on the same computer, Iris now runs conversations over the gateway's own session connection (the one Hermes's terminal and desktop apps use) instead of the HTTP API. When an agent hands work to a background sub-agent or starts a background process and ends its reply, the gateway starts the next reply by itself as soon as that work is done: it appears in the chat under a gray line saying what finished (for example **Subagent Task Completed: …**), with nothing sent from your side, and it also happens while Iris is closed. Over the HTTP API the result waited, unseen, for your next message. Gateways on other computers keep the HTTP API. **Settings → Hosts & gateways** shows which way each local host uses, and **Edit → Conversations run over** can switch a host back to the HTTP API.
- **Continue Hermes's own chats without forking:** Sessions started in Hermes's terminal or desktop app on this computer take a message from Iris as they are; **Fork & Send** remains for sessions from messaging apps and for remote gateways.
- **Replies started elsewhere show live:** A reply the gateway or another app starts in a session you have open (or sent to earlier) streams in the chat like one you started, with **Stop**, steering and approvals. A reply that was already running when you opened its session shows its status and fills in as its steps finish.
- **Questions from the agent:** When an agent asks you something in the middle of a turn, a card above the message box shows the question with its offered answers, a box for your own answer and **Skip**. The session's row, the top bar (**1 Question Waiting**), `Ctrl+Shift+A` and a desktop notification point to it.
- **New sessions start on the effort level you last chose:** Click a level once and every new session starts on it (or on the nearest level its model has), instead of going back to **Med** each time. The model button shows the level before you send the first message. A model picked for a session that has no level yet gets it too.
- **Every model offers its own reasoning effort levels:** The model picker no longer stops every model at **High**. A model shows the levels it really has, from **Off** through **XHigh** to **Max**, and leaves out the ones it lacks (a model whose reasoning cannot be turned off has no **Off**; one that only switches reasoning shows **Off** and **On**). A gateway that describes a model's levels is taken at its word; for other models Iris knows the common families, and a model it knows nothing about gets the whole range.
- **Effort applies with one click:** The **Effort** row at the bottom of the picker belongs to the model you are on. Click a level and it applies at once; there is no need to pick the model again. Point at any other model and its own levels appear on its row: one click switches model and level together.
- **The model button shows the effort in use,** for example **Fable 5.2 · High**. A session Iris never set a level for shows none.
- **A calmer model picker:** Type to search and press `Enter` to pick the first match; matches are one list with the provider beside each model. Favorites come first, the provider of the model you are on is already open, and providers the gateway is not signed in to are folded under **Not connected**. `→` and `←` move along the effort levels of the row you are on.
- **The sandbox opens when an agent starts using it:** A sandbox can now list the agent tools that work in it (**Settings → Sandboxes → Edit → Open when an agent uses these tools**). When the agent in the chat on screen starts one of them, the workspace rail opens on the **Sandbox** tab with that sandbox selected and connected. It happens once per reply, so closing the rail while the agent works is respected, and chats you are not looking at never open it.
- **Lists continue in the composer:** Pressing `Shift+Enter` in a list item starts the next item for you: the next number for `1. ` and `1) ` lists, the same bullet for `- `, `* ` and `+ ` lists, and an unchecked box for task items, at the same indentation. `Shift+Enter` on an empty item ends the list. Adding an item in the middle of a numbered list renumbers the items below it, and `Ctrl+Z` takes the whole step back. Nothing changes inside fenced code blocks, and `Enter` still sends.
- **All pill for hosts:** The host pills in the top bar now start with an **All** pill that shows agents and sessions from every host. Exactly one of **All** or a host pill is highlighted; clicking the selected host pill again still returns to **All**.
- **Host selection is remembered:** Iris restores the selected host (or **All**) on the next launch. It falls back to **All** if that host no longer exists or would hide the agent chosen in **New session defaults → Agent shown at startup**.
- **Scrollable agent chips and host pills:** When the agent chips or the host pills do not fit, the row scrolls sideways with the mouse wheel, with small arrow buttons at an edge that hides items, or with a slim scrollbar shown on hover. A fade marks the edge with more items, and the selected chip is brought into view. In a narrow window **All**, **Accounts** and the Settings gear stay in place while the host pills scroll.
- **Hosts in the agent chips:** With **All** selected and several hosts configured, the agent chips are grouped by host with the host's name in front of each group and in each chip's tooltip.

- **Project first on session rows:** When sessions are not grouped by project, the second line of a session row now starts with a small folder icon and the project name, followed by its git branch, then the agent, with the model still on the right. A session with no project shows no folder icon and starts with the agent. Long project and agent names shorten together, so neither hides the other or the model in a narrow sidebar.
- **Project order: Manual or Most recent first:** With sessions grouped by project, the sidebar's view menu (and **Settings → Sidebar**) has a **Project order** choice. **Manual** is the order you arranged by dragging; **Most recent first** puts the project with the most recently updated session on top. Switching to **Most recent first** keeps your manual order and switching back restores it. An existing arrangement starts in **Manual**, so nothing changes on upgrade. **Reset project order** is gone: the automatic order is now a choice instead of something that discarded your arrangement.
- **A steadier project list:** In **Most recent first**, project rows do not move while the pointer is over the sidebar or while you are using it from the keyboard. The new order is applied when you move away, with a brief slide that respects the system's reduced-motion setting.

### Fixed
- Keep session titles stable as replies finish, keep the composer caret visible during list edits, and clear answered approval cards promptly.
- Recover runs after a web connection drops, refresh stale web app windows, and avoid unnecessary gateway restart prompts.
- Restore the frosted background on floating menus in production builds, keep internal worker sessions out of the sidebar, and keep agent filters visible as the session list scrolls.
- **The effort shown is the effort sent:** The level of a session now comes from the same record Iris sends with every message. A fork, or a long session the gateway continued under a new id, used to show **Med** while it was still sent the original level.
- **Dragging a project did nothing with an agent or host selected:** Project rows could only be dragged (or moved with `Alt+Up` / `Alt+Down`) with no agent chip selected, and selecting a host always selects one of its agents, so in those views a drag was silently ignored. Projects can now be moved in every project view; the projects a selection hides keep their place.
- **Short project drags:** A project dropped on the sessions of the project next to it now lands on the other side of that project. Before, the pointer had to pass the middle of the neighbour's header row, so a short drag over an expanded project changed nothing.
- **Agent filter left behind:** Removing the agent you were filtering by, or moving it to a host other than the selected one, now clears the agent filter instead of leaving an empty session list.
- **Host switching keeps a matching agent:** Selecting a host keeps the agent you had selected when that agent is on the host; otherwise the host's first agent is selected, as before.

## [0.2.0] - 2026-12-09

### Fixed
- **Hardened native gateway reconnect, restart, update, and sleep/wake recovery:** Invalidates stale ticket channels automatically when a restarted local gateway moves to a new loopback port (for both WebSocket reconnects and `native-http` calls), shortens the refusal coalesce window for native-capable hosts so recovery succeeds immediately after a gateway `draining`/`update_paused` cycle instead of waiting 30 seconds, auto-reconnects idle windows and clears stale `ETag` caches on disconnect so push events survive gateway restarts, adds wall-clock sleep/wake detection with an immediate bounded liveness probe, and clears session running state reliably on `message.complete` and session errors.

### Changed
- **Strict transport isolation between Native gateway mode and HTTP API (older mode):** Each host now uses one authoritative transport mode — either the native Hermes gateway connection (`Native`) or the explicit legacy HTTP API (`HTTP API — older mode (:8642)`), never mixed on the same host and never silently falling back to `:8642` when a native host is unavailable or refused. Deploy status and local gateway restart health checks also follow the host's configured transport mode, and **Settings → Hosts & gateways** clearly labels **Connection mode** (`Native gateway connection (recommended)` vs `HTTP API — older mode (:8642)`) with actionable guidance if an older gateway lacks native ticket support.

### Added
- **Native Stock Hermes Account Pool Switcher:** Replaces the legacy external account-switcher form with direct support for Hermes's built-in `hermes auth` credential pool via `iris-gateway-bridge` (`/api/iris/auth/pool`, `/priority`, `/reset`, `/label`, `/order`):
  - **Top-bar Accounts menu:** One-click switching across providers with multiple pooled accounts on the active host — zero gateway restart required.
  - **Settings → Accounts:** Drag-to-reorder priority ordering (`⋮⋮`), inline **Rename** (with automatic OAuth JWT email hints for generic labels), **`Use now`** promotion, **Reset cooldowns**, collapsed-by-default **Single-account providers**, and a graceful connected-providers fallback when a host's bridge plugin is older.
- **Commits-ahead-of-release indicator (`+N`):** Main-branch builds now stamp and display `Iris vX.Y.Z+N` in the status bar, version tooltip, and **Settings → About** so you always know both how far ahead of the latest release tag and how far behind `main` you are.
- **Synthetic hero screenshot:** Added a full-window 1440×900 demo screenshot (`docs/images/iris-hero.png`) to `README.md` and release notes.

### Fixed
- **Unified per-host model catalogs:** Connected provider model lists now merge across profiles on the same host (with a quiet auto-refresh if a favorite is missing from a cold fallback catalog), eliminating mismatched model availability between projects on the same gateway.
- **Agent default folder on `+ New`:** Clicking `+ New` while filtered to a specific agent chip now opens in that agent's configured `defaultProject` instead of borrowing the project folder from a different agent's open session.
- **Host switching selects first agent:** Clicking a host pill in the header now defaults to that host's first available agent pill instead of `All`.
- **In-app updater polish:** Automatically syncs `iris-gateway-bridge` and restarts the local gateway whenever an update changes the plugin; keeps the **Update** button in a disabled **`Updating…`** spinner state during background builds; highlights the active **Stable** / **Main** toggle; and hides `unknown` Hermes gateway versions in the status bar.
- **Portaled floating popups:** Portaled the Accounts dropdown and Update dialog to `document.body` (`use:portal`) and strengthened `.iris-float` surface tokens.

## [0.1.1] - 2026-12-09

### Fixed
- **Hardened native gateway reconnect, restart, update, and sleep/wake recovery:** Invalidates stale ticket channels automatically when a restarted local gateway moves to a new loopback port (for both WebSocket reconnects and `native-http` calls), shortens the refusal coalesce window for native-capable hosts so recovery succeeds immediately after a gateway `draining`/`update_paused` cycle instead of waiting 30 seconds, auto-reconnects idle windows and clears stale `ETag` caches on disconnect so push events survive gateway restarts, adds wall-clock sleep/wake detection with an immediate bounded liveness probe, and clears session running state reliably on `message.complete` and session errors.

### Changed
- **Strict transport isolation between Native gateway mode and HTTP API (older mode):** Each host now uses one authoritative transport mode — either the native Hermes gateway connection (`Native`) or the explicit legacy HTTP API (`HTTP API — older mode (:8642)`), never mixed on the same host and never silently falling back to `:8642` when a native host is unavailable or refused. Deploy status and local gateway restart health checks also follow the host's configured transport mode, and **Settings → Hosts & gateways** clearly labels **Connection mode** (`Native gateway connection (recommended)` vs `HTTP API — older mode (:8642)`) with actionable guidance if an older gateway lacks native ticket support.

### Added
- **Automated private-terms guard & Git hooks:** Added `scripts/check_private_terms.py` (hashed local denylist in `.git/private_terms.sha256`, never committed) wired into `.githooks/` (`pre-commit`, `commit-msg`, `pre-push`) to mechanically enforce the product-only repository rule.

### Fixed
- **Hardened native gateway reconnect, restart, update, and sleep/wake recovery:** Invalidates stale ticket channels automatically when a restarted local gateway moves to a new loopback port (for both WebSocket reconnects and `native-http` calls), shortens the refusal coalesce window for native-capable hosts so recovery succeeds immediately after a gateway `draining`/`update_paused` cycle instead of waiting 30 seconds, auto-reconnects idle windows and clears stale `ETag` caches on disconnect so push events survive gateway restarts, adds wall-clock sleep/wake detection with an immediate bounded liveness probe, and clears session running state reliably on `message.complete` and session errors.

### Changed
- **Refreshed repository front door:** Updated `README.md`, GitHub repository description, and topics with a clear, product-forward overview of Iris and its advantages for headless Hermes Agent setups.
- **Sanitized test fixtures:** Replaced placeholder vendor strings in model display unit tests with neutral sample names.

## [0.1.0] - 2026-12-09

Initial public release of **Iris**, a fast, low-memory native desktop workspace for headless **Hermes Agent** gateways (`:8642`) built with **Tauri 2 (Rust)** and **Svelte 5**.

### Highlights

#### Multi-Host, Multi-Agent Workspace
- **Instant switching over HTTP/SSE:** Connect one window to local and remote headless Hermes gateways (`:8642` and `/p/<profile>`) without Electron overhead or per-profile backend processes.
- **Resilient to gateway restarts:** Stateless HTTP/SSE transport reconnects automatically when `/health` returns `200`, with a live status banner and retry controls when a host or agent is offline.
- **Rust-only credential storage:** Gateway bearer tokens are stored in your OS credential manager (Windows Credential Manager, macOS Keychain, or Linux Secret Service) and injected exclusively in Rust — never exposed to the frontend webview or saved in plain text.
- **Single-instance desktop app & deep links:** Enforces a single running instance by default and supports `iris://` deep links to jump directly to a specific session.

#### Session Sidebar & Organization
- **Two-dial sidebar:** Group sessions by **Updated**, **Project**, **Status**, **Agent**, or **None**, and order by **Updated**, **Created**, **Status**, **Name**, **Project**, or **Agent** (with reverse order and comfortable/compact density).
- **Live session status & unread tracking:** Distinct animated status symbols for waiting-for-approval, failed/connection-lost, queued, thinking, using a tool, writing, unread, and archived states (respecting system reduced-motion preferences).
- **Project management:** Add projects via native OS folder picker (local hosts), in-app remote folder browser (remote hosts), drag-and-drop, or manual path entry; drag or keyboard-reorder project groups in the sidebar.
- **Resizable, hideable pane:** Drag-resize the sidebar (`Ctrl+B` to toggle), collapse groups per grouping mode, search across sessions (`Ctrl+K`), pin favorites, and filter archived or bot/cron sessions.

#### Chat Workspace, Streaming & Approvals
- **Durable `/v1/runs` streaming:** Live token streaming, mid-turn steering, stop controls, and full state recovery across session switches and reloads.
- **Readable turn layout:** Content-sized user and assistant bubbles with a quiet gray inline activity stream (tool calls, results, and reasoning) that scrolls inside a bounded 10-row window and folds into a single turn summary when complete, while keeping errors visible.
- **Gateway-wide inline approvals:** Surface and resolve pending tool approvals directly in Iris with full execution-generation payload handling and an inline approval card.
- **Inline media rendering:** Render images, audio, video, and file pills inline for `MEDIA:` directives and local or remote Markdown images, with a full-resolution image preview dialog.
- **Composer attachments & `@` references:** Attach local or remote project files, paste screenshots or long clipboard text as attachments, drag-and-drop files, reference web URLs, and stream large uploads to remote hosts.
- **Instant new sessions:** `Ctrl+N` or **+ New** opens a blank chat immediately with inline Agent, Project Folder, and Model controls, smart project-agent selection, deferred gateway creation until the first message, and automatic cleanup of empty sessions.
- **Automatic session naming:** Generates concise session titles in the background from the first message (with secret-redaction safeguards), configurable naming model, and on-demand **Regenerate title**.
- **Native `/skill` palette & reasoning effort:** Type `/` for per-agent installed skills and quick session actions (`/new`, `/model`, `/fork`, `/stop`, `/title`), and adjust reasoning effort per session (defaulting to Medium).

#### Models, Fallback Chains & Settings
- **Unified model picker & lab logos:** Full-colour provider/lab logos, readable model names, favorite models with custom ordering, and persistent per-session model selection.
- **Global & per-agent model defaults and fallback chains:** Configure default models and ordered fallback lists globally or per agent in **Settings → Agents**, with transparent in-chat notices whenever a host falls back to another model.
- **Comprehensive in-app Settings (`Ctrl+,`):** Live-applied configuration for Appearance (Dusk to Morning Glass theme, frosted-glass transparency levels, 4 chat widths via `Ctrl+Shift+W`, independent chat and sidebar text zoom via `Ctrl`+wheel, activity detail, status bar), Sidebar, Agents, New Session Defaults, Models & Providers (in-app device-code login and API key entry), optional Account Switcher, Keyboard Shortcuts, Hosts & Gateways (with live connection testing), Agents & Projects, and About.
- **Unified Crons & live status bar:** Manage scheduled jobs across all connected hosts (pause, resume, run, edit) and inspect live context usage, prompt-cache expiry, tokens/sec, and clearly separated **Iris** app and **Hermes** gateway versions in the status bar.
- **In-app updater with Stable / Main channel toggle:** Choose **Stable** (tagged releases, default) or **Main** (latest `main` branch commits) in **Settings → About**. When an update is available for your selected channel, a quiet **Update available** button appears in the bottom-right status bar and opens an update dialog showing the target version, what happens next, and whether your local Hermes gateway will need a restart.

#### Optional Companion Plugin (`plugins/iris-gateway-bridge`)
- Ships as a standalone, zero-fork Hermes gateway plugin providing session `cwd`/git metadata persistence, remote folder and project file browsing, streamed remote attachment uploads, inline remote media delivery, live session metrics, fallback chain sync, session title generation, provider sign-in helpers, and gateway-wide approval listing — with graceful degradation whenever the plugin is absent.
