# Workspace Rail

The workspace rail is the resizable pane on the right of the chat. It holds seven tabs: Environment, Artifacts, Files, Terminal, Sandbox, Changes and Agents. `visibleRightRailTabs` leaves out Terminal in a browser, and Sandbox until one is set up. It also supports splitting into at most two independent panes side by side (`Ctrl+\` or the header Split button) and maximizing over the center chat column while keeping the left sidebar visible. This guide covers the rail frame, how `App.svelte` feeds it, every tab body, the backend commands and bridge plugin routes behind them, their tests and their limits. Global shortcuts, the Settings view as a whole and the project-wide build and test commands are described in [TECHNICAL-GUIDE.md](../TECHNICAL-GUIDE.md).

## Overview

| Tab | Id | Body | Backend |
|---|---|---|---|
| Environment | `environment` | [`EnvironmentTab.svelte`](../src/lib/components/EnvironmentTab.svelte) | Combines host health, project docs (`openInArtifacts`), session metrics (`ContextUsageDetail.svelte`), skills, the session's changed files ([`sessionChangesFeed.svelte.ts`](../src/lib/sessionChangesFeed.svelte.ts)), open artifacts, `list_background_tasks`, and [`SandboxInvite.svelte`](../src/lib/components/SandboxInvite.svelte) (when no sandbox is configured) |
| Artifacts | `artifacts` | [`ArtifactViewerTab.svelte`](../src/lib/components/ArtifactViewerTab.svelte) | `preview_workspace_file`, `open_page_in_browser`, `download_workspace_file` ([`workspace_files.rs`](../src-tauri/src/workspace_files.rs)) |
| Files | `files` | [`FileExplorerTab.svelte`](../src/lib/components/FileExplorerTab.svelte) | `list_workspace_dir`, `workspace_git_status`, `open_workspace_folder`, `search_project_files` |
| Terminal | `terminal` | [`TerminalTab.svelte`](../src/lib/components/TerminalTab.svelte) | `terminal_*` ([`terminal.rs`](../src-tauri/src/terminal.rs)) |
| Sandbox | `browser` | [`SandboxBrowserTab.svelte`](../src/lib/components/SandboxBrowserTab.svelte) | `sandboxes_*` ([`sandboxes.rs`](../src-tauri/src/sandboxes.rs)) |
| Changes | `changes` | [`ChangesTab.svelte`](../src/lib/components/ChangesTab.svelte) | `get_session_changes`, `get_session_change_diff`, `get_project_note`, `save_project_note` |
| Agents | `agents` | [`AgentsTab.svelte`](../src/lib/components/AgentsTab.svelte) | Worker inspection and [background tasks](conversation.md#background-tasks) |

The Sandbox tab's id is `browser`. Saved configs depend on these ids, so do not rename them, and do not use `web` again: it was the id of a built-in browser that versions up to 0.4.1 had, and a config that still names it opens on `artifacts` ([Data of the former Browser tab](#data-of-the-former-browser-tab)).

Settings has one page that belongs to the rail: **Sandboxes** ([`SandboxesSection.svelte`](../src/lib/settings/SandboxesSection.svelte), section id `sandboxes`). It reads and writes through its own commands and does not use the shared section props.

## Rules every tab keeps

- **Tab bodies load on demand.** While `open` is false, `RightRailFrame` renders and imports nothing. A tab body is a dynamic import in [`rightRailTabs.ts`](../src/lib/rightRailTabs.ts) and is loaded the first time its tab is on screen. Never import a body statically from anywhere: that would put it, and everything it imports (xterm, highlight.js languages, Mermaid), in the start-up bundle.
- **A body stays mounted until the rail closes.** It mounts the first time its tab is shown, stays mounted but hidden while another tab is shown, and unmounts when the rail closes. This lets a terminal or a sandbox frame survive a tab switch. A body must stop its background work while its `active` prop is false. The one exception is a tab listed in the frame's `unloadedTabs` prop: its body is unmounted as soon as its tab is not the one shown. `App.svelte` lists the Sandbox tab there while the session on screen does not use the Sandbox ([Open per chat session](#open-per-chat-session)). **Close tab** in a background tab's right-click menu unmounts that one body in the same way; it mounts afresh the next time its tab is shown.
- **Visibility-driven reads, bounded polling.** Files and Changes use visibility, explicit refresh and change events, not continuous polling. Changes also reads at the end of a turn and on file-mutating tool completion. Agents polls the background task list every 5 s and selected task output every 2 s while active. Sandbox reachability checks run only while that tab is on screen and the document is visible.
- **One entry point for files on screen.** Anything that wants a file or a diff in the Artifacts tab calls `openInArtifacts` ([Artifacts tab](#artifacts-tab)). Do not mount the viewer or switch the rail's tab yourself.
- **Every refused or failed read is an answer with a status, not an error.** Preview, listing, changes and diff commands return a `status` field. The tab renders it as a sentence with **Try again** where retrying can help. An `Err` is reserved for an agent that no longer exists, and in the IPC wrappers for a missing backend.
- **Credentials stay out of the webview.** Remote reads go through Rust, which attaches the host's bearer token. Files that usually hold secrets are refused by the same rules on every route ([Path safety](#path-safety-shared-by-artifacts-files-and-changes)).

## Saved preferences: per device or shared

The saved interface state is the `ui` section of the config file. Since one Iris can be open in the desktop window and in several browsers at once, every key is either **shared** (it belongs to the person, and every device shows the same value) or **device** (it describes how one screen is arranged). [`uiPreferences.ts`](../src/lib/uiPreferences.ts) is the one place that decides: `UI_KEY_SCOPE` lists every key, and the type checker refuses a key of `UiPreferences` that is not in it.

| Scope | Keys |
|---|---|
| **Device**: this screen's arrangement | `sidebarCollapsed`, `sidebarWidth`, `rightRailOpen`, `rightRailTab`, `rightRailWidth`, `rightRailSplit`, `rightRailSecondaryTab`, `environmentHiddenSections`, `chatTextSize`, `sidebarTextSize`, `appTextSize`, `density`, `chatWidth`, `statusBarVisible`, `statusBarHiddenItems`, `theme`, `menuTransparency`, `mutedAlerts` |
| **Shared**: the person's workspace | `smartFolders`, `groupBy`, `orderBy`, `orderDirection`, `projectOrder`, `projectOrderMode`, `agentOrder`, `hiddenProjects`, `collapsedGroups`, `favoriteModels`, `newSessionDefaults`, `savedRequests`, `projectPins`, `showNewChatIdeas`, `folderStartDirs`, `hostFilter`, `startupAgentId`, `activityDetail`, `showMessageTimestamps`, `showMessageUsage`, `usageSource`, `updateChannel`, `autoResumeAfterRestart` |

The rail's maximised state and the sandbox sessions are not saved at all.

| Client | Device keys | Shared keys |
|---|---|---|
| Desktop window | Read from and saved to the config file, as before. | Read from and saved to the config file. |
| Browser client (`iris-web`, Phone & web) | Kept in the browser's own storage (`localStorage`, key `iris.deviceLayout`) and never sent. Until the device has saved an arrangement of its own, it starts from the config file's values, except that the workspace rail starts closed (on a phone an open rail covers the whole screen). | Read from the config file. A save sends only the shared keys this device changed, so a page that was asleep does not write old values back. |
| Preview mode | In memory, like everything else there. | In memory. |

How it is wired:

- `App.svelte` knows nothing of the split. It hands `connectUi` two functions: `applyUi`, which sets only the keys it is given, and `currentUi`, which returns the whole state. The connection applies the starting values (`start`), re-reads shared ones (`refresh`), saves (`save`) and follows other devices by itself.
- A browser client compares against the shared values as the app held them when they last matched the server, so arranging the screen sends nothing at all, and the defaults the app fills in for unset keys are not written back.
- The backend does not know the split either. `save_ui_preferences(ui, by)` lays the keys it is sent over the stored section (`UiPreferences::patched`); a key that is not sent keeps its value. It writes and announces only when something changed.
- A change is announced to every client as `iris://ui-changed` with `{ ui, by }`: the whole section and the id the saving page gave. A page ignores its own save and takes the **shared** keys from anyone else's; device keys in the event are dropped on every client, the desktop window included. `save_new_session_defaults` announces the same way. `iris://config-changed` and a reconnected event stream also re-read the shared keys only.
- A browser whose storage is blocked or unreadable starts from the config file each time and keeps its arrangement until the page is closed.

Tests: [`uiPreferences.test.ts`](../src/lib/uiPreferences.test.ts) holds the key list against the fields of the Rust struct, so a key added on either side fails until it is classified, and covers what each kind of client sends, stores and takes from an event. `config.rs` and `web_server.rs` cover the patch and the event.

## Rail frame

Source: [`rightRail.ts`](../src/lib/rightRail.ts) (plain TypeScript, tests in [`rightRail.test.ts`](../src/lib/rightRail.test.ts)), [`RightRailFrame.svelte`](../src/lib/components/RightRailFrame.svelte) (tests in [`rightRailFrame.svelte.test.ts`](../src/lib/components/rightRailFrame.svelte.test.ts)), [`RightRailIcon.svelte`](../src/lib/components/RightRailIcon.svelte).

### Geometry

| Constant | Value | Meaning |
|---|---|---|
| `RIGHT_RAIL_DEFAULT_WIDTH` | 420 | Default and **Normal** width (px). |
| `RIGHT_RAIL_MIN_WIDTH` / `RIGHT_RAIL_CHAT_WIDTH` | 320 / 480 | Minimum rail width and preferred minimum chat width in CSS pixels. |
| `RIGHT_RAIL_KEYBOARD_STEP` | 16 | Pixels per arrow-key press on the handle. |
| `RIGHT_RAIL_WIDE_FRACTION` | 0.5 | **Wide** is half the window. |
| `RIGHT_RAIL_LABELS_MIN_WIDTH` | 568 | From this width every tab is named. Narrower, at most the open one is. |

- **The width shown is the saved width clamped to the window.** `clampRightRailWidth(width, viewportWidth, reservedWidth)` subtracts the visible sidebar width and 480 px of chat from the window width. At 2560 px the maximum is 1760 px with a 320 px sidebar and 2080 px with the sidebar hidden. A small window does not rewrite the saved value.
- **Handle** (`iris-resize-handle-left`, 7 px, on the left edge, `role="separator"`). Dragging uses pointer capture, applies at most one width change per animation frame, and saves once on release. A lost capture also saves. Double-click and `Enter` restore 420. `←` widens and `→` narrows, because the handle is on the left. `Home` goes to the minimum and `End` to the largest width this window allows. `Esc` during a drag cancels it without saving.
- **Presets.** One button toggles between Normal and Wide. `nextRightRailPreset` offers Wide unless the rail is already as wide as Wide can get in this window. A preset is saved as `rightRailWidth` like any other width. A tab body can show the same control through its `rail` prop (`{ wide, toggleWide }`, or `null` in overlay or maximized mode); the Sandbox tab does.
- **Split panes (`Ctrl+\` / Split button).** Splits the right rail into at most **2** independent side-by-side panes (`RIGHT_RAIL_MAX_PANES = 2`), each with its own tab strip, active tab and **×** close button (**Close left pane** / **Close right pane**, plus **Close pane** in each pane's active tab right-click menu). Split state (`rightRailSplit`) and secondary tab (`rightRailSecondaryTab`) persist in `ui` preferences. Closing the right pane (via its **×**, the Split toggle, `Ctrl+\`, or its tab menu) keeps the left pane mounted and unmounts secondary pane bodies immediately; closing the left pane promotes the right pane's existing mounted tab instance(s) in place without restarting them (preserving live terminals and sandboxes), remembers the closed tab as `rightRailSecondaryTab`, and unmounts the closed left pane's bodies immediately. With a single pane open, **×** closes the workspace rail (the rail toggle button, `Ctrl+Shift+R`, and **Close workspace rail** in a tab's context menu close the whole rail at any time). When split, opening a file in Artifacts (`openInArtifacts`, e.g., from Instructions, Memory, Changed in this chat or Outputs in the Environment tab) automatically targets pane 2 unless pane 1 is already Artifacts.
- **Maximize.** The header Maximize button expands the right rail (`flex-1`) over the center chat column while keeping the left session sidebar visible; clicking Restore or closing the rail returns to the saved width cleanly without losing chat state.
- **Environment tab & Context/Usage drill-down.** `EnvironmentTab.svelte` shows gateway connection status, active project folder, one-click `AGENTS.md`/`CLAUDE.md` Instructions and `MEMORY.md`/`USER.md` Memory links, Connectors & MCP summary, Context & Usage summary row, [pinned documents](#pins), Skills Used, Changed in this chat (the rows and totals of **This session** in the Changes tab, from the same feed; section id `modifiedFiles`), Outputs, and Background Tasks. The **Customize Sections (`⋮`)** checklist popover persists hidden section IDs as `ui.environmentHiddenSections`. Clicking **Context & Usage** (or the composer context ring popover action, or a message's Usage pill) swaps the pane into `ContextUsageDetail.svelte`, showing the session stats grid, an **Export session** JSON action (`readWholeTranscript` in `sessionTranscript.ts` reads every page from the newest back to the first; a page that fails or cannot be followed saves nothing), and **Raw messages** collapsed by default (zero fetch/render cost until expanded).
- **Offering a sandbox.** With none configured the Sandbox tab is in the strip only while it is open (`showSandboxTab` is false), and [`SandboxInvite.svelte`](../src/lib/components/SandboxInvite.svelte) says in words what it is for: as a section of Environment (id `sandbox`, hideable with **Customize sections**) and under the empty Artifacts tab. Its button opens the Sandbox tab, which then shows the setup. `App.svelte` sets `offerSandbox` only once the list has been read and is empty, so the card never flashes for someone who has one.
- **Tab strip.** `role="tablist"`. `←` and `→` wrap around, and `Home` and `End` jump to the ends. Only the selected tab is in the tab order. Below `RIGHT_RAIL_LABELS_MIN_WIDTH` only the open tab can have a name, and only while every tab still fits: `watchTabName` measures the strip, so nothing has to change when a tab, a font or a header button does. A tab shown as an icon has its name as tooltip and `aria-label`. Tabs never shrink or truncate: if a label is added or renamed, raise the threshold.
- **Overlay mode** (`viewport.compact`: a window narrower than 768 px or shorter than 500 px, see [`compactViewport.svelte.ts`](../src/lib/compactViewport.svelte.ts)). The rail becomes `iris-float absolute inset-0` over the workspace row, under the Settings view, and the main pane behind it is `invisible` so nothing floating in the chat shows through. It has no handle and no preset button. Every tab shows its name; the strip scrolls sideways and brings the open tab into view. The saved width applies again when the window grows.
- **Body loading states.** While a body loads, its panel shows **Loading…**. A failed import shows **This tab could not be loaded** with **Try again**. A tab id with no registered body shows its `emptyText` and "Not available in this version yet." Every current tab has a body.

### Placement and persistence

- `App.svelte` mounts `RightRailFrame` as a flex sibling of `<main>` inside the workspace row, above the status bar and inside the wrapper that goes `inert` while Settings is open. The frame is `shrink-0` with a pixel width, and the main pane keeps `min-w-0 flex-1`, so the chat measures its column from its own box.
- `App.svelte` owns `railState` (a `RailState` from [`sandboxSessions.ts`](../src/lib/sandboxSessions.ts)) and `rightRailWidth`. `railState.open` and `railState.tab` are the window-wide pair, written with the rest of `ui` as `rightRailOpen` and `rightRailTab` (`currentUi()`); `railState.sandboxUses` holds the sessions that have the Sandbox tab open and is not saved. What the frame gets is `shownRightRail = shownRail(railState, railKey)`, where `railKey` is the key of `railSession` (or `NO_SESSION_KEY`). The state changes only through `setRightRailOpen(open, tab?)`, which applies `setRail` for the session on screen and persists only when the window-wide pair changed, and `handleRightRailWidthChange`. `setRightRailOpen(true, …)` does nothing before the bootstrap has loaded.
- Loading uses `parseRightRailOpen` (open only when the file says `true`), `parseRightRailWidth` (bounded by the minimum and config’s unsigned 32-bit range) and `parseRightRailTab` (an unknown id becomes `artifacts`), then `initialRailState`: the window-wide rail is never open on the Sandbox tab, so a file saved with `rightRailTab: "browser"` starts with the rail closed, and the first `setRightRailOpen(true)` opens the Sandbox for the session on screen. Because a saved open rail is restored at launch, the saved tab's body starts at launch too. For the Terminal tab that means one fresh shell.
- Entry points: the rail toggle ([`RailToggleButton.svelte`](../src/lib/components/RailToggleButton.svelte): `aria-pressed`, tooltip with the shortcut, marked `data-rail-toggle`), the `app.toggleRightRail` shortcut (registry in [`shortcuts.ts`](../src/lib/shortcuts.ts)), the rail's × button (focus returns to the element marked `data-rail-toggle`), `openInArtifacts`, and the agent sandbox trigger ([Sandbox tab](#sandbox-tab)).
- Exactly one toggle is mounted, at the top right of the main pane next to the edge the rail opens from, never in the top bar: `ChatWorkspace.svelte` and `CronsWorkspace.svelte` render it as the last item of their header when given `railOpen` and `onToggleRail`, and `App.svelte` pins one to the same corner of the view with no session open. The rail applies in all three (Terminal and Sandbox need no session). The chat header is outside the chat stage, so the floating work pane and stream pane cannot cover the toggle.

### Tight windows

The rail gives way first, down to its 320 px minimum. If the sidebar, 480 px of chat and that minimum still do not fit (`sidebarFitsBesideRail`), the sidebar leaves its place while the rail is open: `sidebarIsDrawer` in `App.svelte` turns it into the [slide-over drawer](sessions.md#sidebar-layout) of a compact window. This is derived from the window, the sidebar width and the rail, and nothing is saved, so the sidebar is back once the rail closes or the window grows. A maximized rail leaves no chat to protect and keeps the sidebar.

From 800 px up the chat then has its 480 px. Between 768 and 799 px it has 448 to 479 px, in which an approval and its buttons still fit, so the rail stays beside it. Below that the window is compact and the full overlay takes over.

## Tab context and App wiring

Every body receives `RightRailTabProps`: `active`, `context` (`RightRailContext`) and `rail`.

`RightRailContext`, built in `App.svelte`:

| Field | Source | Used by |
|---|---|---|
| `session` | `railSession`: the selected session while the **sessions** view is on screen, otherwise `null` (for example, with Schedules open) | all tabs |
| `sessionIsLocal` | `isLocalBaseUrl` of the session's host (`127.0.0.1`, `localhost`, `::1`), the same rule as `deploy::is_local_base_url` | Terminal, Files |
| `project` | `scratchpadProject(session, config.projects)` | Changes scratchpad |
| `projectRoot` | `path` of the configured project whose name matches `session.projectName` (case-insensitive) | Files |
| `projectPins` | `{ project, pins, agents, onChange }`: `requestProject(session, …)` and its pins from `ui.projectPins`; `null` for a chat without a project | Artifacts, Environment |
| `insertIntoComposer` | appends a block to the session's draft with `appendBlockToDraft` and focuses the composer. Absent with no session. | Terminal |
| `attachToChat` | sets `railAttachments = { key, files, seq }`, which `ChatWorkspace` adds through `attachProjectEntries`, the same path as the project file picker. A request for a session that is no longer on screen is dropped. Absent with no session. | Files |
| `openSettings(sectionId)` | opens Settings on a section | Sandbox, Agents (Background tasks) |
| `sandboxSelection` | `{ selectedId, onSelect }` from `railState` for the session on screen ([Open per chat session](#open-per-chat-session)) | Sandbox |
| `activeRun` | `activeRuns[railKey] ?? null` for the open session | Changes (live tool extraction & refresh on completed file mutations) |
| `sessionHistoryFiles` | Lightweight `SessionTouchedFile[]` extracted in `App.svelte` when `ChatWorkspace` loads or prepends persisted messages (Changes backfills older pages within its 20-page budget) | Changes, Agents (reuses already-fetched transcript with zero extra `getSessionMessages` round trip) |

To give a tab more context, extend the interface and the `context` object in `App.svelte`. The frame's markup does not change.

Artifacts wiring: `App.svelte` calls `registerArtifactRail(() => openRailTabSmart('artifacts'))` once, and calls `setArtifactSession({ sessionKey, agentId, cwd })` whenever the session on screen changes. That second call sets the defaults `openInArtifacts` uses for agent, base folder and shelf.

Sandbox wiring: see [Opening for an agent](#opening-for-an-agent).

## Artifacts tab

A read-only reader, beside the chat, for files on an agent's host and for text the caller already has (diffs).

### Entry point

```ts
import { openInArtifacts } from './artifacts';

openInArtifacts({ path: 'docs/guide.md' });                       // agent, base, shelf from the session on screen
openInArtifacts({ path: '/workspace/demo-app/report.pdf', agentId: 'agent-alpha', base: null });
openInArtifacts({ title: 'app.ts (diff)', text: unifiedDiff, formatHint: 'diff', id: 'diff\n…' });
```

The function returns `false` when the request names nothing that can be shown: an empty path, a non-file scheme, or a file with no agent to read it through. Otherwise it puts the item on the session's shelf, selects it and opens the rail on Artifacts. A text item is never drawn as an image or PDF; an unknown hint falls back to plain text. Opening the same `id` again replaces the text.

### State ([`artifacts.ts`](../src/lib/artifacts.ts), tests in [`artifacts.test.ts`](../src/lib/artifacts.test.ts))

- **Small and always loaded.** `App.svelte`, `markdown.ts`, `ReplyMarkdown.svelte`, the Files tab and the Changes tab import it, so it holds no viewer code.
- **Format** (`detectArtifactFormat`) comes from the file name. Whole names (`Dockerfile`, `Makefile`, `LICENSE`, `.gitignore`…) come first, then the extension. Kinds are `markdown`, `html`, `image` (svg, png, jpg/jpeg, webp, gif, bmp, avif, ico), `pdf`, `code` (with a highlight.js language and a badge label), and `unsupported` (archives, executables, office documents, audio, video, fonts, `psd`, `sqlite`/`db`, `tif`/`tiff`, `heic`). An unknown extension is `code` with `known: false`: it is tried as plain text, and the backend refuses it if it is not text. `isArtifactPreviewable` is true only for known, supported formats.
- **Shelf.** `shelfOpen`, `shelfSelect` and `shelfClose` are pure functions. Reopening an item keeps its place and selects it. Beyond `ARTIFACT_SHELF_LIMIT` (12), the oldest other item is dropped. Closing the shown item selects the next item, or the previous one if it was last.
- **Identity.** A file item's id is agent plus `artifactIdentityPath(path, base)`. That is the path joined to its base, with `file://` decoded, one kind of slash, `.` and `..` resolved, and a Windows drive path lower-cased. A relative link, an absolute path and a `../` path to the same file therefore share one pill. The same path on two agents is two items.
- **One shelf per session**, keyed `<agentId>:<sessionId>`, held in memory only, for at most `ARTIFACT_SESSION_LIMIT` (24) sessions in least-recently-used order. File items hold names and paths rather than fetched bytes, while caller-supplied text items (such as diffs) retain their text on the shelf. Shelves are gone when Iris quits.
- **Store.** `artifacts` follows the Svelte store contract.
- **Wording.** `describePreviewProblem` maps a status to a title, detail and retry flag. `artifactDetails` builds the line under the name, for example `Markdown · 12.4 KB`.

### Links in the chat

Source: [`markdown.ts`](../src/lib/markdown.ts), [`ReplyMarkdown.svelte`](../src/lib/components/ReplyMarkdown.svelte).

- The renderer puts `data-artifact-path` on a selectable inline span with an empty keyboard button. Clicks on the label, its nested Markdown and the button resolve to the same span. Paths without a viewer, including folder destinations and inline paths with spaces, can carry `data-reveal-path` for the message menu. Both attributes hold encoded destinations so a label can differ from its target.
- **A link** qualifies (`artifactLinkTarget`) when its target is a path, absolute or relative, in a previewable format. **Inline code** qualifies (`artifactPathFromCode`) when it also has no spaces or shell punctuation, is at most 400 characters, and is absolute, has a folder in front or is a file name alone (`config.json`). A name without an extension counts only for `Dockerfile`, `Makefile` and `LICENSE`, and names that are usually code or a product do not count (`console.log`, `response.json`, `Node.js`). Word, Excel and PowerPoint files qualify as inline code too: the tab has no viewer for them and offers to save the file or show its folder. A trailing `:12`, `:12:3` or `#L10` is dropped. Fenced code is never linked. Inline code inside a link is never linked either (`linkDepth`): the outer link decides the destination.
- A click calls `openInArtifacts({ agentId, path })`. A relative path is resolved against the **session's working folder (`cwd`)**. There is no fallback to the project folder: with no `cwd`, a relative path is refused as invalid.
- **A file name without a folder** is read in the base folder first. When it is not there, `findByName` in the viewer searches the session's working folder with `search_project_files`, the search of the project file picker, which leaves out dependency folders, build output and hidden files. One file of that name takes the place of the item on the shelf; several are offered as a list (at most 8, the least deep first); none reads **File not found** with the folder that was searched. When the folder cannot be searched (a host without the bridge plugin) or is too large to be searched to the end, the ordinary message stands. The result goes to the chat the name was clicked in, also when another one is open by then (`replaceArtifactFile`).
- For **Reveal in file manager**, [the chat menu](../src/lib/contextMenus/chat.ts) shares the [Files menu item](../src/lib/contextMenus/files.ts) and desktop command. It captures the session agent, host and working folder at menu time. If the working folder is absent, only an unambiguous project name supplies a base. A missing base disables relative targets. The host must match the agent and run locally.
- Rust rechecks the configured agent and host before resolving a chat path. `selection_target` uses `resolve_local_target`, canonicalizes the result and checks for network paths and for names that hold secrets (`names_secret`). A settings file of Hermes can be revealed, because only its place is shown, but it cannot be read. Only existing regular files and directories qualify. Explorer uses `/select,`, Finder uses `open -R` and other desktops open the parent with `xdg-open`. A filesystem root opens directly. Resolution and launch errors go to the composer.
- A `MEDIA:` file chip opens in Artifacts when its format is previewable, on any host. Otherwise it opens in the operating system's app, which works only for local, allow-listed document types.
- Inside a Markdown artifact the same buttons work, with the document's own folder as the base.

### Viewer ([`ArtifactViewerTab.svelte`](../src/lib/components/ArtifactViewerTab.svelte), [`artifactRender.ts`](../src/lib/artifactRender.ts), [`artifactPreviewWindow.ts`](../src/lib/artifactPreviewWindow.ts))

- **Load order.** The body is imported on first show. `artifactRender.ts` (extra highlight.js languages, object URLs, Mermaid glue) is imported only by the viewer. Mermaid itself is imported the first time a document with a `mermaid` block is shown.
- **Only the shown file's content is held.** It is read when its pill is shown while the tab is `active`, and dropped with its object URL when another pill is shown or the body unmounts. Switching rail tabs does not re-read the file. **Reload**, or opening the file again from the chat, does. A load token drops answers for a pill that is no longer shown.
- **Header.** Name (full path as tooltip) and details line. **Preview / Source** for HTML. **Fit / 100%** for images, with natural pixel size added to the details. A language badge for code. **Copy** for any item with text. **Reload** for file items only; a diff has no Reload, and the Changes row is clicked again instead. The [ways out of the viewer](#opening-or-saving-a-file-outside-iris) are icon buttons at the end. In a narrow rail the controls wrap below the name.
- **Markdown** goes through `renderMarkdown` (GFM, highlight.js, DOMPurify) with caching off. Documents at or below 64 KB render whole in one pass. Larger documents render progressively from block-aligned slices (~36 KB initially, ~48 KB per step, never splitting inside fenced code blocks, tables or lists) while carrying forward top-level reference link definitions (`[id]: url`) so links resolve in every chunk. More loads automatically on scroll or via **Show more** / **Show entire file**; `Ctrl/Cmd+F`, `F3`, `beforeprint`, an in-document `#anchor` jump to an unloaded heading, or an active comment beyond the loaded slice flushes the full document synchronously. Afterwards `renderMermaidBlocks` draws each `mermaid` block at Mermaid's `strict` security level. A block that cannot be drawn keeps its source and gets a note. Mermaid needs literal colours, so `mermaidThemeVariables` reads them from the live theme tokens, and an open document is drawn again when the theme changes. Up to 24 pictures referenced by local path are read through the same preview command and swapped in as object URLs. A diagram that would load a file or whose styles reach beyond the drawing (`diagramReachesOut`) also keeps its source, with a note. Pictures from the web wait for a click, as in a reply.
- **HTML** is shown in `<iframe sandbox="allow-scripts" srcdoc referrerpolicy="no-referrer">`. Without `allow-same-origin` the page gets an origin of its own: it cannot reach the app's DOM, storage or IPC, open windows, or navigate the top window. **Never add `allow-same-origin`, `allow-top-navigation` or `allow-popups` to this frame**; any one of them gives an agent-written page a way out. To recheck after a WebView or Tauri upgrade, open a page whose script calls `window.parent.__TAURI_INTERNALS__`, `fetch('ipc://localhost/…')`, `window.top.location = …`, `window.open(…)` and `localStorage`, and confirm each one fails and no command runs. Because the page is passed as `srcdoc`, addresses relative to the file do not resolve.
- **The source of a large page is shortened.** A page may be 25 MB, most of it pictures and fonts as base64, and laying that out as text would freeze the window. Above `MAX_SOURCE_CHARS` (2 MB, the size other text files are read up to) `highlightSource` replaces each run of 1024 or more base64 characters with a note of its size, which keeps the markup, the line numbers and usually the colours. What is still over 2 MB is cut, and says so in its last line. The details line says "shortened". The preview and **Copy** always have the whole page.
- **Images and PDF** arrive base64-encoded and are shown through a `Blob` object URL. Images use `<img>`, so an SVG's scripts never run, on a checkered backdrop. PDFs use an `<iframe>` that the WebView's own PDF viewer takes over. That frame has no sandbox and its object URL has Iris's own origin, so **it is only ever given a file the backend read as `application/pdf`**. A file that is named like a PDF but was read as another type (`report.pdf#x.svg`, a symlink to an SVG) gets the `unsupported` state. An image that fails to decode becomes the error state "This picture could not be displayed."
- **Code** is highlighted with line numbers in a separate sticky column. Files at or below 500 lines render whole in one pass; larger files render 400 lines at a time (`highlightSourceSlice`) with exact line-number continuity, loading more on scroll or via **Show next … lines** / **Show entire file** and flushing synchronously on `Ctrl/Cmd+F`, `F3`, `beforeprint`, or a comment beyond the loaded range. Copy and Download always use the full original text. Above `MAX_HIGHLIGHT_CHARS` (400 000 characters per rendered slice), or for an unknown language, it is shown without colours, and the details line says "shown without colours" when a language was expected.
- **Styling** is in `glass.css` (`iris-artifact-*`) and uses theme tokens only. The HTML frame uses the system colour `Canvas` under `color-scheme: light`, so a page without its own background is not drawn on the dark pane.

### Comments

A person can comment on selected words of a Markdown, text or code file and on lines of a change, and add the comments to the message being written. HTML, images, PDFs and a shortened source take none, and neither does a tab without a chat (`insertIntoComposer` missing).

| Piece | Role |
|---|---|
| [`fileComments.ts`](../src/lib/fileComments.ts) | Anchors, `contentVersion`, finding commented words again (`locateText`) and the message (`commentsMessage`) |
| [`fileCommentStore.svelte.ts`](../src/lib/fileCommentStore.svelte.ts) | Open comments by session and artifact id, unfinished text included. In memory only, and separate from the shelf, so closing a pill or the rail loses nothing. `moveComments` follows a session to a new key |
| [`TextComments.svelte`](../src/lib/components/TextComments.svelte), [`commentAnchors.ts`](../src/lib/commentAnchors.ts) | Selection, highlights and placement in documents and sources |
| [`DiffView.svelte`](../src/lib/components/DiffView.svelte), [`diffLines.ts`](../src/lib/diffLines.ts), [`diffWindow.ts`](../src/lib/diffWindow.ts) | A change with the file's line numbers; large diffs (> 120 rows) window the mounted rows around the scroll position, and lines over 4,096 characters truncate display until expanded |

- **Rendered text is HTML that Svelte does not own.** `TextComments` renders the comments itself and moves them into the document, and wraps the words in `<mark>`. Every layout first takes both out again (`clearCommentMarks`), and the document element is keyed on its content, so changed content always starts clean. Copy buttons, media and diagrams are left out of the text that offsets count, because they change after rendering.
- **Line numbers of a source** are one block beside the code. They get gaps as high as the comments, reported by `onGaps`.
- **Before adding, the file is read again**, a change through the `reread` that the Changes tab hands over with it (`change` in `openInArtifacts`). A newer text is shown and nothing is added; a file that is gone or cannot be read is named once. The next click adds the comments, and the message says that the file changed. A comment is outdated when its `version` is not that of the text on screen; saving it again renews it, unless its words are gone.
- **Only a diff handed over as text gets the line view**, and only when it is the change of one file. A `.diff` file, several files, a combined diff or one without changed lines keeps the source view. What the hidden header says beyond the name (new, deleted, renamed) is in the details line.

### Pins

**Pin** in the header keeps the file on screen in the Environment tab of every chat of the project ([`projectPins.ts`](../src/lib/projectPins.ts)).

- **What is stored.** `ui.projectPins`, shared by every device: the project's folder, the file's full path, the agent it is read through (and its name, for when that agent is removed) and the time. Never content. A row that cannot be read is skipped.
- **Which project.** `requestProject` and `belongsToProject` of [`savedRequests.ts`](../src/lib/savedRequests.ts), so pins and saved requests always agree. A file is pinned once per project and host, whichever agent opened it. Text handed over by a tab (a diff) has no path and no **Pin**.
- **A project that gets another folder** takes its pins along, and rewrites the paths of those inside the old folder (`update_project` in [`workspace_settings.rs`](../src-tauri/src/workspace_settings.rs)).
- **Files that are gone.** While its card is shown, Environment lists each pinned file's folder once with `list_workspace_dir` (`findGonePins`): when shown, on **Refresh** and when the pins change, with no timer. Only a folder that was read in full, or that is itself missing, marks a file as gone. A host that is off, has no plugin or refuses the folder marks nothing. The entry is removed only by the user.

### Opening or saving a file outside Iris

A file that is on screen, or that is `too_large` or `unsupported`, can be taken out of the viewer. Other error states offer nothing: there is no file to open, or Iris refuses it. The buttons are in the header, and in the middle of the pane in an error state (`fileActions` in the viewer, `artifactFileActions` in [`artifactsIpc.ts`](../src/lib/artifactsIpc.ts)).

| Where the file is | Desktop app | Browser client |
|---|---|---|
| The computer Iris runs on | **Open in browser** (web pages only) and **Reveal in folder** | **Download** |
| Another host | **Download** | **Download** |

- **Only the user's own choice runs them:** these buttons, and for **Open in browser** also [the right-click menu](#right-click-on-a-web-page). `open_page_in_browser` is separate from `open_local_media`, which serves the file chips of a chat and keeps refusing web pages (`SAFE_OPENABLE_DOC_EXTS`). Do not call it from a click on a link or a chip: a page opened in the browser runs outside the viewer's sandbox.
- **Open in browser** (`open_page_in_browser`) takes `.html` and `.htm` files of a local host, judged on the canonical path, and hands the path to the platform's default handler. It is a desktop command; `iris-web` answers 501.
- **Reveal in folder** is `open_workspace_folder` with a `selectHostId`, as in the [chat menu](#links-in-the-chat).
- **Download** (`download_workspace_file(agentId, path, base?)` → `{ url, name }`) offers a file of any format and size. The files a preview refuses are refused here too, and the file is streamed from the handle that was checked. The address is a one-hour grant of the [media registry](../TECHNICAL-GUIDE.md#audio-and-video-streaming) that streams the file from disk or through the plugin. It is always sent as an `application/octet-stream` attachment, so a page is never rendered on Iris's own origin. An empty file is refused.
- `startDownload` in [`saveFile.ts`](../src/lib/saveFile.ts) starts it: a link with `download` in a browser, a hidden frame in the desktop app. There the address is on another origin than the interface, and a link to an answer that is not a download would replace the interface. The desktop app then reports it like [any other download](conversation.md#inline-media-in-replies).
- A failure is shown in a line under the header until another file is shown.

### Right-click on a web page

`webPageMenuItems` in [`contextMenus/files.ts`](../src/lib/contextMenus/files.ts) gives an `.html` or `.htm` file **Open in Artifacts** and **Open in browser**, from `{ agentId, path, base, local }`. It is empty for any other file and in a browser client, which has only the first of the two.

| Where | How it is added |
|---|---|
| A path in a reply; the chip of a `MEDIA:` file; a file the user sent by path | `contextMenus/chat.ts` (`linkedPathItems`, `chat.attachment`). On a chip they replace **Open**. Text that travelled inside the message has no path, so it has only its preview. |
| A row of **Files** | `fileEntryMenuItems` adds the browser item to the row's own **Open in Artifacts** |
| A row of **Changes**; a changed file, output or pin in **Environment** | `use:menuTarget={webPageMenu(…)}`. A deleted file has no menu. |

- **Open in browser** is dimmed, with the reason, for a file on another computer and for a relative path without a folder. For a pin of another agent the rail does not know the host, so the item stays on and `open_page_in_browser` refuses a remote one.
- A refusal or failure is shown where the menu was (`reportMenuProblem`).

### Reading a file (`preview_workspace_file`)

`preview_workspace_file(agentId, path, base?)` → `FilePreview { status, name, path, size, limit, encoding, content, mime, local, reason }`. Statuses: `ok`, `missing`, `too_large`, `unsupported`, `denied`, `invalid`, `no_bridge`, `unreachable`, `error`. The command is served by the desktop app and by `iris-web`.

| Status | Title shown | Retry |
|---|---|---|
| `missing` | File not found | yes |
| `too_large` | File too large to preview (with size and limit, or a note to update an older plugin) | no |
| `unsupported` | No preview for this kind of file | no |
| `denied` | This file is not opened here | no |
| `invalid` | This path cannot be opened | no |
| `no_bridge` | This host cannot show files yet | yes |
| `unreachable` | Host not reachable | yes |
| other | Could not read this file | yes |

**Local host** (`read_local_preview`), in order:

1. `file://` is stripped. The path must be non-empty, at most 4096 characters and free of NUL. [Paths and links that lead to another computer](#links-that-lead-away) are refused.
2. `~` is the home folder. A relative path is joined to `base`, which must be absolute; without a base the answer is `invalid` with "This path is relative and the session has no project folder to look in." Drive-relative forms (`C:name`, `\name`) are refused instead of guessed.
3. The path is canonicalized, once no link on it leads to another computer (`local_links::canonicalize`), and every later check uses the canonical path.
4. Refused as `denied`: the [files that are never shown](#path-safety-shared-by-artifacts-files-and-changes). A folder, or anything else that is not a regular file, is `invalid`.
5. The class comes from the canonical extension (`classify_preview`): image or PDF bytes, a web page, known binary formats refused, everything else tried as text.
6. The file is opened once (`open_checked`), and the path the system reports for the open file is checked again: a link can take the place of a folder after step 4. Size is checked on that handle, and the read is capped at limit + 1 byte, so a file that grows cannot pass. The limit depends on the class (`preview_limit`):

   | Class | Limit | Constant |
   |---|---|---|
   | Images and PDF | 25 MB | `MAX_BINARY_PREVIEW_BYTES` |
   | Web pages (`.html`, `.htm`) | 25 MB | `MAX_HTML_PREVIEW_BYTES` |
   | Other text (Markdown, code, data, diffs) | 2 MB | `MAX_TEXT_PREVIEW_BYTES` |

   A web page has a limit of its own because a self-contained one carries its pictures and fonts inside it.
7. Text must be UTF-8 with no NUL in the first 8 KB, otherwise it is `unsupported`. A byte order mark is removed.

**There is no containment to the project folder.** The reader opens any file the user's account can read, apart from the refusals above, because agents work outside the project folder too and the content is only ever shown to the user. Do not reuse this command for anything that sends content elsewhere.

**Remote host:** `GET /api/iris/fs/read?path=&max=&base=` on the agent's base URL. The transfer has no deadline as a whole, only 20 s without any data, so a large file arrives over a slow link. The plugin applies the same limits and names the one it applied (`error.limit`) when it refuses a file. A plugin before 0.11.0 stops web pages at 2 MB and names none; Iris then says to update it. See [Remote hosts and the bridge plugin](#remote-hosts-and-the-bridge-plugin).

## Files tab

The file tree of the folder the session on screen works in. Source: [`fileExplorer.ts`](../src/lib/fileExplorer.ts) (tests in [`fileExplorer.test.ts`](../src/lib/fileExplorer.test.ts)), [`fileExplorerWindow.ts`](../src/lib/fileExplorerWindow.ts) (tests in [`fileExplorerWindow.test.ts`](../src/lib/fileExplorerWindow.test.ts)), [`fileExplorerIpc.ts`](../src/lib/fileExplorerIpc.ts), [`FileExplorerTab.svelte`](../src/lib/components/FileExplorerTab.svelte) (tests in [`fileExplorerTab.svelte.test.ts`](../src/lib/components/fileExplorerTab.svelte.test.ts) and [`fileExplorerWindow.svelte.test.ts`](../src/lib/components/fileExplorerWindow.svelte.test.ts)), [`FileExplorerIcon.svelte`](../src/lib/components/FileExplorerIcon.svelte).

**Rule: a folder's children are read when the folder is expanded, never ahead of time.** Opening the tab reads one folder. Nothing is read while another tab is shown, and nothing is polled.

### Root, scope and re-rooting

- **Root** (`explorerRootFor`) is the session's `cwd`, else `context.projectRoot`. With no session the tab shows "No session open". With neither folder it shows "This session has no project folder" and reads nothing.
- **Scope** is agent id plus root. When it changes, the tree is dropped and the root is read again: nodes, expanded folders, git status, selection, filter, menu and browse root. The **Show hidden** toggle survives. Another session in the same folder on the same agent keeps the tree. A `generation` counter drops answers for a tree that is gone.
- **Browsing.** A breadcrumb, a folder's **Show only this folder**, or clicking a folder in filter results roots the tree elsewhere (`browseRoot`). The house button, or a session change, returns it. Choosing the session's own folder counts as going back.
- **Coming back on screen** reads the root, every expanded folder and the git status again, because an agent may have changed files. Collapsed folders are forgotten and read when next expanded (`foldersToRefresh`).

### Logic module

- `FolderNodes` maps a folder path to `{ state, entries, truncated, status, problem }`. `flattenTree(root, nodes, expanded, showHidden)` produces entry rows plus note rows for an expanded folder that is loading, empty, holds only hidden items, was cut short, or failed (with **Try again**).
- **Hidden entries:** `.git`, `node_modules`, `target`, `__pycache__` (`HIDDEN_NAMES`, whole-name and case-insensitive) plus anything the backend flags `hidden` (Windows hidden or system attribute). Other dot files are ordinary entries. The backend returns every entry with its flag, and `visibleEntries` filters, so **Show hidden** needs no round trip.
- **Git dots** (`buildGitIndex`, `gitDotFor`). A file shows its own state. A folder shows the most notable state inside it: modified, then added, then untracked. Everything inside an untracked folder is untracked. A deleted file has no row and marks its folders as modified. Classes are `iris-file-dot-*` on tokens `--warn` (modified), `--ok` (added) and `--accent-ink` (untracked). The label is "Modified", "Added", "Untracked", or "Contains … files" for a folder.
- **Paths.** `relativePath(root, path)` gives a forward-slash path below the root, matching either slash, or `null` outside it. It is computed against the root as the host names it (`DirListing.path`). `breadcrumbs` splits POSIX and drive paths. The path bar shows the last three crumbs and folds the rest into one `…` button, with the whole path as its tooltip.

### Component behaviour

- **Header:** path bar, house button (only while browsing), **Show hidden** (eye), **Refresh**, **Open in the file manager**, and **Filter files by name**.
- **Filter.** 160 ms after typing stops, it searches the whole root through `search_project_files` ([`project_files.rs`](../src-tauri/src/project_files.rs), the same search the composer's file picker uses). Every word must appear in the path; hidden files are included. The search lists at most 200 matches (`FILTER_RESULT_LIMIT`), scans at most 20 000 entries to depth 12, and skips dependency, build and tool folders (`SKIPPED_FOLDERS`: `.git`, `node_modules`, `target`, `dist`, `build`, `out`, `.venv`, `venv`, `env`, `__pycache__`, `.next`, `.svelte-kit`, `.cache`, `.idea`, `.vscode` and more). Results are flat, each with its folder. `Esc` or the × clears the filter and restores the tree as it was. `↓` from the box moves to the first row.
- **Rows.** `role="tree"` with `treeitem` rows, `aria-level`, `aria-expanded` and one tab stop. `↑`/`↓`/`Home`/`End` move; `→`/`←` expand and collapse; `Enter` or `Space` activates; `Shift+F10` or the menu key opens the row menu. Activating a folder toggles it. Activating a file with a known viewer (`isArtifactPreviewable`) opens it in Artifacts. Activating an unknown file kind only selects it.
- **Virtual windowing** (`fileExplorerWindow.ts`): tree and filter lists at or below `FILE_EXPLORER_VIRTUAL_THRESHOLD` (80 rows) render directly with zero spacers; larger lists mount only the visible viewport slice plus 12-row overscan with `aria-hidden` top/bottom spacers and lazy-mounted desktop hover actions (phone kebab buttons remain mounted on visible rows), keeping keyboard navigation (`↑`/`↓`/`Home`/`End`) working across the full logical list.
- **Row buttons** (on hover or focus): **Open in Artifacts** (only for files that are not `unsupported`; an unknown kind is tried as text), **Attach to chat** (disabled with no chat, tooltip "Open a chat to attach files"), and **Copy relative path**.
- **Context menu:** the shared right-click menu, with the items of `fileEntryMenuItems` in `contextMenus/files.ts`: **Open in Artifacts** (files), **Open in browser** ([web pages](#right-click-on-a-web-page)), **Attach to chat**, **Copy path**, **Copy relative path**, **Show only this folder** (folders) and **Reveal in file manager** (the folder itself, or the folder a file is in). The tab does not rename or delete files, so the menu has no such items.
- **Open in Artifacts** calls `openInArtifacts({ path, agentId, base: null })` with the entry's full host path.
- **Attach to chat** sends one `RailAttachment` `{ path: relative, name, kind, size, hostPath }`. The file or folder becomes a reference chip; nothing is copied or uploaded.
- A short status line confirms copies and attachments, for example "Copied the relative path".

### Backend (`workspace_files.rs`)

| Command | Local host | Remote host |
|---|---|---|
| `list_workspace_dir(agentId, path)` → `DirListing` | `list_local_dir`: `std::fs::read_dir`, one level | `GET /api/iris/fs/tree?path=` |
| `workspace_git_status(agentId, path)` → `GitStatusOutcome` | `local_git_status` | `GET /api/iris/fs/git-status?path=` |
| `open_workspace_folder(agentId, path, selectHostId?, base?)` | Files opens a validated folder. Chat supplies `selectHostId` to reveal an entry relative to `base` or by absolute path. | Refused for remote hosts and mismatched host IDs |

- **Listing.** Statuses are `ok`, `missing`, `denied`, `invalid`, `no_bridge`, `unreachable`, `error`. Entries carry `name`, `path` (full host path), `kind`, `size` and `hidden`. Folders come first, then each group is sorted by name, case-insensitively. At most `MAX_DIR_ENTRIES` (2000) are returned, with `truncated` beyond that. Whether a link is a folder is decided by its target; whether it is hidden, by the link itself. A [link to another computer](#links-that-lead-away) is listed by name, as a folder or file by what the link records, without a size.
- **Path safety** (`resolve_local_folder`): absolute paths or `~` only. Relative, UNC, NUL-containing and over-length paths are `invalid` without touching the disk. Checks run on the canonical path, so `..` or a link cannot reach a refused folder (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker` → `denied`). A file path is `invalid`. The tree is not confined to the session's folder.
- **Git status:** `status --porcelain=v1 -z --untracked-files=normal -- .`, run [sealed](#sealed-git), with a 10 s limit and a 4 MB output cap; at most 5000 entries are returned. `parse_porcelain_status` strips the prefix, skips a rename's origin record, and maps codes to `modified`, `added`, `untracked` or `deleted`; conflicts count as `modified` and ignored files are dropped. An untracked folder is one entry with `dir: true`. Outcomes are `ok`, `not_a_repo` (also for a missing or refused folder), `unavailable` (git missing or too slow, remote unreachable, or no route) and `error`. Anything but `ok` shows no dots and no message.
- In `iris-web`, `open_workspace_folder` answers 501, and on desktop layouts the button is disabled with "Opening the file manager needs the Iris desktop app". For a remote host it is disabled on desktop with "This folder is on another computer". On compact/phone viewports the button is hidden whenever revealing is unavailable.
- **Opening a folder on macOS** (`file_manager_command_on`): `open` starts a folder that macOS takes for a program or a document package. A folder whose name has an extension, or that contains `Contents`, is therefore selected with `open -R`; any other is opened.

| Listing status | Title shown | Retry |
|---|---|---|
| `missing` | Folder not found | yes |
| `denied` | This folder is not listed here | no |
| `invalid` | This folder cannot be opened | no |
| `no_bridge` | This host cannot list files yet | yes |
| `unreachable` | Host not reachable | yes |
| other | Could not list this folder | yes |

## Changes tab

Two parts: the files changed during the open session (**This session**, default) or across the whole repository (**Repo**), and a Markdown scratchpad kept per project. Source: [`changes.ts`](../src/lib/changes.ts) (tests in [`changes.test.ts`](../src/lib/changes.test.ts)), [`sessionChanges.ts`](../src/lib/sessionChanges.ts) (tests in [`sessionChanges.test.ts`](../src/lib/sessionChanges.test.ts)), [`changesIpc.ts`](../src/lib/changesIpc.ts), [`ChangesTab.svelte`](../src/lib/components/ChangesTab.svelte) (tests in [`changesTab.svelte.test.ts`](../src/lib/components/changesTab.svelte.test.ts)).

**Rule: the tab only reads the repository.** It runs `rev-parse`, `symbolic-ref`, `config --list`, `hash-object`, `ls-files`, `status` and `diff`, and nothing that stages, commits, checks out or writes. Do not add a write action to these commands; a tab that changes the repository needs its own design.

**Rule: no timer.** Git status is read when the tab is first shown, on **Refresh**, when a file-mutating tool finishes during a live run (`completedMutatingToolCount`), and when a turn of the session finishes (`turnJustFinished`: the status was working and no longer is). A read that falls due while another tab is on screen is marked stale and runs when the tab is shown again. One reading runs at a time, because one costs several git processes: a read that falls due meanwhile is marked stale too, and one more runs when the first has answered, so the last reading always starts after the last edit. **Refresh** and another chat do not wait. A change of session or folder clears the list and in-flight diff requests.

### Scope toggle (`This session` vs `Repo`) and session file extraction

- **Segmented toggle.** The header uses `.iris-artifact-segmented` with **This session** (default) and **Repo**. The selected mode is remembered in module state across session switches and rail reopenings, defaulting to **This session**.
- **Extraction (`sessionChanges.ts`).** Inspects persisted session messages (reused from `ChatWorkspace`'s loaded transcript via `context.sessionHistoryFiles` — including `hasMore`/`nextCursor` pagination metadata — with on-demand backward cursor backfill via `changesApi.loadSessionMessages` when `This session` is visible on sessions exceeding 200 messages, discarding raw message text immediately after extracting each page up to 20 pages / 4,000 messages and noting any cap) merged with live `context.activeRun` tool calls (deduplicated by tool call id). Manual **Refresh** merges newly discovered tool calls on top of existing host and backfilled history so it never drops earlier loaded pages. Recognizes file-mutating tools (`write_file`, `create_file`, `edit_file`, `replace_file_content`, `multi_replace_file_content`, `delete_file`, `remove_file`, `move_file`, `rename_file`, `patch`, `apply_patch`, etc., including V4A `*** Update/Add/Delete/Move to` and unified diff headers), skips read-only and failed tool calls, deduplicates repeated edits (preserving `editCount` and latest `action`), normalizes Windows/POSIX slashes, and matches paths case-insensitively on Windows and exact-case on POSIX.
- **Cross-reference (`reconcileSessionChanges`).** Session-touched paths present in git `SessionChanges.files` display their exact git `ChangeKind` badge and `+added / −deleted` counts and open their unified diff in Artifacts. Session-touched paths absent from git's dirty list remain listed with a quiet action badge (`W` / `E` / `R` / `D`) and a tag (`sessionRowTag`): `deleted`, `file` (non-git folder, outside the repo root, or git's list was cut short), `committed`, or `no current change`; clicking opens the workspace file preview via `openInArtifacts` (or displays an inline notice when deleted).
- **`committed` needs proof.** The dirty list cannot tell a commit from an undone edit, so [`sessionCommits.ts`](../src/lib/sessionCommits.ts) (tests in [`sessionCommits.test.ts`](../src/lib/sessionCommits.test.ts)) reads the shell calls of the transcript and git's output. A file counts when git printed the summary of a commit made after the last edit, and either named the file in it, or took exactly as many files as were staged by name, or had listed the file in `git status` before it was staged. A later edit, `git reset <commit>` or `git revert` ends that. A quiet commit, one made outside the chat, and `git add -A` of files git never named stay `no current change`: when in doubt, say less. Commits of a running turn count once the turn is in the transcript.
- **Shared feed.** [`sessionChangesFeed.svelte.ts`](../src/lib/sessionChangesFeed.svelte.ts) decides when and what is read, for this tab and for the Environment tab. Each has its own instance, which reads only while it is on screen; Environment also reads each time it is shown.
- **Nothing is worked out per streamed word.** Every event of a running turn replaces `context.session` and `context.activeRun`, also for a tab that another one covers. The feed therefore reads the two through `$derived` values that stay equal (`toolCalls`, `sessionCwd`, `folder`): the reducer in [`runs.ts`](../src/lib/runs.ts) keeps the same `toolCalls` list until a call starts or ends. Do not read the session or run object in what builds the list. [`sessionChangesFeed.svelte.test.ts`](../src/lib/sessionChangesFeed.svelte.test.ts) counts the work.
- **Scoped totals & empty state.** **This session** counts and sums `+added / −deleted` strictly over the session's files. When no files were modified in the session yet, it shows **No files changed in this session** — and if the repository has uncommitted git changes from outside the session, it renders a quiet hint (`N uncommitted files in repo — switch to Repo to view`) with a one-click switch. **Repo** preserves the full repository `git status` / `git diff` view, clearly labelled **Repository**.

### Changed files

- **Commands.** `get_session_changes(agentId, cwd?)` → `SessionChanges { status, root, branch, files, truncated, local, reason }`. `get_session_change_diff(agentId, root, path, oldPath?, untracked?)` → `ChangeDiff { status, path, diff, reason }`. List statuses: `ok`, `no_folder`, `not_repo`, `no_git`, `no_bridge`, `unreachable`, `error`. A diff adds `empty`, `too_large`, `denied`, `invalid`, `missing`. Both commands are served by `iris-web` too.
- **Which folder** (`changesFolder`): the gateway-recorded `gitRepoRoot`, else `cwd`. Git finds the repository root from there, so a session in a sub-folder lists the whole repository. Paths are relative to the root, with forward slashes.
- **Local run** (`collect_local_changes`): the repository is opened [sealed](#sealed-git) (none → `not_repo`; a program that cannot start → `no_git`; "dubious ownership" → `error` explaining git's `safe.directory`), then `status --porcelain=v1 -z --untracked-files=all`, then `diff --numstat -z <base> --`, then `symbolic-ref --short --quiet HEAD` for the branch (none on a detached head). Everything together has 60 s. `<base>` is `HEAD`, or the empty tree's id in a repository with no commit yet. Counts cover staged and unstaged changes together, against the last commit.
- **Why `--numstat`:** `--stat` scales a bar to the terminal width and shortens long paths. `--numstat` gives the same statistic as exact numbers with full paths.
- **Parsing** (`parse_porcelain`, `parse_numstat`, `build_changed_files`) uses the `-z` forms, so paths with spaces, quotes or non-ASCII characters need no unquoting. A rename carries its old path. `change_kind` reduces the two status letters to `modified`, `added`, `deleted`, `renamed`, `copied`, `untracked` or `conflicted` (`U` on either side, `AA`, `DD`), and ignored files are dropped. Untracked files are not in the diff stat: their lines are counted from the file (regular text files up to 1 MB, the first 300 untracked files) and all count as added. A binary file has no counts. The list is sorted by path, case-insensitively.
- **Limits:** 4 MB of status output and 4 MB of diff stat (an entry cut off at the end is dropped), 2000 listed files, 2 MB per diff (`too_large`). Output is read through a cap, and the process is killed when it passes it.
- <a id="sealed-git"></a>**How git is run** ([`sealed_git.rs`](../src-tauri/src/sealed_git.rs), and [`sealed_git.py`](../plugins/iris-gateway-bridge/sealed_git.py) for a remote host; keep the two alike). A repository's own configuration can name programs that git starts while it only compares files (filters, hooks, a file-system monitor, the fetch of a missing object), and it can change between two git commands. So `status`, `diff` and everything else that compares files never open it. **Run git on a project folder through `SealedRepo` only.**
  - *The sealed directory.* A temporary git directory (`GIT_DIR`) that only the user can open, deleted afterwards. It holds the id of the last commit, a copy of the index, of the shared half it names and of `info/exclude`, `info/attributes` and `info/sparse-checkout`, and a configuration with the settings in `KEPT_SETTINGS` and `KEPT_DRIVER_SETTINGS`. A setting that changes what these commands report and names no program belongs in those lists, in both files. An ignore or attributes file that the repository's settings name counts only when it is a plain file of at most 16 MB on this computer: git reads it to its end, and a device has none. Never pass a repository's value with `-c`: git keeps those options in one environment variable and drops them all, without an error, when it grows too long on Windows.
  - *The working folder* is the one that holds `.git`, found without asking git, whose answer follows `core.worktree`: a prepared project could name any folder of the computer there. If the setting names another folder, the list is an `error` that says so.
  - *Filters* of the system's and the user's own git configuration, such as Git LFS, keep running, with the values given there. A filter that the repository's configuration defines or changes does not, and neither does an `lfs.extension.*` command from there. A file that needs such a filter is compared as it is on disk, so it can count as modified after it was only saved again.
  - *Submodules.* Git is told `--ignore-submodules=dirty`, because it would read the files inside with the submodule's own configuration. Each submodule is then opened sealed too, eight at a time and at most ten deep, and listed as modified when something in it changed. `ignore` settings count as in git. Files inside are not in the diff stat, and the diff of such a submodule is `empty` with a hint.
  - *Limits.* One reading has one deadline and copies at most 512 MB, submodules included. When the time runs out among the submodules, the list is `truncated`.
  - *Not covered.* Missing objects of a partial clone are not fetched: if the diff stat needs one, git ends it without output, so no tracked file has counts, and the diff of that file is an `error`. `git replace` objects are ignored. A `.git` file, a link inside `.git` or `objects/info/alternates` can still lead to another repository on this computer, whose committed files are then compared with this folder.
  - *Files of the repository that lead away* (Windows). Git opens the files that a repository names before anything can be sealed, so `leads_away` reads them first: the `.git` file, `commondir`, links in the git directory, the reference of `HEAD`, the tables of a `reftable`, included settings, `core.worktree`, `extensions.refStorage`, and the object store with those it borrows from. If one [leads to another computer](#links-that-lead-away), git is not started and the folder counts as no repository. A file that is longer than what is read of it counts as leading away.
  - *Folders of the repository that lead away* (Windows). Git goes through every folder that the index or the last commit names, looks for a `.git` in every new folder that is not ignored, also behind a junction, and reads the settings of each submodule even with `--ignore-submodules=all`. `check_work_tree` goes the same way first, after the sealed directory is made: every path of the index and the commit must stay below the working folder, and no folder, submodule or nested repository on that way may lead away. Otherwise the folder counts as no repository. A symbolic link that git only shows as a link does no harm.
  - *One reader for git's own files.* `git_dir_at` is the only place that reads a `.git` file, and `read_path_file` the only one that reads `commondir`, `alternates` and references. They read exactly as git does, such as one space after `gitdir:`. A more lenient or a stricter reader would judge another path than the one git opens.
  - *Turns* (plugin). Requests that name the same folder run one after another, on threads that only git uses (`in_turn`), so a repository in which git stalls does not keep the gateway's other routes waiting. Stopping git on Windows ends its whole process tree, because `git.exe` on the `PATH` is a launcher.
  - *Also set:* no console window, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GIT_LITERAL_PATHSPECS=1`, `GIT_NO_LAZY_FETCH=1`, an empty `GIT_ALLOW_PROTOCOL`, and `-c core.quotepath=false -c core.fsmonitor=false -c color.ui=false -c safe.bareRepository=explicit`, plus `--no-ext-diff --no-textconv` on diffs.
- **A diff** (`read_local_diff`). `path` and `oldPath` must be relative, below the root, with no `..`, drive or root part (`is_safe_repo_path`). A tracked file runs `git diff --raw -z --patch <base> -- [oldPath] path`. Git takes a path as a folder too and shows a renamed file with its old name, so every file name in the raw list is judged (`split_named_patch`, `any_is_secret`), by its name in the repository and by where a link leads: one file the Artifacts tab would refuse makes the whole diff `denied`, so its content never reaches the webview. It is still listed. More than 500 files are `too_large`. An untracked file is first checked as a file under 2 MB. When `git ls-files --others` lists it as new, `git diff --no-index -- /dev/null path` runs, which exits 1 when the files differ (for a new link the patch is made from the link's own text instead, `link_patch`); any other file is compared with the last commit. Whitespace-only output is `empty`.
- **Showing a diff.** A click calls `openInArtifacts({ title: '<name> (diff)', text, formatHint: 'diff', id: 'diff\n<root>\n<path>', sessionKey, change })`, where `change` lets [comments](#comments) read the diff again. Opening it again replaces the pill's text. While a diff loads, the row says **Opening…** and every row is disabled. A refused or failed diff appears as an inline alert above the list.
- **States** (`describeChanges`): No session open; No changes (with branch); No project folder; Not a git repository; Git is not installed (says "on this computer" or "on the session's host"); Changes are not available for this host (no plugin); Host not reachable; Could not read the changes (with git's reason when known). The header shows the branch badge, `N changed files` (`N+` when truncated), and `+added −deleted` totals over the counted files.

### Scratchpad

- **Storage.** One file per project, `notes/<project id>.md` beside `config.json` (so it follows `IRIS_CONFIG_PATH`), on the computer where the Iris backend runs. With `iris-web` that is the server's computer. The note is never written into the project folder and never sent to a gateway. `get_project_note(projectId)` returns the text, or an empty string for a note never written. `save_project_note(projectId, text)` writes through a `.md.tmp` file and a rename, one writer at a time, deletes the file when the text is empty, and refuses more than 1 MB. A stored note over 1 MB cannot be read.
- **Project and id safety.** `scratchpadProject(session, projects)` picks the configured project the session is listed under (matched by name, as the sidebar does), else the project named after the session's folder. **Unassigned** has no scratchpad. `noteProjectId` turns that into a file-name-safe id: lower-case letters, digits, `-`, `_`, `.`, at most 60 characters. A cleaned name gets a short FNV-1a hash suffix so two names cannot share a note, and reserved Windows names get a `p-` prefix. Rust does not trust the id: `is_safe_project_id` accepts only that alphabet, at most 80 characters, no leading or trailing dot, no `..`, and no reserved name (`con`, `nul`, `com1`…). `project_note_path` refuses everything else. The webview never sends a path.
- **Saving.** 700 ms after the last keystroke (`NOTE_SAVE_DELAY_MS`), and immediately on blur, project change, unmount (rail closed) and `pagehide`. Saves are queued, so an older text cannot land after a newer one. The header shows **Saving…**, **Saved** or **Not saved**. A failed save keeps the text with an inline **Try again**. A note that cannot be read shows the error and **Try again** in place of the text box, so typing cannot replace it with an empty note.

## Terminal tab

Interactive shells on the computer Iris runs on, one per sub-tab. Source: [`terminal.rs`](../src-tauri/src/terminal.rs), [`terminal.ts`](../src/lib/terminal.ts) (tests in [`terminal.test.ts`](../src/lib/terminal.test.ts)), [`terminalIpc.ts`](../src/lib/terminalIpc.ts), [`TerminalTab.svelte`](../src/lib/components/TerminalTab.svelte) (tests in [`terminalTab.svelte.test.ts`](../src/lib/components/terminalTab.svelte.test.ts)). It uses `portable-pty` (ConPTY on Windows, a POSIX PTY elsewhere) with `@xterm/xterm` and `@xterm/addon-fit`.

**Rule: a shell lives exactly as long as its sub-tab.** No shell starts while the rail is closed. Closing a sub-tab ends its shell immediately, closing the rail ends all of them, and none outlives Iris.

### Backend

| Command | Arguments | Answer |
|---|---|---|
| `terminal_spawn` | `cwd` (folder, or `null` for home), `cols`, `rows`, `shell` (optional program) | `{ id, cwd, shell, conpty }` |
| `terminal_write` | `id`, `data` | — |
| `terminal_resize` | `id`, `cols`, `rows` | — |
| `terminal_kill` | `id` | — (ending a shell that has already gone is not an error) |

- **Events.** Output arrives as `iris://terminal-data { id, data }` and the end as one `iris://terminal-exit { id, exitCode }` (`null` when the system reports none). `Utf8Chunker` holds back a character split across two reads. After idle, the first arriving chunk is emitted immediately (leading edge, zero added typing delay), while rapid bursts coalesce into a single event up to 12 ms (`OUTPUT_COALESCE_WINDOW`) or 64 KB (`OUTPUT_COALESCE_MAX_BYTES`) before EOF flushes any remaining bytes.
- **Desktop app only.** The module is compiled with the `desktop` feature, its commands are not in the web server's command table, and its events go straight to the webview (`AppHandle::emit`), not through the event stream served to browser clients. A browser client could otherwise open a shell on the server's computer. In the browser the tab says the terminal is part of the desktop app (`terminalAvailable()`).
- **`TerminalManager`** maps ids to sessions (controlling end, writer, killer). Removing a session from the map ends it: `Session::drop` kills the process unless it already exited, and dropping the controlling end closes the PTY, which also ends whatever the shell started. `kill`, `kill_all` and dropping the manager all go through that path. Each shell has three threads: a reader that drains the PTY into a shared buffer until the PTY closes, a flusher that handles leading-edge and timed/capped coalescing (and flushes all trailing bytes on EOF), and an exit waiter that removes the session, waits up to 750 ms for the flusher to drain, and then reports the exit so the exit notice always follows the last output.
- **Exit of Iris.** `run()` handles `RunEvent::Exit` with `kill_all`. If Iris ends without that event (a crash or forced kill), the OS closes the PTYs with the process, which ends the shells.
- **Folder and shell.** A requested folder must exist on this computer, otherwise the spawn is rejected with "The folder … does not exist on this computer." With no `shell`, Windows runs `pwsh.exe` if it is on `PATH`, otherwise `powershell.exe`; other systems run `$SHELL`, otherwise `/bin/sh`. The shell inherits Iris's environment plus `COLORTERM=truecolor`, and outside Windows `TERM=xterm-256color`. At most `MAX_TERMINALS` (16) shells run at once. Sizes are clamped to 2–1000 cells.

### Terminal frontend

- **Start folder** (`terminalStartFolder`): the session's `cwd`, else its `gitRepoRoot`, when the session's host is this computer. Otherwise (no session, no folder, or a remote session) it is the home folder. Unlike the Files tab, there is no fallback to the configured project folder. For a remote session the tab shows: "This session's agent runs on another computer. Shells opened here run on this computer and start in your home folder."
- **No remote shells.** Iris has no SSH target setting for a host, so the tab offers no SSH shell. Adding one needs that setting first; `terminal_spawn` already accepts a program.
- **Loading.** The component imports `@xterm/xterm`, `@xterm/addon-fit` and the stylesheet on mount, and registers both event listeners before the first shell starts. A failed import shows "The terminal could not be loaded" with **Try again**.
- **Sub-tabs.** The first show opens one shell. **+** ("New shell in <folder>") opens another in the start folder at that moment. A sub-tab's title is the folder name, with ` 2`, ` 3`… added for repeats, or "Shell". Its tooltip is `<cwd> · <shell>`. The strip supports `←`/`→`, and `Delete` closes the focused sub-tab. A hidden sub-tab keeps its terminal and shell. Output that arrives before `terminal_spawn` answers is buffered and written once the id is known. A shell that ends on its own keeps its sub-tab, marked **(ended)**, with "Shell ended with exit code N." on the last line. A spawn failure shows the reason and **Try again**. With every sub-tab closed, a **New shell** button appears.
- **Terminal options:** font size 13, 5000 lines of scrollback, blinking cursor, transparent background over `--glass-code-bg`, font `--font-mono`, loaded before the first terminal opens because the cells are measured then.
- **Theme** (`terminalThemeFrom`, `TERMINAL_THEME_TOKENS`). Every terminal colour is a theme token. The component resolves tokens through `getComputedStyle` on a probe element, and re-applies them when the root's `data-theme`, `class` or `style` changes, or when the system colour scheme or contrast preference changes. A theme must define every token in the map; `terminal.test.ts` checks `dusk.css` and `theme.test.ts` checks Morning. In Morning xterm's `minimumContrastRatio` is 4.5, because programs often pick colours for a dark background; in Dusk it is 1, which leaves their colours alone.
- **Keys.** Key presses inside a terminal do not reach the app's shortcuts, except `app.toggleRightRail`, which still closes the rail. `Ctrl+C` copies when text is selected and interrupts otherwise. `Ctrl+Shift+C` always copies. `Ctrl+V` pastes through the webview's paste event.
- **Toolbar.** **Clear** empties the screen and scrollback of the shown terminal. **Send selection to chat** is enabled only with a selection and an open session. `fencedCodeBlock` trims terminal padding and picks a fence longer than any backtick run, and `insertIntoComposer` appends the block to that session's draft. Nothing is sent.

## Sandbox tab

Shows a remote browser or desktop the user runs themselves (noVNC, Kasm, a browser in Docker, any self-hosted remote browser), so sign-ins stay in the user's environment. Tab id `browser`. Iris stores a name, address, description, display mode and optional agent tool names (which open and which close the tab) per sandbox (`config.sandboxes`), never credentials. Source: [`sandboxes.rs`](../src-tauri/src/sandboxes.rs), [`sandboxes.ts`](../src/lib/sandboxes.ts) (tests in [`sandboxes.test.ts`](../src/lib/sandboxes.test.ts)), [`sandboxesIpc.ts`](../src/lib/sandboxesIpc.ts), [`SandboxBrowserTab.svelte`](../src/lib/components/SandboxBrowserTab.svelte), [`SandboxForm.svelte`](../src/lib/components/SandboxForm.svelte), [`SandboxSetupGuide.svelte`](../src/lib/components/SandboxSetupGuide.svelte), [`SandboxesSection.svelte`](../src/lib/settings/SandboxesSection.svelte) (surface tests in [`sandboxSurfaces.svelte.test.ts`](../src/lib/components/sandboxSurfaces.svelte.test.ts)).

### Sandbox constraints

- **No address is built into Iris.** Every address comes from `config.sandboxes`. Starter cards use `example.com` patterns and `http://localhost:6901`.
- **Only `http://` and `https://`.** `validate_sandbox_url` is the single gate for create, update, connection test, sandbox window and system browser. It also refuses user names and passwords in the address and a `password` query parameter. Addresses are capped at 2048 characters. `sandboxUrlError` repeats the rules in the form, and `safeSandboxUrl` is applied again just before an address reaches the frame.
- **Never a blank frame.** The frame mounts only after a connection test has passed (`sandboxView`). A sandbox that is down, refuses framing or has no usable address gets a sentence and a button.
- **Closed rail, nothing loaded.** The body is lazy, and closing the rail removes the frame.

### Rust

- **List edits:** `create_sandbox`, `update_sandbox`, `rename_sandbox`, `remove_sandbox`. Names are unique (case-insensitive) and at most 60 characters. Descriptions are at most 200. At most 24 sandboxes. `agentTools` and `releaseTools` are each trimmed, deduplicated, at most 20 entries of at most 100 characters (`clean_tools`). Errors are `SettingsError` with per-field messages (`name`, `url`, `description`, `agentTools`, `releaseTools`). An update without `displayMode`, `agentTools` or `releaseTools` keeps the saved value. A file without `releaseTools` loads with an empty list.
- **Commands:** `sandboxes_list`, `sandboxes_create`, `sandboxes_update`, `sandboxes_rename`, `sandboxes_remove`. Each saves through `workspace_settings::apply_and_save`, answers with the new list, and emits `iris://sandboxes-changed`. That event is separate from `iris://config-changed` on purpose: the config event makes `App.svelte` reload sessions and host health, which a sandbox change does not need.
- **Connection test** (`probe_sandbox`, command `sandboxes_test_connection { url, embedderOrigin }`): one `GET` with a 4 s connect and 8 s total timeout, redirects followed, body not read. Outcomes are `reachable`, `server_error` (HTTP 5xx), `unreachable` and `invalid_url`. A 401 or 403 counts as reachable (a protected sandbox); a 404 is reachable with a note. The result carries `displayMode`, a `reason` code and `message` (`frame_reason_text`).
- **Untrusted certificates.** When an `https://` request fails for a reason other than a timeout, it is repeated once with certificate checks off. If that answers, the result is `reachable`, `window`, reason `untrusted_certificate`: a frame with a certificate error stays blank, while a window shows the webview's own warning. Only the request line is sent on the second request.
- **Framing verdict** (`frame_verdict`, pure). The embedder origin is the webview's `window.location.origin`, only compared, never fetched.
  1. Iris served over `https://` and a non-loopback `http://` sandbox: `window` (`mixed_content`).
  2. A `Content-Security-Policy` with `frame-ancestors` decides alone, ignoring `X-Frame-Options`. Every comma-separated policy must allow the embedder, and only the first `frame-ancestors` per policy counts. A source matches on `*`, on a scheme (`http:` also covers `https:`), on `'self'` with the same origin, or on a host source with matching scheme, host (`*.` wildcard) and port. No match: `window` with `frame_ancestors_none`, `_self` or `_other`.
  3. `X-Frame-Options: DENY` gives `window`. `SAMEORIGIN` gives `window` unless the origins are equal. `ALLOW-FROM` and unknown values are ignored.
  4. Otherwise `embedded`. `Content-Security-Policy-Report-Only` is not read.
- **Sandbox window** (`sandboxes_open_window { sandboxId }`, desktop only, `async` because creating a window from a synchronous command deadlocks on Windows). It reads the address from config, never from the webview, and opens or focuses a `WebviewWindow` labelled `sandbox-<id>`. The window gets no Iris commands, because no capability file names it and `main_webview_only` refuses every webview but the main one.
- **System browser** (`sandboxes_open_external { sandboxId }`) reads the address from config and passes it to the system handler as one argument. It exists because `open_external_url` accepts `https://` only, while local sandboxes are usually `http://localhost`.
- **Web server:** list, edit and test are dispatched by `iris-web`. The two open commands are desktop only; in a browser, `sandboxesIpc.ts` opens a browser window instead. `readCommandError` in `transport.ts` turns the web transport's JSON error text back into `{ message, fields }`; the hosts, agents and projects commands use it too.

### Sandbox frontend

- **Form** (`SandboxForm.svelte`): name, address, description, **Open when an agent uses these tools (optional)**, **Close when an agent uses these tools (optional)**, **Test connection**, and **Where it is shown** (radio group). Saving always follows a test of the current address; a click on save runs the test first. A reachable sandbox is saved with the mode the test found, unless the user changed it afterwards. An unreachable one is saved only after a second click on **Save anyway**.
- **Setup guide** (`SandboxSetupGuide.svelte`): why, the starter cards (**Self-hosted VPS / noVNC** → name "VPS Browser", `https://sandbox.example.com/vnc.html`; **Kasm Workspaces** → "Kasm Workspace", `https://kasm.example.com/`; **Local Docker Browser** → `http://localhost:6901`; **Custom URL** → `https://`), a collapsible Docker example with **Copy**, and the form. A name already taken gets a number. The tab shows the guide while the list is empty; Settings shows it while empty and on **Add sandbox**.
- **Docker example** (`DOCKER_EXAMPLE_COMMAND`) uses the documented LinuxServer.io Chromium options: `/config` as the persistent volume, `--shm-size`, container port 3000 (HTTP) and 3001 (HTTPS, self-signed), published on `127.0.0.1:6901`/`6902` only because the image has no sign-in by default. The image's documentation says HTTPS is required; the HTTP address is offered because browsers treat `http://localhost` as a secure context, with HTTPS as the fallback. Re-check the image's documentation when changing the command. `sandboxes.test.ts` holds the command and the card to the same port.
- **Tab** (`SandboxBrowserTab.svelte`):
  - *Two tests, two jobs.* `gate` is the test a frame waits for, taken on connect, on switching or editing the sandbox, and on **Try again**. `live` is the latest test and feeds only the reachability indicator, so a later failed check never removes a working frame.
  - *Indicator.* Re-checked every `REACHABILITY_POLL_MS` (30 s) while the tab is `active` and the document visible.
  - *Views* (`sandboxView`): `frame`; `checking` ("Checking the sandbox…"); `window` (**Open in dedicated window**, **Try showing it in the rail**); `blocked` (**Open in dedicated window**, **Always use its own window**); `unreachable` (**Try again**); `disconnected` (**Connect**); `invalid` (**Open Settings**).
  - *Frame.* `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock"` omits `allow-top-navigation`, so the page cannot navigate the Iris window. `allow` grants clipboard, fullscreen and autoplay, and `referrerpolicy="no-referrer"` is set. The frame is recreated by **Reload** or when the sandbox or address changes.
  - *Toolbar:* selector (more than one sandbox), reachability, Reload, Wide/Normal (the `rail` prop), Open in dedicated window, Open in external browser, Disconnect/Connect (embedded mode only), Manage sandboxes in Settings. The address and **Keep connected when I switch tabs** sit in a footer. With keep-connected off, leaving the tab disconnects and returning reconnects. That switch is component-module state: it lasts while the app runs and is not saved. The selected sandbox comes from `context.sandboxSelection` (one per chat session, kept by `App.svelte`); a host that does not pass it gets the tab's own module-level choice.
- **Settings → Sandboxes:** list with **Test connection** (saves a changed mode and says so), **Rename**, **Edit**, **Remove** (`confirmDialog`, "Remove sandbox?"), and **Add sandbox**.

### Open per chat session

Source: [`sandboxSessions.ts`](../src/lib/sandboxSessions.ts) (plain TypeScript, tests in [`sandboxSessions.test.ts`](../src/lib/sandboxSessions.test.ts)).

- **Only the Sandbox tab is per session.** The rail's open state and tab stay one window-wide pair (`RailState.open`, `RailState.tab`). `RailState.sandboxUses` maps a session key to `{ sandboxId, front, openedBy, usedInRun }` for every session that uses the Sandbox. `shownRail(state, key)` answers open on `browser` when that session's entry has `front`, and the window-wide pair otherwise. The window-wide pair is never open on `browser`; while it is closed, its tab is the tab used last and may be `browser`, which is how the topbar toggle and the shortcut (no tab named) reopen the Sandbox, for the session on screen only.
- **Owner.** `openedBy` is `agent` when a tool call opened the tab, else `user`. Only an agent's use ever ends by itself. The user takes one over by opening or choosing the tab, also when it is the one in view (`onTabReselect` of the frame), or by choosing a sandbox in it (`selectSandbox`). An agent never takes it back. The tab therefore does not report a `showSandbox` request through `onSelect` when the app keeps the selection.
- **Transitions** (`setRail(state, key, open, tab, by)`):
  - Opening `browser` adds or fronts the session's entry. A window-wide rail that is open on another tab stays open on it for the other sessions; a closed one stays closed and, when the user opened the tab, records `browser` as the tab used last. An agent's opening records nothing, so after it ends the rail toggle opens the tab the user had. A session new to the Sandbox starts on `lastSandboxId`, the sandbox chosen most recently anywhere.
  - Opening another tab sets the window-wide pair and turns the session's `front` off. Its sandbox body stays mounted behind that tab, as **Keep connected when I switch tabs** promises.
  - Closing sets the window-wide `open` to false, records the tab that was on screen as the tab used last, removes the session's entry, and removes every entry that is not `front` (a session with the sandbox behind a tab has nothing on screen once the rail is closed).
- **Not shown means not loaded.** `App.svelte` passes `unloadedTabs={['browser']}` to the frame unless `usesSandbox(railState, railKey)`. Switching to a session without an entry therefore unmounts `SandboxBrowserTab` and its frame even when the rail stays open on another tab. There is one tab body at most, never one per session. Coming back mounts it again, and the connection test runs again before the frame is shown.
- **Closed by hand.** `closeSandboxByHand` ends the use when the user closes the rail, the pane or the background tab, and settles the run in progress for that session (`settledRuns`), so no tool of that reply opens the tab again.
- **Selection.** `selectSandbox(state, key, id)` records a choice the user made in the tab's selector or in the setup guide; the agent trigger records its own in `followAgentCalls`. The tab reads it back as `context.sandboxSelection.selectedId`.
- **Session keys.** `moveSandboxUse` (the use and the settled run) follows a draft that gets its real key on the first send or moves to another agent; `forgetSandboxUse` runs when a session is deleted or a draft is discarded. With no session on screen (for example Schedules) the key is `NO_SESSION_KEY`, a slot of its own.
- **Not persisted.** The entries live in memory, like the rest of the Sandbox tab's state. After a restart no session uses the Sandbox, and nothing is written to `session-state.json` or the config file.
- **Dedicated windows** are not part of this state: `sandboxes_open_window` windows stay open across session switches.

### Opening for an agent

- **What is read.** `App.svelte` keeps `agentSandboxes` (`listSandboxes` plus `listenSandboxesChanged`). For every update of a run, of any session, `advanceRun` compares the tool calls before and after (`sandboxCallsBetween`) and hands the result to `followAgentCalls(state, key, runId, onScreen, calls)`. Both are plain functions in `sandboxSessions.ts`. There is no timer and no request.
- **A use** is a call that matches `agentTools` (`sandboxForTool`), counted when it starts. With the session on screen it opens the rail on `browser` with that sandbox, once per run, and `showSandbox(id, { onlyIfMounted: true })` switches a tab that is mounted. Off screen it opens nothing; it is only noted (`usedInRun`) for a sandbox the session already shows.
- **A release** is a call that matches `releaseTools` (`sandboxesReleasedBy`), counted when it has succeeded. It ends an agent's use of that sandbox, on or off screen, and lets the next use open the tab again in the same run. A call that matches both lists is a release only. Success is read from the event and from the result: a session connection does not mark failed calls, so a result that is an error (`isToolResultError`) counts as failed too.
- **Backup.** When a run ends and its session has an agent's use whose `usedInRun` is an earlier run, `endReply` ends that use. The run that used the sandbox leaves it open, because an agent often stops so that the user can sign in or look at something. Only a run Iris saw as a whole decides (`sawWholeRun`, and an end that came as an event): one that was joined midway, lost events or whose end had to be asked for may have used the sandbox unseen, so the next run decides.
- **Ending a use** removes the session's entry and nothing else, so the session shows the window-wide pair again: closed, or its other tab. `setRail(state, key, false)` is not the call for this, because it closes the rail for the window. `applyRailState` in `App.svelte` leaves the maximized state when the rail on screen is closed by it. In a split rail the second pane stays when the window-wide rail is open; when it is closed, both panes close, as they do on a switch to a session without the Sandbox.
- **Matching.** Tool name and entry are reduced to lower-case words, with every run of other characters becoming one space. The entry must occur in the tool name, so `remote_browser` matches `mcp__sandbox__remote_browser_click`. When the tool is the gateway's `tool_call` wrapper, the preview (which names the real tool) is matched too. Any other tool's preview is free text and is never matched. For a use, the first sandbox with a matching entry wins; a release counts for every sandbox that lists it.
- **Several tools in one wrapper call.** The gateway's preview names the first one and the number of the others (`Sandbox · remote browser click +2`). A release that comes first is seen. One behind it is not, and neither is a use; the backup closes the tab then.
- **Once per reply.** `RailState.settledRuns` holds, per session, the run for which the tab was opened or closed by hand. Closing it during a reply is not undone by the agent's next tool call, also after a release. The next reply may open it again.
- **What the tab shows** is the sandbox itself, whoever uses it. Iris does not know who does. When an agent never releases a shared sandbox, another job stays visible until the backup closes the tab.
- `showSandbox` lives in `sandboxes.ts` so `App.svelte` does not import the tab. The tab subscribes through `onShowSandbox` while mounted. A request made while the tab is unmounted waits for its next mount, unless it is made with `onlyIfMounted`, as `App.svelte` does: the selection is already recorded for the session (`followAgentCalls`) and a freshly mounted tab reads it and connects, so no request is left for a mount that could happen after a switch to another session.
- A window-mode sandbox opens the tab showing **Open in dedicated window**; Iris never opens a window by itself.
- To add another surface an agent can drive, make the same two calls at the same place: a function that names the surface for a tool call, and `setRightRailOpen(true, <tab>)`. Only the Sandbox tab has an owner and closes by itself.

## Data of the former Browser tab

Versions up to 0.4.1 could show a web page in the rail on Windows. It was removed: it duplicated the system browser with far less, and it kept copied sign-ins and extensions that had to be secured. Its data stays on disk after an update, because Iris never deletes it unasked. [`browser_leftovers.rs`](../src-tauri/src/browser_leftovers.rs) finds it in the folder `browser/` of the machine-local Iris data directory, or beside the config file when a config path was given by hand. Only the two folders that tab wrote, `profile/` and `extensions/`, are reported, measured and deleted; a link in their place is ignored, and `browser/` itself goes only when nothing else is in it. `AboutSection.svelte` shows the card while `browser_leftovers` returns something and asks before it calls `browser_leftovers_delete`. Both commands are desktop only and have no web route.

## Remote hosts and the bridge plugin

Artifacts, Files and Changes read on the computer the agent runs on. For a host that is not this computer (by `isLocalBaseUrl`), Rust calls the optional [`iris-gateway-bridge`](../plugins/iris-gateway-bridge/README.md) plugin on the agent's base URL, including under `/p/<profile>`, and attaches the host's bearer token in Rust. The Terminal tab always runs on this computer. The Sandbox tab is just a URL.

| Route | Plugin file | Used by |
|---|---|---|
| `GET /api/iris/fs/read?path=&max=&base=` | [`file_preview.py`](../plugins/iris-gateway-bridge/file_preview.py) | Artifacts; returns raw bytes. Rust caps the download at the class limit and applies the same text checks. |
| `GET /api/iris/fs/tree?path=` | [`file_tree.py`](../plugins/iris-gateway-bridge/file_tree.py) | Files listing |
| `GET /api/iris/fs/git-status?path=` | `file_tree.py` | Files git dots |
| `GET /api/iris/fs/files?root=&q=&limit=&hidden=` | [`attachments.py`](../plugins/iris-gateway-bridge/attachments.py) | Files filter (shared with the composer picker) |
| `GET /api/iris/git/changes?cwd=` | [`git_changes.py`](../plugins/iris-gateway-bridge/git_changes.py) | Changes list; returns raw `porcelain`, `numstat` and `untracked_lines`, parsed by the same Rust functions as a local repository (`changes_from_remote`) |
| `GET /api/iris/git/diff?root=&path=&old_path=&untracked=` | `git_changes.py` | Changes diff |

- **The same rules on that computer:** absolute paths only, network paths refused, checks on the resolved path, the same refused folders and secret files, the same hidden names, the same git settings, and the gateway's own bearer check (a missing check answers 503 rather than serving unauthenticated). Unexpected errors answer 500 without the exception text.
- **Plugin vs. local differences.** Local Changes git commands time out after 60 s (`GIT_CHANGES_TIME`, 10 s for Files git status). The plugin's git calls for Changes time out after 30 s (`git_timeout`, HTTP 504), while Iris's remote HTTP request timeout is 20 s. When git reports dubious ownership, the plugin returns `git_other_owner` (HTTP 500) with `safe.directory` guidance.
- **Telling "no plugin" from "not found".** A 404, 405 or 501 without the plugin's error marker (`error.type == "iris_bridge_error"`) is `no_bridge`, and the tab explains the optional plugin. With the marker, a 404 is `missing`. A 401 is "The host rejected the access token." Transport failure is `unreachable`.
- The plugin manifest ([`plugin.yaml`](../plugins/iris-gateway-bridge/plugin.yaml)) is at 0.17.0 and serves all routes above. Web pages over 2 MB and downloads need 0.11.0. The plugin README does not state the minimum version of the other routes.

## Path safety shared by Artifacts, Files and Changes

**One rule says which files are never shown**, for previews, downloads, inline media and diffs: [`secret_files.rs`](../src-tauri/src/secret_files.rs) for this computer and [`secret_files.py`](../plugins/iris-gateway-bridge/secret_files.py) for a remote host. Keep the two alike; a test compares their lists. A new command that answers with what is in a file asks `SecretRule::refuses` for the canonical path and opens it with `open_checked`.

- **By name** (`names_secret`, no disk access): anything inside `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`; names that start with `.env`; private keys, key stores and saved sign-ins (`SECRET_NAMES`, `SECRET_EXTS`); the sign-in files of other programs (`SIGN_IN_PLACES`); the paired devices and the pairing code of Iris. Reveal in the file manager uses this part only.
- **By place** (`SecretRule`): git's own storage (anything inside `.git`), which holds every file that was ever committed; process and secret folders of the system; Iris's `secrets.json`, told by its folder or by the key names in it, so that a project's own `secrets.json` opens.
- **Hermes's folders** hold keys beside documents. In a Hermes home and in each `profiles/<name>`, credential folders are refused, and of the files that lie directly in the home (and in a few settings folders) only documents, scripts, logs, pictures and recordings are shown. Attachments, skills, memories and workspaces stay open. A home is known by `HERMES_HOME`, by its usual places, by the name `.hermes`, or by `SOUL.md` next to `state.db`, `auth.json` or `gateway_state.json`.
- **Folder listings and the file search** refuse only the five folders above. The search names them and does not enter them. Names are listed, contents are not.
- **Attachments** enforce the same `SecretRule` and direct network/UNC path checks (`open_attached`), and browser clients cannot stage server paths (`attachments_stage_paths` is desktop-only; browsers upload their own files via `/api/attachments/upload`).
- **Not covered:** a secret in a file with an ordinary name, and a hard link or copy under an ordinary name. While a diff is made, git opens the files itself; the paths are checked before and after.
- **Refused paths:** UNC/network paths, NUL, over 4096 characters, drive-relative forms.
- <a id="links-that-lead-away"></a>**Links that lead to another computer** ([`local_links.rs`](../src-tauri/src/local_links.rs) for this computer, [`local_links.py`](../plugins/iris-gateway-bridge/local_links.py) for a remote host; keep the two alike). Windows signs in to a computer as soon as a path on it is opened, so a project or a reply must not be able to name one. Before a path is resolved or opened, `check` reads the links on it one at a time, by their text, and refuses it when one leads to a share or to a place not known to be on this computer. It only refuses: where a local link leads is always answered by Windows. **Never call `canonicalize`, `metadata` or `is_dir` (`realpath`, `stat`, `isdir`) on a path from a project, a reply or a request before `check`.** Use `look` for the entries of a folder and `named_by` for a path written in a file.
  - A folder on a mapped network drive stays usable, with the links in it that lead to the same share. The folder chooser accepts a share that the user names; it does not follow a link to one.
  - On other systems following a link signs in nowhere, and the checks change nothing.
  - *Not covered:* a link that is put in place between the check and the use.
- **No project containment** for previews and listings (see [Reading a file](#reading-a-file-preview_workspace_file)). Changes diffs are confined to the repository root by `is_safe_repo_path`.
- **Git never writes to a project and runs no program that a project names**, in any of these paths ([how](#sealed-git)).

## Tests and checking by hand

Run the project gates listed under [Verification](../TECHNICAL-GUIDE.md#verification). Workspace-specific tests:

| Area | Frontend (Vitest) | Rust (`cargo test`) | Plugin (pytest) |
|---|---|---|---|
| Frame | `rightRail.test.ts`, `rightRailFrame.svelte.test.ts` | `config::tests` (ui round trip of `rightRail*`) | — |
| Artifacts | `webPageMenus.svelte.test.ts`, `projectPins.test.ts`, `projectPins.svelte.test.ts` (another chat and a restart), `fileComments.test.ts`, `artifactComments.svelte.test.ts`, `artifacts.test.ts`, `artifactPreviewWindow.test.ts`, `artifactRender.test.ts`, `artifactViewerTab.svelte.test.ts`, `artifactProgressivePreview.svelte.test.ts`, `saveFile.test.ts`, `markdown.test.ts`, `replyMarkdown.svelte.test.ts` | `workspace_files::tests` (classification, relative paths, network and malformed paths, secrets directly, via `..` and via links, missing, the limit of each class, binary, remote classification, remote display paths, large pages and downloads through a current and an older plugin, what opens in the browser), `web_server::tests` (a 25 MB page and a larger download over HTTP) | `test_file_preview.py` |
| Files | `fileExplorer.test.ts`, `fileExplorerTab.svelte.test.ts` | `workspace_files::tests` (listing order, hidden names, limit, unsafe paths, links to refused folders, porcelain parsing, real repository status, remote answers, file-manager argument) | `test_file_tree.py` |
| Files that are never shown | — | `secret_files::tests` (the lists of both languages, names, git storage, Hermes homes, Iris's own files, links put in place meanwhile, pipes, attachments) | `test_secret_files.py` |
| Links that lead to another computer | `projectFolder.test.ts` (the message) | `local_links::tests` (spellings, local links compared with what Windows says, every route above, git files; Windows only) | `test_local_links.py` (the same, turns and stopping git) |
| Changes | `changes.test.ts`, `changesTab.svelte.test.ts` | `workspace_files::tests` (porcelain and numstat parsing, joined list, repository path safety, real repository list and diff when git is installed, remote answers, project ids, note storage) | `test_git_changes.py` |
| Sealed git (Files and Changes) | — | `sealed_git::tests` (filters, hooks, monitor, external diff and fetch commands named by a repository or a submodule, a filter added meanwhile, overlong settings, `core.worktree`, bare and nested repositories, the user's filters and Git LFS, kept settings and layouts, submodule choices, the size and time limits) | `test_sealed_git.py` (the same, and that both lists of kept settings match) |
| Terminal | `terminal.test.ts`, `terminalTab.svelte.test.ts` | `terminal::tests` (real shells: spawn in folder, write, resize, kill, exit code, `kill_all`, drop, limit, missing folder, unstartable shell, default shell, UTF-8 chunking, output coalescing) | — |
| Former Browser tab's data | `aboutSection.svelte.test.ts`, `rightRail.test.ts` (a saved `web` tab) | `browser_leftovers::tests` (where it is, size, nothing reported or deleted beyond the two folders, links) | — |
| Sandbox | `sandboxes.test.ts`, `sandboxSessions.test.ts`, `sandboxSurfaces.svelte.test.ts` (including the rail and the tab across two sessions) | `sandboxes::tests`, `config::tests` (round trip, older files, unknown display mode, list edits, every `frame_verdict` branch, `probe_sandbox` against local test servers) | — |

What an agent's calls do to the Sandbox tab is unit-tested from run events on (`sandboxSessions.test.ts`), and with the real rail and tab in `sandboxSurfaces.svelte.test.ts`. The few lines in `App.svelte` that connect the two (`advanceRun`, `applyRailState`: saving, maximized, session on screen) have no automated test.

**By hand.** Start a test window with `IRIS_ALLOW_MULTI_INSTANCE=1`, `IRIS_WEB_ACCESS_LOCAL_ONLY=1`, a scratch `IRIS_CONFIG_PATH`, and (to inspect without the mouse) `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>` plus a scratch `WEBVIEW2_USER_DATA_FOLDER`. Then:

- **Artifacts:** one file of each format, a self-contained page close to 25 MB (preview and source), a missing file, an oversized file, an archive and a `.env`, for a local agent and for a remote one with and without the plugin. Use each button that opens or saves a file. Click **Download** with a real pointer: WebView2 asks before a second download that no click started, so scripted clicks stall there.
- **Files:** a session in a repository with changes. Try the tree, the filter, both toggles, every row action and a session switch.
- **Changes:** a repository with changes, a clean one, a folder outside any repository, and a remote session with and without the plugin. Type in the scratchpad, close the rail or the window, and reopen.

## Known limits

- **Rail:** the sidebar width limit ignores the rail; see [Rail frame](#rail-frame).
- **Pins:** in a folder with more than 2000 entries, or one the host does not list, a missing file is only noticed when the pin is opened.
- **Artifacts:** shelves and open comments are in memory only. An HTML artifact is shown alone: relative links, style sheets and pictures do not resolve. A note above it says so (`usesOtherFiles`), and on the desktop a link that leads to one ends on a page that explains it. Relative chat paths resolve only against the session's `cwd`.
- **Files:** the filter skips dependency and build folders and lists at most 200 matches. A folder lists at most 2000 entries.
- **Changes:** read-only. Repo lists up to 2,000 files; diffs are capped at 2 MB; local git commands time out after 60 s (10 s for Files status) and bridge git calls after 30 s. The session feed flags incomplete history when its 20-page / 4,000-message budget runs out.
- **Terminal:** local shells only, no SSH, and remote sessions start in the home folder. Shells are not restored after a restart. At most 16 shells.
- **Sandbox:**
  - A server may answer a frame differently from a plain request (by `Sec-Fetch-Dest`, cookies or user agent). If a frame is blank although the test passed, switch the sandbox to its own window.
  - Whether HTTP basic-auth prompts appear inside a frame depends on the webview.
  - A sandbox window stays open after its sandbox is removed or the rail is closed.
  - Agent tool matching opens the first configured sandbox whose entry matches. It cannot tell which of several remote machines a tool actually used.
