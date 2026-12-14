# Iris technical guide

Iris presents multiple Hermes profiles in one client. It does **not** start a model runtime for each conversation. The Rust process owns host access and local resources; the Svelte UI combines per-agent results. Hermes owns execution, transcripts, skills, approvals and jobs. A session appearing in Iris is not proof that Iris started its run or that Iris and Hermes agree on the working directory.

Start with the [feature map](FEATURE-MAP.md) for change impact, the [user guide](USER-GUIDE.md) for expected interactions and the [changelog](CHANGELOG.md) for release scope. This guide describes the checked-out source, not every tagged installer.

| When changing… | Read next |
| --- | --- |
| Startup, command routing, HTTP, event streams, web hosting | [Transport](docs/transport.md) and [bridge installation and API](plugins/iris-gateway-bridge/README.md) |
| Sidebar, local session state, folder resolution, naming, deep links | [Sessions](docs/sessions.md) |
| Composer, content, tools, approvals, run recovery, telemetry and scheduled jobs | [Conversation](docs/conversation.md) |
| Model choice, profiles, provider access, account pools and fallback policy | [Models](docs/models.md) |
| Artifacts, Files, Changes, terminal, sandbox and native browser | [Workspace](docs/workspace.md) |
| Hosts, storage, settings, shortcuts and update lifecycle | [Configuration](#configuration-and-storage), [interface](#interface-contracts) and [updates](#updates-and-recovery) below |

## Build and run

Run from the checkout root. A working toolchain is Node 24, pnpm 11, Rust 1.96 and Python 3.13 with pytest for the bridge. These are reference versions, not minimums. Use the checked-in lockfiles. Desktop builds also require [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/) including the platform webview and native compiler (MSVC build tools and WebView2 on Windows). For useful live sessions, have a reachable Hermes API and a configured model. No gateway is required for the unit suites.

```sh
pnpm install --frozen-lockfile
pnpm run tauri dev
```

[Tauri configuration](src-tauri/tauri.conf.json) starts Vite on port 1420; [Vite](vite.config.ts) uses a strict port and 1421 for HMR when `TAURI_DEV_HOST` is set. Do not start a second Vite server on that port. `pnpm run dev` alone is for frontend development: it serves the app in [standalone Preview mode](#standalone-preview-mode) and the [fixture pages](#verification), and is not a substitute for the Rust backend.

For a second desktop window, set `IRIS_ALLOW_MULTI_INSTANCE=1` in the test process only. Set `IRIS_CONFIG_PATH` to a new file in a separate directory; on Windows use a separate `WEBVIEW2_USER_DATA_FOLDER` for the app webview, especially with different webview flags. The embedded Browser has its own profile. A different config file alone does **not** isolate OS credentials, the local gateway, OS protocol registration or external accounts. Use disposable host references and a test gateway. Close the test instance when finished.

For a native build use `pnpm run tauri build --no-bundle` for the executable or `pnpm run tauri build` for platform bundles. The CLI runs the frontend build and embeds `dist/`; a bare Cargo build is not equivalent. Standard output is under `src-tauri/target/release/` unless the Cargo target directory was overridden. The Windows installer is under `bundle/nsis/` there. A local build does not publish a release.

### Standalone Preview mode

Open the Vite origin of `pnpm run dev` in a browser and Iris runs on sample data: two hosts, three agents, three projects, sessions with multi-turn transcripts, scheduled jobs, model lists, project files and git changes. A **Preview mode** badge beside the version in the top bar says so. Selecting, renaming, pinning, forking, archiving and creating sessions, sending a message (a scripted reply streams back), editing jobs and changing settings all work against an in-memory copy that a reload restores. No config file, credential or gateway is read or written. Use it to inspect layout and interaction, **not** to judge gateway behavior.

| Piece | Role |
| --- | --- |
| [transport.ts](src/lib/transport.ts) | Asks `GET /api/health` once per page load, before the first command or event listener. Only an answer that shows no API is mounted at the origin selects Preview mode. |
| [preview/backend.ts](src/lib/preview/backend.ts) | Answers commands from memory and emits `iris://run-event`, `iris://config-changed` and `iris://sandboxes-changed` through the same listeners the app uses. Loaded on first use, so a page with a real backend never downloads it. |
| [preview/fixtures.ts](src/lib/preview/fixtures.ts) | The sample data. Invented names and paths only; dated relative to load time. |

Preview mode is never a fallback for a failing backend. The rules, in [docs/transport.md](docs/transport.md#standalone-preview-mode): a JSON answer from `/api/health` means `iris-web`; a 404 or 405 without a JSON body, or a page where JSON belongs, means no API; a 5xx, 401, 403, redirect (never followed), timeout or network failure means something is there, so commands go to the server and their real errors are shown. The decision is made once and holds until the page is reloaded. The desktop app never probes. A command without sample data (terminal, native browser, uploads, provider sign-in) is rejected with a message that starts `Preview mode:` and is logged once to the console as `[Iris preview] no sample data for '<command>'`; when you add a command the UI needs at startup or in a main view, add a handler to `preview/backend.ts`.

To develop the frontend against a live backend instead, start `iris-web` (below) and point the dev server at it with one variable. `/api`, including the `/api/events` stream, is proxied to it and Preview mode stays off:

```sh
VITE_IRIS_API_TARGET=http://127.0.0.1:8765 pnpm run dev
```

In PowerShell: `$env:VITE_IRIS_API_TARGET = 'http://127.0.0.1:8765'; pnpm run dev`. `IRIS_API_TARGET` is read as well, and either can be set in a git-ignored `.env.local`. The proxy carries the server's full authority to anything that can reach the Vite port; keep both on loopback. If the target is down the page shows the proxy's error, not sample data.

### Web server

Build the frontend and server together. **Disable default features**: the [manifest](src-tauri/Cargo.toml) enables both desktop and web by default, but the [web binary](src-tauri/src/bin/iris_web.rs) refuses to serve with desktop enabled. Building help output is not a startup test.

```sh
pnpm run build
cargo build --locked --manifest-path src-tauri/Cargo.toml --no-default-features --features web --bin iris-web
./src-tauri/target/debug/iris-web --bind 127.0.0.1:8765 --dist ./dist --config ./.local/web-test/config.json
```

On Windows the binary has an `.exe` suffix. Open `http://127.0.0.1:8765/` and check `/api/health`. For optimized builds add `--release` and use `release` instead of `debug`. Point `--dist` at the built assets, **not** the checkout or configuration directory. If no usable frontend is resolved the server can be API-only. Keep the listener private. The command router is not a multi-user authorization boundary: restrict access to the entire origin, including events and commands, and use authenticated HTTPS for remote access. All clients of a process share its authority, config and filesystem. See [transport](docs/transport.md) before operating the server.

## Runtime path

1. [Desktop main](src-tauri/src/main.rs) enters [iris_lib](src-tauri/src/lib.rs). The default single-instance handler focuses the existing window and forwards supported deep links. Windows protocol registration is best effort. The desktop builder registers commands, dialogs, shared state, pending links, attachment state, terminals and browser state. The web binary initializes headless state and [Axum routes](src-tauri/src/web_server.rs) instead.
2. [Frontend entry](src/main.ts) mounts [App.svelte](src/App.svelte). The root wires run, reconnection, sandbox, link, configuration and drop listeners, loads the bootstrap snapshot, resolves startup filters and preferences, restores local state and refreshes gateway data. It coordinates view state; components under [src/lib/components](src/lib/components) render it. [Types](src/lib/types.ts) mirror the wire contract, not the entire Hermes database.
3. A UI action calls [IPC](src/lib/ipc.ts) or a domain adapter through [transport](src/lib/transport.ts). Desktop invokes a Tauri command; web uses the explicit HTTP dispatcher. Each host resolves to one authoritative `HostTransportMode` ([config.rs](src-tauri/src/config.rs)): `Native` for local hosts (unless explicitly switched to `HTTP API — older mode (:8642)` in Settings) or `LegacyHttpApi` for remote hosts and explicitly legacy local hosts — never both on the same host and never silently falling back from native to `:8642`. For `LegacyHttpApi` hosts, Rust resolves agent → host → optional `/p/<profile>` and adds credentials before calling the [gateway client](src-tauri/src/gateway.rs). For `Native` hosts, Iris runs as a full native gateway client over one shared [session connection](docs/transport.md#session-connection-gateways-on-this-computer) per host ([session_link.rs](src-tauri/src/session_link.rs), [ticket_client.rs](src-tauri/src/session_link/ticket_client.rs), [native_gateway.rs](src-tauri/src/native_gateway.rs), [gateway_contract.rs](src-tauri/src/gateway_contract.rs)), carrying turns, session mutations, transcripts, metrics, models, skills, crons, provider auth, deploy/restart health checks, and push events with zero `:8642` traffic. Never conflate identical session IDs on different agents. A combined response can contain useful rows **and** per-host errors.
4. A streamed run is separate from a saved conversation. Merge incremental events with stored history; do not resend the prompt because an event stream broke. A browser also has a shared connection to Iris distinct from the upstream gateway stream. Reconcile after reconnect, including when another client started the work. The [optional plugin](plugins/iris-gateway-bridge/README.md) augments Hermes rather than replacing its normal routes.

## Configuration and storage

[config.rs](src-tauri/src/config.rs) resolves `IRIS_CONFIG_PATH` or `ProjectDirs::from("dev", "iris", "Iris")` plus `config.json`. The web CLI can supply an explicit file. Use **Settings → About → Configuration file** for the actual path; do not infer it from a platform shortcut. A missing file initializes a `Local Gateway` at `http://127.0.0.1:8642` and `Primary` on the root profile. A bad existing file is not a cue to erase it. Stop concurrent writers, preserve the directory, correct the JSON and check read/write access.

Minimal isolated configuration with no gateway traffic:

```json
{"version":1,"hosts":[],"agents":[],"projects":[]}
```

| Field | Contract and ownership |
| --- | --- |
| `hosts` | `id`, `name`, `baseUrl`, `secretRef`; optional `hermesHome`, `gatewayRestartCommand`, `gatewayRestartTimeoutSecs` for local operation, and `sessionConnection` (`api` to keep a local gateway's conversations on the HTTP API; absent means automatic). Supply a gateway root, not a profile route. |
| `agents` | `id`, `hostId`, `name`, `color`, optional `profile` and `defaultProject` (folder path). Blank profile means root. A host/profile pair must be unique. |
| `projects` | `id`, `name`, `path`, optional `defaultAgentId`. A project is a named path, not a repo clone, host grant or guarantee of remote access. |
| `sandboxes` | Configured viewer URLs, names, display modes, optional descriptions and tool triggers. Do not put credentials in URLs. |
| `ui` | Grouping, order and direction, project order, agent chip order (`agentOrder`, agent ids only), smart folders, favorites, new-session defaults, startup agent, host filter, folder starting directories, collapsed groups, layout, per-region text sizes, activity, timestamps, transparency, status bar and channel. |
| `agentSettings` | Global model and fallback policy plus per-host/agent overrides. Migration moves the legacy new-session model into an unset global default. A missing chain and an explicit empty chain have different meanings. |

[Workspace commands](src-tauri/src/workspace_settings.rs) validate a candidate under the config write lock, save before replacing live state and notify clients via `iris://config-changed`. Local UI validation in [workspace.ts](src/lib/settings/workspace.ts) is for feedback, not a replacement for backend checks. Names are trimmed and limited to 60 characters. Gateway addresses require HTTP(S), a host and no embedded user info, query or fragment. Profiles allow up to 64 ASCII letters, digits, dots, hyphens and underscores. Local profile suggestions come from the Hermes home; no suggestions is not proof a remote profile is missing.

Renaming retains IDs. Changing a project path updates dependent defaults; removal can clear or reassign them. Moving agents between hosts must not duplicate a profile. Changing an Iris roster entry does not migrate data on the gateway. Saves use a sibling temporary file and rename, with unknown-field preservation and explicit handling for cleared fields. The lock is process-local: do not share a writable config between independent Iris processes. A concurrent manual edit to a known field can be lost.

[Secrets](src-tauri/src/secrets.rs): desktop resolves references in the OS keyring under `dev.iris.desktop`; headless uses **unencrypted** `secrets.json` next to the config, and attempts to set mode `0600` on Unix. Restrict the containing directory as well; the permissions change is best effort. Either can resolve `env:VARIABLE` from the process environment; those references cannot be set or cleared through the UI. A token typed into a form is transient input to Rust, not part of the returned workspace snapshot. For web, protect it in transit too. Keep the configuration directory, local state, downloads, browser profile, notes and attachments private. Backing up `config.json` does not back up the desktop keyring or gateway transcripts.

The same directory scopes [session state](src-tauri/src/local_state.rs), [seen markers](src-tauri/src/session_seen.rs), folder associations, [model choices](src-tauri/src/session_models.rs), and the local startup metadata cache ([native_gateway.rs](src-tauri/src/native_gateway.rs)). The primary files are `session-state.json`, `session-seen.json`, `session-folders.json`, `session-models.json`, and `session-cache.json` (metadata only, zero secrets). The [sessions guide](docs/sessions.md) explains precedence. Local display grouping and actual run directories can differ; test both. On web, “local” refers to the server, not the device viewing it.

## Interface contracts

[Inline media](docs/conversation.md#inline-media-in-replies) belongs to the mounted reply. A refreshed session summary can reach the same keyed reply repeatedly. Rebuilding a video even from a cached URL resets playback and starts metadata sizing again, so the renderer retains unchanged players. Fullscreen uses the same player and browser controls. Run the [chat media check](src/dev/check_chat_media.py) against the dev server with Python Playwright, Chromium and FFmpeg to verify playback, keyboard focus and scroll across refreshes.

### Audio and video streaming

`resolve_inline_media` checks the agent, host, path and canonical extension. Images still use bounded data URLs and documents return metadata. For audio and video, [the registry](src-tauri/src/media_stream.rs) returns a random UUIDv4 capability as `streamUrl`. Desktop starts a loopback listener on first use at `http://127.0.0.1:<ephemeral-port>/media/{token}`. Web clients receive a relative `/api/media/{token}` on the server origin. Treat these URLs as temporary secrets and keep them out of logs.

Each grant binds the agent, host, profile URL, credential reference and opened local file or versioned bridge path. The process holds up to 256 grants for one hour each. Expiry, oldest-entry eviction and a detected host or agent binding change revoke subsequent requests. An active response can finish. Reconnection clears cached stream URLs without replacing mounted players. **Retry** resolves a fresh URL after playback fails.

Both routes use one Axum handler. GET without Range streams a 200. One byte range (closed, open-ended or suffix) returns 206 with the exact length and inclusive Content-Range. Invalid and multiple ranges return 416 with `bytes */size`. Local reads seek on the validated handle in chunks of at most 64 KiB. The authenticated bridge metadata request (`GET /api/iris/media?path=…&meta=1`) supplies the canonical name, MIME, size and `rangeVersion`. Without a version Iris explains how to update the bridge. Rust sends the version and a normalized byte range with the host bearer credential, even for a full downstream request. Only a 206 matching the expected range, length and MIME is streamed. Dropping the downstream body drops the upstream stream.

The [workspace rail](docs/workspace.md#geometry) reserves 288 CSS pixels for chat in addition to the visible sidebar width. Resizing the window or toggling the sidebar adjusts the displayed rail width without rewriting the saved preference.

[Settings registry](src/lib/settings/sections.ts) orders sections and supplies titles, summaries and components. [SettingsView](src/lib/settings/SettingsView.svelte) uses stable IDs, falls back to the first section and supports wrapping arrow navigation. Keep roster editing distinct from model policy. Add a preference to Rust serialization/defaults, [frontend types](src/lib/types.ts), bootstrap parsing, save/clear handling and the relevant control. Test absent, old, invalid and cleared values; check that unrelated settings survive.

`ChatLinks.svelte` intercepts desktop Markdown web links before default navigation and registers their right-click menu (**Open in Browser pane**, **Open in external browser**, **Copy link**). It sends external links to `browser_open_external` and passes a one-shot pane URL through the rail context to `BrowserTab` (tab `web`, not Sandbox). The tab consumes the URL after opening; closing or switching tabs cancels pending navigation.

[Shortcuts](src/lib/shortcuts.ts) holds scoped chords and built-in text behavior, shared with the reference screen. Unspecified modifiers are not checked. Keep focus-sensitive handling in the owning view; test menus, text fields, dialogs and the terminal before adding a global chord. [Confirmation dialogs](src/lib/confirmDialog.svelte.ts) are in-app, not blocking browser dialogs. [Menu keys](src/lib/menuKeys.ts) and [overflow rows](src/lib/overflowRow.ts) handle focus, placement and constrained space.

**Right-click menu.** The window has one context menu: [contextMenu.svelte.ts](src/lib/contextMenu.svelte.ts) holds the registry and the single delegated `contextmenu` / `keydown` listener (installed from [main.ts](src/main.ts)), and [ContextMenuHost.svelte](src/lib/components/ContextMenuHost.svelte) renders the one `.iris-float` menu under `<body>`: placed at the pointer, flipped and clamped inside the window, closed by `Esc`, a press outside, scrolling, a resize, the window losing focus and after a choice. An area declares its items in one of two ways and never touches the core:

```ts
// Anything a selector can name. Returns the function that removes the area.
registerMenuArea({
  id: 'files.row',
  selector: '[data-file-row]',
  label: 'File actions',          // accessible name of the menu
  exclusive: true,                // stop here: do not add the items of enclosing areas
  desktopOnly: true,              // the browser client keeps the browser's own menu here
  items: ({ element, target, selection, viaKeyboard }) => [
    { id: 'open', label: 'Open', icon: 'eye', shortcut: 'Enter', run: () => open(element) },
    canRename && { id: 'rename', label: 'Rename', run: rename },
    { id: 'move', label: 'Move to', submenu: folders.map(folderItem) },   // one level
    { separator: true },
    { id: 'delete', label: 'Delete', destructive: true, run: confirmThenDelete },
  ],
});
```

```svelte
<!-- An element whose items depend on the data it shows. -->
<div use:menuTarget={{ label: 'Session actions', exclusive: true, items: () => sessionMenu(session) }}>
```

On a right-click the listener walks from the target to the root. On each element it asks the bound `menuTarget` first, then the matching areas by `priority`, and joins the non-empty sections with separators, the innermost first, until an `exclusive` one. Falsy entries, items without `run` and stray separators are dropped, destructive items are moved to the end under a separator, and an empty result shows no menu. An item's `run` is called after the menu has closed and the focus is back where it was, so it can open a dialog or use the selection; a destructive item reuses the area's own confirmation. A `disabled` item is rendered with `aria-disabled="true"`, never the native `disabled` attribute: the arrow keys, type-ahead and the pointer all move the highlight onto it (so Enter never falls through to the row highlighted before), choosing it does nothing and leaves the menu open, and its `title` is also its accessible description (`aria-describedby`), so the reason is not for the pointer alone. An area with no place of its own to report a failure (a refused clipboard write) calls `reportMenuProblem(message)`: the host shows the message as a `role="alert"` note where the menu was, for `MENU_PROBLEM_MS`, until a press or until another menu opens. `openContextMenu({ x, y, items, label, viaKeyboard })` shows the same menu from a button (the row's **Session actions**). `Shift+F10` and the context-menu key open the menu of the focused element. The menu takes the focus, except when the opener is a text field: then the focus stays in the field (its caret, selection and blur handlers are undisturbed) and the menu takes the keys through a window listener.

In the desktop app the listener cancels every `contextmenu` event it sees, with or without items, so the webview's own menu (Back, Refresh, Save as, Print) never appears. A development build (`import.meta.env.DEV`) leaves `Shift`+right-click to the webview, for **Inspect**. In the browser client an area marked `desktopOnly` and a place without items keep the browser's menu. A handler that calls `preventDefault` on `contextmenu` first (a pane with a menu of its own) is left alone. The Browser tab is a separate native webview and the Sandbox an iframe; neither is reached by the listener. The item sets live in [contextMenus/](src/lib/contextMenus): `editable.ts` (text fields, selected text), `chat.ts` (message, selection, code block, picture, attachment, composer; wired in `ChatWorkspace.svelte`), `sidebar.ts` (session row, agent chip, project header; wired in `SessionSidebar.svelte`), `files.ts` (Files tab rows), `terminal.ts` (a shell and its sub-tab), `rightRail.ts` (the tabs of the rail), `statusBar.ts` and `subagents.ts` (pills in the chat, rows of the agent pane and of the Agents tab; `SubagentRow` takes the menu as its `menu` prop), and the link area in `ChatLinks.svelte`. Each module is a pure function from what is under the pointer to a `MenuEntry[]`, bound with `use:menuTarget` by the component that owns the handlers; [areas.test.ts](src/lib/contextMenus/areas.test.ts) covers the item sets and [menuTestKit.ts](src/lib/contextMenus/menuTestKit.ts) drives the menu in component tests. They call the handlers the buttons already use. Copying writes through `navigator.clipboard`; pasting reads through the Rust `attachments_read_clipboard` command ([clipboard.ts](src/lib/contextMenus/clipboard.ts)), so the webview is never granted clipboard read access.

Three small channels carry an item's action to a pane that is not the one clicked:

- **A rail tab's own items.** A tab body is imported lazily, so the tab strip cannot call it. The body registers what its header offers with `provideRailTabActions(tab, () => ({ reload, extra }))` in [rightRail.ts](src/lib/contextMenus/rightRail.ts) from an `$effect` (the returned function is the cleanup), and `RightRailFrame.svelte` reads it when the menu opens. **Close tab** removes a background tab from the frame's `visited` list, which unmounts its body; the tab in view gets **Close workspace rail** instead.
- **Requests to a rail tab.** [railRequests.svelte.ts](src/lib/railRequests.svelte.ts) holds a one-shot request (`showFolderInFiles(path)`, `sendToTerminal(text)`); the asker leaves it and opens the rail on the tab, and the body takes it once it is mounted. Text for the terminal goes through `terminalInputText` and xterm's `paste`, so it honours bracketed paste and never ends in a line break; several lines are sent to a shell that has not enabled bracketed paste (`term.modes.bracketedPasteMode`) only after a confirmation, because such a shell runs every line but the last. With no shell that takes input, the Terminal tab starts one for the text, once: if that shell fails to start or has ended, the request is dropped. [settingsFocus.svelte.ts](src/lib/settings/settingsFocus.svelte.ts) does the same for **Change folder…**, which opens the project's editor in Settings.
- **Requests to a sub-agent's detail view.** `subagentInspection.request(id, 'steer' | 'stop')` selects the worker and leaves a command that `SubagentStreamPane.svelte` takes once it is open on that worker: it focuses the steer field or calls the same stop handler as the button. The pills, the agent pane's rows and the Agents tab's rows all build the menu with `chatSubagentMenu`. The items are gated like the buttons: on the roster's `supported` flag, and **Steer…** also on the worker's `acceptingSteer`. **Compare…** is left out when the roster holds fewer than two workers.

**Save as file…** uses [saveFile.ts](src/lib/saveFile.ts): the desktop app calls the Rust `save_text_file` command ([save_file.rs](src-tauri/src/save_file.rs)), which opens the system save dialog, sanitises the suggested name and writes the file itself (16 MB limit), so the webview is given no file-system write access; the browser client downloads a Blob. The status bar items a user hides are saved as `ui.statusBarHiddenItems` with the other interface preferences (`parseHiddenStatusItems` drops unknown ids, including `context`, which was an item of the bar before the ring moved to the composer).

In the terminal the menu is bound to the shell's panel. xterm keeps its own selection, copy and paste keys; the menu's **Copy** reads `term.getSelection()`, **Paste** reads the clipboard in Rust and calls `term.paste`, and while the menu is open the keys go to it through the window listener rather than to the shell.

[Model tints](src/lib/modelTint.ts) give a surface that stands for one model (a pill, a row, a pane) that model's colour: `modelTint(model)` resolves the lab's tint, or the Iris accent when the lab has none, as references to the `--model-tint-<id>-*` tokens in [Dusk](src/theme/dusk.css), and `modelTintStyle` writes them as `--model-tint-bg`, `-edge`, `-ink`, `-halo`, `-glow` and `-mark`. [ModelLogo.svelte](src/lib/components/ModelLogo.svelte) draws a model's logo with no backing shape and, while `working`, an orbiting ring and glow in that tint; the motion is CSS only and stops under reduced motion. Details are in [models](docs/models.md#model-tints-and-the-borderless-logo). The composer and sent user messages share the `@model:` pill. [composerMentions.ts](src/lib/composerMentions.ts) maps draft offsets to the inline editor so model routing still receives the original text. In both places, `splitModelMentions` in [modelMentions.ts](src/lib/modelMentions.ts) splits the text, knowing the same targets the composer offers (`knownMentionTargets`: named routes and custom-provider models included), and [ModelMentionPill.svelte](src/lib/components/ModelMentionPill.svelte) draws each mention as a static tinted pill that is selected as one unit, while the typed token stays the text that is selected and copied ([conversation](docs/conversation.md#sub-agents)).

**Sub-agents** are shown on four surfaces that share one piece of state, with a compare view over them ([conversation](docs/conversation.md#sub-agents) has the contracts):

| Surface | Component | Role |
| --- | --- | --- |
| Draft and sent `@model:` pills | [ModelMentionPill.svelte](src/lib/components/ModelMentionPill.svelte) | Static tinted pill for each recognised mention while composing and after sending. |
| [Sub-agent pills](docs/conversation.md#sub-agent-pills) | [SubagentActivityGroup.svelte](src/lib/components/SubagentActivityGroup.svelte) | One pill per worker under the turn that delegated it. |
| [Agent pane](docs/conversation.md#agent-pane) | [AgentWorkingPane.svelte](src/lib/components/AgentWorkingPane.svelte) | Floating list of the chat's latest run of workers, earlier runs behind a group, with Compare, an edge tick and a height handle. |
| [Compare view](docs/conversation.md#compare-view) | [SubagentCompareModal.svelte](src/lib/components/SubagentCompareModal.svelte) | Modal with one model-tinted column per worker: final answers or paged transcripts, status pills, figures and Copy. |
| [Stream pane](docs/conversation.md#sub-agent-stream-pane) | [SubagentStreamPane.svelte](src/lib/components/SubagentStreamPane.svelte) | The inspected worker as a small chat: task, reasoning, tool calls, output, Steer and Stop. |

[The inspected sub-agent](src/lib/subagentInspection.svelte.ts) is that state: the id of the worker being inspected in the chat on screen. Pills, agent pane rows and the rows of the rail's Agents tab toggle and mark it, and the stream pane is open exactly while it names a worker; any later surface reads and writes the same state rather than keeping its own selection. It is bound to the open chat and never saved, and the right rail has no part in it. Text that names a worker or previews its work goes through `cleanSubagentText` in [subagentView.ts](src/lib/subagentView.ts), and elapsed timers share [one tick](src/lib/secondTick.svelte.ts) that runs only while something is running. [SubagentStage.svelte](src/lib/components/SubagentStage.svelte) mounts both panes over the chat stage in `ChatWorkspace.svelte`, outside the right rail, and lays them out from the stage's measured width (`layoutSubagentStage` in [subagentStream.ts](src/lib/subagentStream.ts)): the agent pane glides left beside an open stream pane, tucks to its tick when the stage is too narrow for both, and the transcript leaves the stream pane its room. The stream pane reads one worker's transcript, only while it is open, paced by the roster's own updates; it holds no connection and no timer of its own, so it recovers from a gateway restart with the roster.

[SubagentStage](src/lib/components/SubagentStage.svelte) mounts [BackgroundTasksWorkingPane](src/lib/components/BackgroundTasksWorkingPane.svelte) once per chat. Both floating lists use [WorkingPane](src/lib/components/WorkingPane.svelte) for the frame, tick, chevron and resize handle. When both render, a centred column caps each at half the available height. Both receive the shift and temporary tuck from `layoutSubagentStage`. The task pane remembers dismissed host/task keys per chat in local storage. New keys reopen the list. Output and commands are never stored there.

The floating list reads the open session with `includeExited` on mount, focus, idle session updates and turn boundaries. Reads are serialized and repeat every five seconds during a turn, active delegation or running/paused task. The list supplies `lastOutputLine`. Only an expanded output viewer follows the output cursor. The rail keeps its independent scope and shares the row, viewer and [task controls](src/lib/backgroundTaskControls.svelte.ts). To check stacking, enable **Background tasks** on the [pills fixture](dev-checks/subagent-pills.html) and open a worker with **Narrow stage** selected.

**Background tasks** are the commands an agent left running in the background (a dev server, a test run, a build); [conversation](docs/conversation.md#background-tasks) has the contracts. The path has three layers, and each one answers "not supported" as data instead of failing:

| Layer | Where | Role |
| --- | --- | --- |
| Gateway plugin | [background_processes.py](plugins/iris-gateway-bridge/background_processes.py) | `plugin-rpc-v1` methods `background_processes_list`, `background_process_log` and `background_process_control` over the Hermes process registry, scoped to the calling profile ([contract](plugins/iris-gateway-bridge/README.md#background-processes)). |
| Rust backend | [background_tasks.rs](src-tauri/src/background_tasks.rs) | Commands `list_background_tasks`, `list_all_background_tasks`, `get_background_task_output` and `control_background_task` (also web routes). Calls the plugin over the host's session connection, attaches the owning agent, host and profile to every task, and merges the answers of all agents for the aggregated list. |
| Interface | [BackgroundTasksPanel.svelte](src/lib/components/BackgroundTasksPanel.svelte), [backgroundTasks.ts](src/lib/backgroundTasks.ts) | A section of the rail's Agents tab with the **This chat** / **All profiles** scope, rows, the in-place output view, **Pause** / **Resume** and **Stop** (through `confirmDialog`). |

A source that cannot serve tasks reports `supported: false` with a `reason` (`legacy_http_api`, `bridge_missing`, `process_registry_unavailable`, `connecting`, `gateway_unavailable`), and the panel turns it into a notice; nothing in this path throws because a plugin or Hermes feature is absent. The panel polls only while it is on screen and holds a running or paused task (5 seconds for the list, 2 seconds for an open output view) and holds the shared one-second clock under the same condition, so an idle rail costs nothing. Pause and resume exist only where the plugin can suspend the process tree (`canPause` / `canResume`); the interface never offers a control the task does not advertise. [The restart guard](src/lib/gatewayRestartGuard.svelte.ts) asks before Iris restarts a gateway that still has running tasks (see [Updates and recovery](#updates-and-recovery)).

[Chat width](src/lib/chatWidth.ts) sets `--iris-chat-max-width` on [ChatArea](src/lib/components/ChatArea.svelte) for the transcript (40rem, 48rem, 94rem or 110rem). The composer keeps a separate 48rem cap so switching modes leaves the input in place. Both columns center in the space left by panels and shrink to fit. [The scroller](src/app.css) reserves matching scrollbar gutters on both edges so platform scrollbar widths cannot shift its center.

[Text zoom](src/lib/textZoom.ts) scales the last targeted region through `--iris-text-scale`, not webview page zoom. Wheel accumulation, scroll anchoring, 70–200% bounds, 10-point steps, delayed save and a transient indicator prevent layout jumps and repeated disk writes. [App styles](src/app.css), [Dusk](src/theme/dusk.css) and [glass surfaces](src/theme/glass.css) govern contrast and overlays; increased contrast or reduced transparency overrides the saved glass choice. Keep popup surfaces out of ancestors that clip them or change their backdrop. [Status bar](src/lib/statusBar.ts) compacts and hides segments as space shrinks; absent metrics are not zeros. Its session items include the message count of the open session (`messages`, hideable like the others). The top bar holds the view tabs, the labelled host group and, at the right end, Accounts and Settings; the workspace rail toggle is not there but at the right end of the single-row chat header ([conversation](docs/conversation.md#composer), [workspace](docs/workspace.md)). The [context ring](src/lib/components/ContextRing.svelte) beside the composer's Send button shows the share of the model's context window in use from the same session state ([contextUsage.ts](src/lib/contextUsage.ts) holds its thresholds and text; [conversation](docs/conversation.md#session-metrics) has the contract): it starts no request and no timer, and its popover is an `.iris-float` under `<body>`.

## Updates and recovery

[Build stamps](src-tauri/build.rs) capture build time, revision, tag distance and separate UI, Rust and plugin revisions. `unstamped` is an unknown build, not proof of currency. [Updater](src-tauri/src/updater.rs) checks on startup, on a five-minute UI timer and on request. Both the status bar's **Update available** and **About → Update** ([AboutSection.svelte](src/lib/settings/sections/AboutSection.svelte)) open [the shared update dialog](src/lib/components/UpdateDialog.svelte) so the user reviews the target version, steps, active runs and gateway warning before applying. The backend apply path checks again before running.

- **Stable** defaults to tagged versions. The release API can yield a Windows installer, a checkout rebuild or an external link. With a checkout, failed release lookup can fall back to the highest available semantic version tag. A Git-based Stable update checks out the tag, leaving a detached HEAD.
- **Main** fetches `origin/main` and tags during both checks and update preparation, even when the branch has not moved. A failed fetch can leave a cached ref. Updating to a different commit requires a clean checkout, switches to `main` if needed and pulls fast-forward only. Without a checkout, comparing a remote commit does not make the standalone app able to rebuild. Private release access may differ from Git access.
- **Version distance** uses [the package's release tag](src-tauri/src/build_git.rs) (`v` plus `CARGO_PKG_VERSION`). Cargo watches loose tags and packed refs in the common Git directory. If the tag is missing or unreachable from `HEAD`, the build leaves the distance empty. Zero means an exact release. The status bar and About also suppress counts from older builds that name a different tag.
- [Deploy manager](src-tauri/src/deploy.rs) distinguishes a development UI reload, a newer on-disk executable, a rebuild and a gateway restart. A desktop rebuild runs the Tauri no-bundle build and relaunches with a parent PID wait. Windows can move a running binary aside and restore it on build failure. A web rebuild refreshes the frontend and web binary and exits successfully; an external supervisor must restart it even on **successful** exit. A refresh of the browser alone cannot replace the server.
- Plugin drift compares top-level non-hidden source files against installed bytes. An absent plugin is not normally an update unless an explicit Hermes home allows installation. The first loopback host is the local restart target. A plugin-only Main update can sync and restart that gateway instead of rebuilding; a combined update can request a restart before the rebuild. Check gateway health independently: rebuild success does not prove restart success. Remote gateways need their own plugin management.
- [Bridge sync](src-tauri/src/deploy.rs) always updates the root plugin files because drift detection always checks them. It skips disabled named profiles and leaves a disabled root configuration untouched. Sync edits only existing `config.yaml` files, where it sets `delegation.backend` to `iris_models` when missing, empty or null. This exposes `target_model` and `reasoning_effort` on `delegate_task`. Settings → Agents writes an explicit backend through `PUT /api/delegation/backend`. Sync preserves that choice, including `default`, and any custom backend.
- A restart uses the configured local command or the default command in `deploy.rs`. Treat the command and configuration as trusted executable input. The default budget is 300 seconds; settings accept 30–3600. Iris tracks command progress and health separately. A slow startup can outlive the budget; the app keeps checking and does not kill the command. [Banner](src/lib/components/DeployBanner.svelte) checks visible status at 15-second idle, 2-second busy or 5-second extended-start intervals. A degraded service or authorization failure alone is not a reason to restart.
- A gateway restart takes the gateway's record of its background tasks with it: a task may be ended, or keep running with its earlier output unreadable. Before the banner's restart and before an update from a checkout that restarts the gateway, `confirmGatewayRestart` ([gatewayRestartGuard.svelte.ts](src/lib/gatewayRestartGuard.svelte.ts)) lists the tasks still running on that host and offers **Cancel**, **Stop tasks and continue** and **Continue without stopping**. With no running task, or when the list cannot be read within 4 seconds (an older plugin, a gateway that is down), the restart proceeds without a question, so the guard never blocks recovering an unhealthy gateway. Any new place that restarts a gateway from the interface should call the guard first.

### Diagnose before changing state

| Symptom | Check |
| --- | --- |
| Host fails or lists no sessions | Test the base URL, then the token, profile and filters. `/health` confirms reachability, `/health/detailed` checks authorization; older gateways can fall back to `/api/sessions?limit=1`. An edited address can be tested with the saved token: only use a trusted destination. |
| Only some features fail | Compare the active profile and bridge routes, not just the gateway version. Check the local/remote split and whether the web dispatcher exposes the command. |
| Display stalls or a reply seems missing | Confirm server health and events, then inspect stored session history. Do not submit twice. Check event buffering, idle timeouts and browser suspension. |
| Version seems wrong | Compare the app stamp, running binary, checkout, selected channel, served assets and separate Hermes version. Inspect build errors before retrying; do not reset a dirty checkout. |
| Settings disappear | Check the active config path and OS account, file permissions, migration and other writers. Check secret availability separately. |

## Verification

```sh
pnpm run check
pnpm run test
pnpm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features --features web --lib --bin iris-web
python -m pytest plugins/iris-gateway-bridge/tests
python scripts/gen_gateway_contract.py --check
python scripts/check_private_terms.py
```

Use a Python environment with pytest. Inspect skipped or ignored tests: link creation can require OS rights, and live gateway and model-turn probes are not ordinary unit tests. Do not enable those against real accounts as part of routine verification. The targeted web command avoids compiling the [desktop keyring example](src-tauri/examples/set_secret.rs), which imports a desktop-only type. Default and web-only Rust results overlap. The [private-terms check](scripts/check_private_terms.py) needs a populated local denylist or `IRIS_PRIVATE_TERMS_FILE`; without one it exits successfully without scanning.

Vitest uses [the shared setup](src/testSetup.ts) and browser resolution under test. [transport.test.ts](src/lib/transport.test.ts) holds the Preview mode contract (entered without a backend, never on a server error, never in the desktop app) and [preview/backend.test.ts](src/lib/preview/backend.test.ts) the sample backend's behavior. Component tests use jsdom; they cannot prove webview behavior, native dialogs, shell integration or real geometry. Under `pnpm run dev`, the root page is the whole app in [Preview mode](#standalone-preview-mode); the following [development pages](dev-checks) on the same origin each exercise one component with sample data. Neither is an authenticated end-to-end session.

| Page | Inspect |
| --- | --- |
| [Chat width](dev-checks/chat-width.html) | Use **Run check** to verify centering, bubble alignment and overflow at all four widths with different panel sizes. Resize, wrap and paste into a short composer to check the active line and transcript position. [Caret check](src/dev/check_composer_caret.py) requires Python Playwright and Chromium. |
| [Activity](dev-checks/activity-stream.html) | Running and stored turns, following, long tool output, keyboard access and errors. **Play fenced blocks** exercises [scrollable reply blocks](docs/conversation.md#reply-markdown) during streaming and after reload. [Fence check](src/dev/check_chat_fences.py) verifies sizing, scrolling, selection and copying in Chromium with Python Playwright. The first message shows `@model:` mention pills next to an unknown mention left as text; select and copy it to check the typed text comes back. [Pill check](src/dev/check_mention_pills.py) does that in Chromium (pointer selection, clipboard, accessibility tree) and requires Python Playwright. |
| [Session status](dev-checks/session-status.html) | Row states, density, labels and contrast. |
| [Settings](dev-checks/settings-sections.html) | Defaults and shortcuts; try `?missing=1` and `?agents=1` for stale choices. |
| [Model picker](dev-checks/model-picker.html) | Search, favorites, provider groups, each model's effort levels, keyboard; `?default=1`, `?favorites=0` and `?list=error` for the other states. |
| [Model logos](dev-checks/model-logos.html) | Provider versus model identity, fallback marks, [asset rules](src/assets/lab-icons/README.md), and the borderless logo with its working halo in every [model tint](docs/models.md#model-tints-and-the-borderless-logo). |
| [Sub-agent pills and panes](dev-checks/subagent-pills.html) | Working, mixed and returned workers in every tint, failed and stopped states, the inspected ring shared by two rows, wrapping in a narrow column and the legacy-host note. The agent pane over the same workers: opening on the latest run, staying open after completion, remembering a manual dismissal across reloads, the edge tick and its pulsing dot, the header count, collapse, Compare, a pill pulling a tucked pane out, growing to fit its rows and the resize handle on its bottom edge. **Earlier runs (agent pane)** adds two finished older runs, for the **Earlier in this chat** group and its run headings. The stream pane: opening from a pill or a row, the agent pane gliding left, swapping, both ways to close, an opened tool call, the live log, Steer and Stop on a running worker, the agent pane tucking on a narrow stage, and the note when the gateway stops answering. **Long run** gives every worker a long paged transcript and a new step every two seconds: the folded line of older steps, **Show earlier steps**, the pane following its end, and **Jump to latest** after scrolling up. |
| [Sub-agent compare view](dev-checks/subagent-compare.html) | The compare view over a busy invented chat: the glass surface, tinted column headings, status pills in every state, figures, Copy and its disabled state, the picker, the tabs and focus from the keyboard. `?workers=2` to `?workers=6` sets the roster and `&view=transcript` opens on transcripts. |
| [Glass](dev-checks/glass-surfaces.html) | Dialogs, menus, light backdrops and opaque accessibility overrides. |
| [Status](dev-checks/status-bar.html) | Missing metrics, countdowns, update state and narrow widths. Below the bar, the composer's context ring in every state: not known, each colour threshold, above the limit, estimated, and a turn served by another model; hover, focus and click each one. |

For a change, follow each affected [feature](FEATURE-MAP.md) through UI, command, persistence and recovery. Add contracts to both the native handler list and web dispatcher or surface an explicit limitation. Check old and missing bridge behavior. Use isolated test data for a live round trip; record what actually ran outside tracked product docs. Review relative links and anchors, inspect the full diff, and submit a focused branch through a pull request. Do not fold an update, release or deployment into verification.
