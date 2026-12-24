# Workspace Rail

The workspace rail is the resizable pane on the right of the chat. It holds eight tabs: Environment, Artifacts, Files, Terminal, Browser, Sandbox, Changes and Agents. It also supports splitting into at most two independent panes side by side (`Ctrl+\` or the header Split button) and maximizing over the center chat column while keeping the left sidebar visible. This guide covers the rail frame, how `App.svelte` feeds it, every tab body, the backend commands and bridge plugin routes behind them, their tests and their limits. Global shortcuts, the Settings view as a whole and the project-wide build and test commands are described in [TECHNICAL-GUIDE.md](../TECHNICAL-GUIDE.md).

## Overview

| Tab | Id | Body | Backend |
|---|---|---|---|
| Environment | `environment` | [`EnvironmentTab.svelte`](../src/lib/components/EnvironmentTab.svelte) | Combines host health, project docs (`openInArtifacts`), session metrics (`ContextUsageDetail.svelte`), skills, `get_session_changes`, open artifacts and `list_background_tasks` |
| Artifacts | `artifacts` | [`ArtifactViewerTab.svelte`](../src/lib/components/ArtifactViewerTab.svelte) | `preview_workspace_file`, `open_page_in_browser`, `download_workspace_file` ([`workspace_files.rs`](../src-tauri/src/workspace_files.rs)) |
| Files | `files` | [`FileExplorerTab.svelte`](../src/lib/components/FileExplorerTab.svelte) | `list_workspace_dir`, `workspace_git_status`, `open_workspace_folder`, `search_project_files` |
| Terminal | `terminal` | [`TerminalTab.svelte`](../src/lib/components/TerminalTab.svelte) | `terminal_*` ([`terminal.rs`](../src-tauri/src/terminal.rs)) |
| Browser | `web` | [`BrowserTab.svelte`](../src/lib/components/BrowserTab.svelte) | `browser_*` ([`browser.rs`](../src-tauri/src/browser.rs)) |
| Sandbox | `browser` | [`SandboxBrowserTab.svelte`](../src/lib/components/SandboxBrowserTab.svelte) | `sandboxes_*` ([`sandboxes.rs`](../src-tauri/src/sandboxes.rs)) |
| Changes | `changes` | [`ChangesTab.svelte`](../src/lib/components/ChangesTab.svelte) | `get_session_changes`, `get_session_change_diff`, `get_project_note`, `save_project_note` |

The Sandbox tab was built first and kept the id `browser`. The built-in browser that came later is `web`. Saved configs depend on these ids, so do not rename them.

Settings has two pages that belong to the rail: **Sandboxes** ([`SandboxesSection.svelte`](../src/lib/settings/SandboxesSection.svelte), section id `sandboxes`) and **Browser** ([`BrowserSection.svelte`](../src/lib/settings/BrowserSection.svelte), section id `browser`), which also mounts the sign-in import. Both pages read and write through their own commands and do not use the shared section props.

## Rules every tab keeps

- **Tab bodies load on demand.** Settings operations can still use a temporary browser. While `open` is false, `RightRailFrame` renders and imports nothing. A tab body is a dynamic import in [`rightRailTabs.ts`](../src/lib/rightRailTabs.ts) and is loaded the first time its tab is on screen. Never import a body statically from anywhere: that would put it, and everything it imports (xterm, highlight.js languages, Mermaid), in the start-up bundle.
- **A body stays mounted until the rail closes.** It mounts the first time its tab is shown, stays mounted but hidden while another tab is shown, and unmounts when the rail closes. This lets a terminal, a sandbox frame or the browser page survive a tab switch. A body must stop its background work while its `active` prop is false. The one exception is a tab listed in the frame's `unloadedTabs` prop: its body is unmounted as soon as its tab is not the one shown. `App.svelte` lists the Sandbox tab there while the session on screen does not use the Sandbox ([Open per chat session](#open-per-chat-session)). **Close tab** in a background tab's right-click menu unmounts that one body in the same way; it mounts afresh the next time its tab is shown.
- **No timers for workspace data.** Files and Changes read on first show, on **Refresh**, and when they come back on screen. Changes also reads at the end of a turn. Nothing polls in the background. The one timer is the Sandbox tab's reachability check, and it runs only while that tab is on screen and the document is visible.
- **One entry point for files on screen.** Anything that wants a file or a diff in the Artifacts tab calls `openInArtifacts` ([Artifacts tab](#artifacts-tab)). Do not mount the viewer or switch the rail's tab yourself.
- **Every refused or failed read is an answer with a status, not an error.** Preview, listing, changes and diff commands return a `status` field. The tab renders it as a sentence with **Try again** where retrying can help. An `Err` is reserved for an agent that no longer exists, and in the IPC wrappers for a missing backend.
- **Credentials stay out of the webview.** Remote reads go through Rust, which attaches the host's bearer token. Files that usually hold secrets are refused by the same rules on every route ([Path safety](#path-safety-shared-by-artifacts-files-and-changes)).

## Saved preferences: per device or shared

The saved interface state is the `ui` section of the config file. Since one Iris can be open in the desktop window and in several browsers at once, every key is either **shared** (it belongs to the person, and every device shows the same value) or **device** (it describes how one screen is arranged). [`uiPreferences.ts`](../src/lib/uiPreferences.ts) is the one place that decides: `UI_KEY_SCOPE` lists every key, and the type checker refuses a key of `UiPreferences` that is not in it.

| Scope | Keys |
|---|---|
| **Device**: this screen's arrangement | `sidebarCollapsed`, `sidebarWidth`, `rightRailOpen`, `rightRailTab`, `rightRailWidth`, `rightRailSplit`, `rightRailSecondaryTab`, `environmentHiddenSections`, `chatTextSize`, `sidebarTextSize`, `density`, `chatWidth`, `statusBarVisible`, `statusBarHiddenItems`, `statusBarAccountUsage`, `menuTransparency` |
| **Shared**: the person's workspace | `smartFolders`, `groupBy`, `orderBy`, `orderDirection`, `projectOrder`, `projectOrderMode`, `agentOrder`, `hiddenProjects`, `collapsedGroups`, `favoriteModels`, `newSessionDefaults`, `folderStartDirs`, `hostFilter`, `startupAgentId`, `activityDetail`, `showMessageTimestamps`, `showMessageUsage`, `updateChannel`, `autoResumeAfterRestart` |

The rail's maximised state and the sandbox sessions are not saved at all.

| Client | Device keys | Shared keys |
|---|---|---|
| Desktop window | Read from and saved to the config file, as before. | Read from and saved to the config file. |
| Browser client (`iris-web`, Web and mobile access) | Kept in the browser's own storage (`localStorage`, key `iris.deviceLayout`) and never sent. Until the device has saved an arrangement of its own, it starts from the config file's values, except that the workspace rail starts closed (on a phone an open rail covers the whole screen). | Read from the config file. A save sends only the shared keys this device changed, so a page that was asleep does not write old values back. |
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
| `RIGHT_RAIL_MIN_WIDTH` / `RIGHT_RAIL_CHAT_WIDTH` | 320 / 288 | Minimum rail width and preferred minimum chat width in CSS pixels. |
| `RIGHT_RAIL_KEYBOARD_STEP` | 16 | Pixels per arrow-key press on the handle. |
| `RIGHT_RAIL_WIDE_FRACTION` | 0.5 | **Wide** is half the window. |
| `RIGHT_RAIL_LABELS_MIN_WIDTH` | 568 | Narrower than this, the tab strip shows icons only. |

- **The width shown is the saved width clamped to the window.** `clampRightRailWidth(width, viewportWidth, reservedWidth)` subtracts the visible sidebar width and 288 px of chat from the window width. At 2560 px the maximum is 1952 px with a 320 px sidebar and 2272 px with the sidebar hidden. A small window does not rewrite the saved value.
- **Handle** (`iris-resize-handle-left`, 7 px, on the left edge, `role="separator"`). Dragging uses pointer capture, applies at most one width change per animation frame, and saves once on release. A lost capture also saves. Double-click and `Enter` restore 420. `←` widens and `→` narrows, because the handle is on the left. `Home` goes to the minimum and `End` to the largest width this window allows. `Esc` during a drag cancels it without saving.
- **Presets.** One button toggles between Normal and Wide. `nextRightRailPreset` offers Wide unless the rail is already as wide as Wide can get in this window. A preset is saved as `rightRailWidth` like any other width. A tab body can show the same control through its `rail` prop (`{ wide, toggleWide }`, or `null` in overlay or maximized mode); the Sandbox tab does.
- **Split panes (`Ctrl+\` / Split button).** Splits the right rail into at most **2** independent side-by-side panes (`RIGHT_RAIL_MAX_PANES = 2`), each with its own tab strip, active tab and **×** close button (**Close left pane** / **Close right pane**, plus **Close pane** in each pane's active tab right-click menu). Split state (`rightRailSplit`) and secondary tab (`rightRailSecondaryTab`) persist in `ui` preferences. Closing the right pane (via its **×**, the Split toggle, `Ctrl+\`, or its tab menu) keeps the left pane mounted and unmounts secondary pane bodies immediately; closing the left pane promotes the right pane's existing mounted tab instance(s) in place without restarting them (preserving live terminals, browser pages and sandboxes), remembers the closed tab as `rightRailSecondaryTab`, and unmounts the closed left pane's bodies immediately. With a single pane open, **×** closes the workspace rail (the rail toggle button, `Ctrl+Shift+R`, and **Close workspace rail** in a tab's context menu close the whole rail at any time). When split, opening a file in Artifacts (`openInArtifacts`, e.g., from Instructions, Memory, Modified Files or Outputs in the Environment tab) automatically targets pane 2 unless pane 1 is already Artifacts.
- **Maximize.** The header Maximize button expands the right rail (`flex-1`) over the center chat column while keeping the left session sidebar visible; clicking Restore or closing the rail returns to the saved width cleanly without losing chat state.
- **Environment tab & Context/Usage drill-down.** `EnvironmentTab.svelte` shows gateway connection status, active project folder, one-click `AGENTS.md`/`CLAUDE.md` Instructions and `MEMORY.md`/`USER.md` Memory links, Connectors & MCP summary, Context & Usage summary row, Skills Used, Modified Files (with count and diff stats), Outputs, and Background Tasks. The **Customize Sections (`⋮`)** checklist popover persists hidden section IDs as `ui.environmentHiddenSections`. Clicking **Context & Usage** (or the composer context ring popover action, or a message's Usage pill) swaps the pane into `ContextUsageDetail.svelte`, showing the session stats grid, an **Export session** JSON action, and **Raw messages** collapsed by default (zero fetch/render cost until expanded).
- **Tab strip.** `role="tablist"`. `←` and `→` wrap around, and `Home` and `End` jump to the ends. Only the selected tab is in the tab order. In icon-only mode each tab's name is its tooltip and `aria-label`. Tabs never shrink or truncate: if a label is added or renamed, raise the threshold.
- **Overlay mode** (`viewport.compact`: a window narrower than 768 px or shorter than 500 px, see [`compactViewport.svelte.ts`](../src/lib/compactViewport.svelte.ts)). The rail becomes `iris-float absolute inset-0` over the workspace row, under the Settings view, and the main pane behind it is `invisible` so nothing floating in the chat shows through. It has no handle and no preset button. Its labels follow the window width; when they do not fit, the selected tab alone keeps its name. The saved width applies again when the window grows.
- **Body loading states.** While a body loads, its panel shows **Loading…**. A failed import shows **This tab could not be loaded** with **Try again**. A tab id with no registered body shows its `emptyText` and "Not available in this version yet." Every current tab has a body.

### Placement and persistence

- `App.svelte` mounts `RightRailFrame` as a flex sibling of `<main>` inside the workspace row, above the status bar and inside the wrapper that goes `inert` while Settings is open. The frame is `shrink-0` with a pixel width, and the main pane keeps `min-w-0 flex-1`, so the chat measures its column from its own box.
- `App.svelte` owns `railState` (a `RailState` from [`sandboxSessions.ts`](../src/lib/sandboxSessions.ts)) and `rightRailWidth`. `railState.open` and `railState.tab` are the window-wide pair, written with the rest of `ui` as `rightRailOpen` and `rightRailTab` (`currentUi()`); `railState.sandboxUses` holds the sessions that have the Sandbox tab open and is not saved. What the frame gets is `shownRightRail = shownRail(railState, railKey)`, where `railKey` is the key of `railSession` (or `NO_SESSION_KEY`). The state changes only through `setRightRailOpen(open, tab?)`, which applies `setRail` for the session on screen and persists only when the window-wide pair changed, and `handleRightRailWidthChange`. `setRightRailOpen(true, …)` does nothing before the bootstrap has loaded.
- Loading uses `parseRightRailOpen` (open only when the file says `true`), `parseRightRailWidth` (bounded by the minimum and config’s unsigned 32-bit range) and `parseRightRailTab` (an unknown id becomes `artifacts`), then `initialRailState`: the window-wide rail is never open on the Sandbox tab, so a file saved with `rightRailTab: "browser"` starts with the rail closed, and the first `setRightRailOpen(true)` opens the Sandbox for the session on screen. Because a saved open rail is restored at launch, the saved tab's body starts at launch too. For the Terminal tab that means one fresh shell; for the Browser tab, a webview on `about:blank`.
- Entry points: the rail toggle ([`RailToggleButton.svelte`](../src/lib/components/RailToggleButton.svelte): `aria-pressed`, tooltip with the shortcut, marked `data-rail-toggle`), the `app.toggleRightRail` shortcut (registry in [`shortcuts.ts`](../src/lib/shortcuts.ts)), the rail's × button (focus returns to the element marked `data-rail-toggle`), `openInArtifacts`, and the agent sandbox trigger ([Sandbox tab](#sandbox-tab)).
- Exactly one toggle is mounted, at the top right of the main pane next to the edge the rail opens from, never in the top bar: `ChatWorkspace.svelte` and `CronsWorkspace.svelte` render it as the last item of their header when given `railOpen` and `onToggleRail`, and `App.svelte` pins one to the same corner of the view with no session open. The rail applies in all three (Terminal, Browser and Sandbox need no session). The chat header is outside the chat stage, so the floating agent pane and stream pane cannot cover the toggle.

### Tight windows

If the sidebar, 288 px of chat and the 320 px minimum rail cannot all fit, the chat gets the remaining space. In a compact window the full overlay takes over.

## Tab context and App wiring

Every body receives `RightRailTabProps`: `active`, `context` (`RightRailContext`), `rail` and `resizing`. `resizing` is true from the press on the handle until release; the Browser tab uses it to take its native page off screen.

`RightRailContext`, built in `App.svelte`:

| Field | Source | Used by |
|---|---|---|
| `session` | `railSession`: the selected session while the **sessions** view is on screen, otherwise `null` (for example, with Crons open) | all tabs |
| `sessionIsLocal` | `isLocalBaseUrl` of the session's host (`127.0.0.1`, `localhost`, `::1`), the same rule as `deploy::is_local_base_url` | Terminal, Files |
| `project` | `scratchpadProject(session, config.projects)` | Changes scratchpad |
| `projectRoot` | `path` of the configured project whose name matches `session.projectName` (case-insensitive) | Files |
| `insertIntoComposer` | appends a block to the session's draft with `appendBlockToDraft` and focuses the composer. Absent with no session. | Terminal |
| `attachToChat` | sets `railAttachments = { key, files, seq }`, which `ChatWorkspace` adds through `attachProjectEntries`, the same path as the project file picker. A request for a session that is no longer on screen is dropped. Absent with no session. | Files |
| `openSettings(sectionId)` | opens Settings on a section | Sandbox, Browser |
| `sandboxSelection` | `{ selectedId, onSelect }` from `railState` for the session on screen ([Open per chat session](#open-per-chat-session)) | Sandbox |
| `activeRun` | `activeRuns[railKey] ?? null` for the open session | Changes (live tool extraction & refresh on completed file mutations) |
| `sessionHistoryFiles` | Lightweight `SessionTouchedFile[]` extracted in `App.svelte` when `ChatWorkspace` loads or prepends persisted messages | Changes (reuses already-fetched transcript with zero extra `getSessionMessages` round trip) |

To give a tab more context, extend the interface and the `context` object in `App.svelte`. The frame's markup does not change.

Artifacts wiring: `App.svelte` calls `registerArtifactRail(() => setRightRailOpen(true, 'artifacts'))` once, and calls `setArtifactSession({ sessionKey, agentId, cwd })` whenever the session on screen changes. That second call sets the defaults `openInArtifacts` uses for agent, base folder and shelf.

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
- **One shelf per session**, keyed `<agentId>:<sessionId>`, held in memory only, for at most `ARTIFACT_SESSION_LIMIT` (24) sessions in least-recently-used order. The shelf holds names and paths, never content. Shelves are gone when Iris quits.
- **Store.** `artifacts` follows the Svelte store contract.
- **Wording.** `describePreviewProblem` maps a status to a title, detail and retry flag. `artifactDetails` builds the line under the name, for example `Markdown · 12.4 KB`.

### Links in the chat ([`markdown.ts`](../src/lib/markdown.ts), [`ReplyMarkdown.svelte`](../src/lib/components/ReplyMarkdown.svelte))

- The renderer puts `data-artifact-path` on a selectable inline span with an empty keyboard button. Clicks on the label, its nested Markdown and the button resolve to the same span. Paths without a viewer, including folder destinations and inline paths with spaces, can carry `data-reveal-path` for the message menu. Both attributes hold encoded destinations so a label can differ from its target.
- **A link** qualifies (`artifactLinkTarget`) when its target is a path, absolute or relative, in a previewable format. **Inline code** qualifies (`artifactPathFromCode`) when it also has no spaces or shell punctuation, is at most 400 characters, and is absolute or has a folder in front, so a bare `config.json` stays text. A trailing `:12`, `:12:3` or `#L10` is dropped. Fenced code is never linked. Inline code inside a link is never linked either (`linkDepth`): the outer link decides the destination.
- A click calls `openInArtifacts({ agentId, path })`. A relative path is resolved against the **session's working folder (`cwd`)**. There is no fallback to the project folder: with no `cwd`, a relative path is refused as invalid.
- For **Reveal in file manager**, [the chat menu](../src/lib/contextMenus/chat.ts) shares the [Files menu item](../src/lib/contextMenus/files.ts) and desktop command. It captures the session agent, host and working folder at menu time. If the working folder is absent, only an unambiguous project name supplies a base. A missing base disables relative targets. The host must match the agent and run locally.
- Rust rechecks the configured agent and host before resolving a chat path. `selection_target` uses `resolve_local_target`, canonicalizes the result and checks for network paths, private paths and secret files. Only existing regular files and directories qualify. Explorer uses `/select,`, Finder uses `open -R` and other desktops open the parent with `xdg-open`. A filesystem root opens directly. Resolution and launch errors go to the composer.
- A `MEDIA:` file chip opens in Artifacts when its format is previewable, on any host. Otherwise it opens in the operating system's app, which works only for local, allow-listed document types.
- Inside a Markdown artifact the same buttons work, with the document's own folder as the base.

### Viewer ([`ArtifactViewerTab.svelte`](../src/lib/components/ArtifactViewerTab.svelte), [`artifactRender.ts`](../src/lib/artifactRender.ts))

- **Load order.** The body is imported on first show. `artifactRender.ts` (extra highlight.js languages, object URLs, Mermaid glue) is imported only by the viewer. Mermaid itself is imported the first time a document with a `mermaid` block is shown.
- **Only the shown file's content is held.** It is read when its pill is shown while the tab is `active`, and dropped with its object URL when another pill is shown or the body unmounts. Switching rail tabs does not re-read the file. **Reload**, or opening the file again from the chat, does. A load token drops answers for a pill that is no longer shown.
- **Header.** Name (full path as tooltip) and details line. **Preview / Source** for HTML. **Fit / 100%** for images, with natural pixel size added to the details. A language badge for code. **Copy** for any item with text. **Reload** for file items only; a diff has no Reload, and the Changes row is clicked again instead. The [ways out of the viewer](#opening-or-saving-a-file-outside-iris) are icon buttons at the end. In a narrow rail the controls wrap below the name.
- **Markdown** goes through `renderMarkdown` (GFM, highlight.js, DOMPurify) with caching off. Afterwards `renderMermaidBlocks` draws each `mermaid` block at Mermaid's `strict` security level. A block that cannot be drawn keeps its source and gets a note. Mermaid needs literal colours, so `mermaidThemeVariables` reads them from the live theme tokens. Up to 24 pictures referenced by local path are read through the same preview command and swapped in as object URLs. Remote `http(s)` and `data:` pictures are left alone.
- **HTML** is shown in `<iframe sandbox="allow-scripts" srcdoc referrerpolicy="no-referrer">`. Without `allow-same-origin` the page gets an origin of its own: it cannot reach the app's DOM, storage or IPC, open windows, or navigate the top window. **Never add `allow-same-origin`, `allow-top-navigation` or `allow-popups` to this frame**; any one of them gives an agent-written page a way out. To recheck after a WebView or Tauri upgrade, open a page whose script calls `window.parent.__TAURI_INTERNALS__`, `fetch('ipc://localhost/…')`, `window.top.location = …`, `window.open(…)` and `localStorage`, and confirm each one fails and no command runs. Because the page is passed as `srcdoc`, addresses relative to the file do not resolve.
- **The source of a large page is shortened.** A page may be 25 MB, most of it pictures and fonts as base64, and laying that out as text would freeze the window. Above `MAX_SOURCE_CHARS` (2 MB, the size other text files are read up to) `highlightSource` replaces each run of 1024 or more base64 characters with a note of its size, which keeps the markup, the line numbers and usually the colours. What is still over 2 MB is cut, and says so in its last line. The details line says "shortened". The preview and **Copy** always have the whole page.
- **Images and PDF** arrive base64-encoded and are shown through a `Blob` object URL. Images use `<img>`, so an SVG's scripts never run, on a checkered backdrop. PDFs use an `<iframe>` that the WebView's own PDF viewer takes over. That frame has no sandbox and its object URL has Iris's own origin, so **it is only ever given a file the backend read as `application/pdf`**. A file that is named like a PDF but was read as another type (`report.pdf#x.svg`, a symlink to an SVG) gets the `unsupported` state. An image that fails to decode becomes the error state "This picture could not be displayed."
- **Code** is highlighted as one block, with line numbers in a separate sticky column. Above `MAX_HIGHLIGHT_CHARS` (400 000 characters), or for an unknown language, it is shown without colours, and the details line says "shown without colours" when a language was expected.
- **Styling** is in `glass.css` (`iris-artifact-*`) and uses theme tokens only. The HTML frame uses the system colour `Canvas` under `color-scheme: light`, so a page without its own background is not drawn on the dark pane.

### Opening or saving a file outside Iris

A file that is on screen, or that is `too_large` or `unsupported`, can be taken out of the viewer. Other error states offer nothing: there is no file to open, or Iris refuses it. The buttons are in the header, and in the middle of the pane in an error state (`fileActions` in the viewer, `artifactFileActions` in [`artifactsIpc.ts`](../src/lib/artifactsIpc.ts)).

| Where the file is | Desktop app | Browser client |
|---|---|---|
| The computer Iris runs on | **Open in browser** (web pages only) and **Reveal in folder** | **Download** |
| Another host | **Download** | **Download** |

- **Only a click on these buttons runs them.** `open_page_in_browser` is separate from `open_local_media`, which serves the file chips of a chat and keeps refusing web pages (`SAFE_OPENABLE_DOC_EXTS`). Do not call the new command from a link or a chip: a page opened in the browser runs outside the viewer's sandbox.
- **Open in browser** (`open_page_in_browser`) takes `.html` and `.htm` files of a local host, judged on the canonical path, and hands the path to the platform's default handler. It is a desktop command; `iris-web` answers 501.
- **Reveal in folder** is `open_workspace_folder` with a `selectHostId`, as in the [chat menu](#links-in-the-chat).
- **Download** (`download_workspace_file(agentId, path, base?)` → `{ url, name }`) offers a file of any format and size. The path passes the same checks as a reveal, so the files a preview refuses are refused here too. The address is a one-hour grant of the [media registry](../TECHNICAL-GUIDE.md#audio-and-video-streaming) that streams the file from disk or through the plugin. It is always sent as an `application/octet-stream` attachment, so a page is never rendered on Iris's own origin. An empty file is refused.
- `startDownload` in [`saveFile.ts`](../src/lib/saveFile.ts) starts it: a link with `download` in a browser, a hidden frame in the desktop app. There the address is on another origin than the interface, and a link to an answer that is not a download would replace the interface. The desktop app then reports it like [any other download](conversation.md#inline-media-in-replies).
- A failure is shown in a line under the header until another file is shown.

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

1. `file://` is stripped. The path must be non-empty, at most 4096 characters and free of NUL. Network (UNC) paths are refused, so a link in a reply cannot make the computer authenticate to a file server.
2. `~` is the home folder. A relative path is joined to `base`, which must be absolute; without a base the answer is `invalid` with "This path is relative and the session has no project folder to look in." Drive-relative forms (`C:name`, `\name`) are refused instead of guessed.
3. The path is canonicalized, and every later check uses the canonical path.
4. Refused as `denied`: anything inside `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`; `.env` and `.env.*`; `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`; `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.kdbx`, `*.keystore`, `*.jks`. A folder is `invalid`.
5. The class comes from the canonical extension (`classify_preview`): image or PDF bytes, a web page, known binary formats refused, everything else tried as text.
6. The file is opened once. Size is checked on that handle, and the read is capped at limit + 1 byte, so a file that grows cannot pass. The limit depends on the class (`preview_limit`):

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

The file tree of the folder the session on screen works in. Source: [`fileExplorer.ts`](../src/lib/fileExplorer.ts) (tests in [`fileExplorer.test.ts`](../src/lib/fileExplorer.test.ts)), [`fileExplorerIpc.ts`](../src/lib/fileExplorerIpc.ts), [`FileExplorerTab.svelte`](../src/lib/components/FileExplorerTab.svelte) (tests in [`fileExplorerTab.svelte.test.ts`](../src/lib/components/fileExplorerTab.svelte.test.ts)), [`FileExplorerIcon.svelte`](../src/lib/components/FileExplorerIcon.svelte).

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
- **Row buttons** (on hover or focus): **Open in Artifacts** (only for files that are not `unsupported`; an unknown kind is tried as text), **Attach to chat** (disabled with no chat, tooltip "Open a chat to attach files"), and **Copy relative path**.
- **Context menu:** the shared right-click menu, with the items of `fileEntryMenuItems` in `contextMenus/files.ts`: **Open in Artifacts** (files), **Attach to chat**, **Copy path**, **Copy relative path**, **Show only this folder** (folders) and **Reveal in file manager** (the folder itself, or the folder a file is in). The tab does not rename or delete files, so the menu has no such items.
- **Open in Artifacts** calls `openInArtifacts({ path, agentId, base: null })` with the entry's full host path.
- **Attach to chat** sends one `RailAttachment` `{ path: relative, name, kind, size, hostPath }`. The file or folder becomes a reference chip; nothing is copied or uploaded.
- A short status line confirms copies and attachments, for example "Copied the relative path".

### Backend (`workspace_files.rs`)

| Command | Local host | Remote host |
|---|---|---|
| `list_workspace_dir(agentId, path)` → `DirListing` | `list_local_dir`: `std::fs::read_dir`, one level | `GET /api/iris/fs/tree?path=` |
| `workspace_git_status(agentId, path)` → `GitStatusOutcome` | `local_git_status` | `GET /api/iris/fs/git-status?path=` |
| `open_workspace_folder(agentId, path, selectHostId?, base?)` | Files opens a validated folder. Chat supplies `selectHostId` to reveal an entry relative to `base` or by absolute path. | Refused for remote hosts and mismatched host IDs |

- **Listing.** Statuses are `ok`, `missing`, `denied`, `invalid`, `no_bridge`, `unreachable`, `error`. Entries carry `name`, `path` (full host path), `kind`, `size` and `hidden`. Folders come first, then each group is sorted by name, case-insensitively. At most `MAX_DIR_ENTRIES` (2000) are returned, with `truncated` beyond that. Whether a link is a folder is decided by its target; whether it is hidden, by the link itself.
- **Path safety** (`resolve_local_folder`): absolute paths or `~` only. Relative, UNC, NUL-containing and over-length paths are `invalid` without touching the disk. Checks run on the canonical path, so `..` or a link cannot reach a refused folder (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker` → `denied`). A file path is `invalid`. The tree is not confined to the session's folder.
- **Git status:** `status --porcelain=v1 -z --untracked-files=normal -- .`, run [sealed](#sealed-git), with a 10 s limit and a 4 MB output cap; at most 5000 entries are returned. `parse_porcelain_status` strips the prefix, skips a rename's origin record, and maps codes to `modified`, `added`, `untracked` or `deleted`; conflicts count as `modified` and ignored files are dropped. An untracked folder is one entry with `dir: true`. Outcomes are `ok`, `not_a_repo` (also for a missing or refused folder), `unavailable` (git missing or too slow, remote unreachable, or no route) and `error`. Anything but `ok` shows no dots and no message.
- In `iris-web`, `open_workspace_folder` answers 501, and the button is disabled with "Opening the file manager needs the Iris desktop app". For a remote host it is disabled with "This folder is on another computer".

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

**Rule: no timer.** Git status is read when the tab is first shown, on **Refresh**, when a file-mutating tool finishes during a live run (`completedMutatingToolCount`), and when a turn of the session finishes (`turnJustFinished`: the status was working and no longer is). A read that falls due while another tab is on screen is marked stale and runs when the tab is shown again. A change of session or folder clears the list and in-flight diff requests.

### Scope toggle (`This session` vs `Repo`) and session file extraction

- **Segmented toggle.** The header uses `.iris-artifact-segmented` with **This session** (default) and **Repo**. The selected mode is remembered in module state across session switches and rail reopenings, defaulting to **This session**.
- **Extraction (`sessionChanges.ts`).** Inspects persisted session messages (reused from `ChatWorkspace`'s loaded transcript via `context.sessionHistoryFiles` — including `hasMore`/`nextCursor` pagination metadata — with on-demand backward cursor backfill via `changesApi.loadSessionMessages` when `This session` is visible on sessions exceeding 200 messages, discarding raw message text immediately after extracting each page up to 20 pages / 4,000 messages and noting any cap) merged with live `context.activeRun` tool calls (deduplicated by tool call id). Manual **Refresh** merges newly discovered tool calls on top of existing host and backfilled history so it never drops earlier loaded pages. Recognizes file-mutating tools (`write_file`, `create_file`, `edit_file`, `replace_file_content`, `multi_replace_file_content`, `delete_file`, `remove_file`, `move_file`, `rename_file`, `patch`, `apply_patch`, etc., including V4A `*** Update/Add/Delete/Move to` and unified diff headers), skips read-only and failed tool calls, deduplicates repeated edits (preserving `editCount` and latest `action`), normalizes Windows/POSIX slashes, and matches paths case-insensitively on Windows and exact-case on POSIX.
- **Cross-reference (`reconcileSessionChanges`).** Session-touched paths present in git `SessionChanges.files` display their exact git `ChangeKind` badge and `+added / −deleted` counts and open their unified diff in Artifacts. Session-touched paths absent from git's dirty list (non-git folder, outside the repo root, or already committed during the session) remain listed with a quiet action badge (`W` / `E` / `R` / `D`) and `file` / `committed` / `deleted` tag; clicking opens the workspace file preview via `openInArtifacts` (or displays an inline notice when deleted).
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
  - *Not covered.* Missing objects of a partial clone are not fetched: if the diff stat needs one, git ends it without output, so no tracked file has counts, and the diff of that file is an `error`. `git replace` objects are ignored. A `.git` file, a link inside `.git` or `objects/info/alternates` can still lead to another repository on this computer, whose committed files are then compared with this folder. `include.path` and `objects/info/alternates` can name a place on a network share, which git then contacts.
  - *Also set:* no console window, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GIT_LITERAL_PATHSPECS=1`, `GIT_NO_LAZY_FETCH=1`, an empty `GIT_ALLOW_PROTOCOL`, and `-c core.quotepath=false -c core.fsmonitor=false -c color.ui=false -c safe.bareRepository=explicit`, plus `--no-ext-diff --no-textconv` on diffs.
- **A diff** (`read_local_diff`). `path` and `oldPath` must be relative, below the root, with no `..`, drive or root part (`is_safe_repo_path`). A tracked file runs `git diff <base> -- [oldPath] path`. An untracked file is first checked as a file under 2 MB, then runs `git diff --no-index -- /dev/null path`, which exits 1 when the files differ. A file the Artifacts tab would refuse (judged by its name in the repository and by where a link leads) is still listed, but its diff is `denied`, so its content never reaches the webview. Whitespace-only output is `empty`.
- **Showing a diff.** A click calls `openInArtifacts({ title: '<name> (diff)', text, formatHint: 'diff', id: 'diff\n<root>\n<path>', sessionKey })`. Opening it again replaces the pill's text. While a diff loads, the row says **Opening…** and every row is disabled. A refused or failed diff appears as an inline alert above the list.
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

- **Events.** Output arrives as `iris://terminal-data { id, data }` and the end as one `iris://terminal-exit { id, exitCode }` (`null` when the system reports none). `Utf8Chunker` holds back a character split across two reads.
- **Desktop app only.** The module is compiled with the `desktop` feature, its commands are not in the web server's command table, and its events go straight to the webview (`AppHandle::emit`), not through the event stream served to browser clients. A browser client could otherwise open a shell on the server's computer. In the browser the tab says the terminal is part of the desktop app (`terminalAvailable()`).
- **`TerminalManager`** maps ids to sessions (controlling end, writer, killer). Removing a session from the map ends it: `Session::drop` kills the process unless it already exited, and dropping the controlling end closes the PTY, which also ends whatever the shell started. `kill`, `kill_all` and dropping the manager all go through that path. Each shell has two threads. One reads output until the PTY closes. The other waits for the process, removes the session, waits up to 750 ms for the last output, and then reports the exit, so the exit notice always follows the output.
- **Exit of Iris.** `run()` handles `RunEvent::Exit` with `kill_all`. If Iris ends without that event (a crash or forced kill), the OS closes the PTYs with the process, which ends the shells.
- **Folder and shell.** A requested folder must exist on this computer, otherwise the spawn is rejected with "The folder … does not exist on this computer." With no `shell`, Windows runs `pwsh.exe` if it is on `PATH`, otherwise `powershell.exe`; other systems run `$SHELL`, otherwise `/bin/sh`. The shell inherits Iris's environment plus `COLORTERM=truecolor`, and outside Windows `TERM=xterm-256color`. At most `MAX_TERMINALS` (16) shells run at once. Sizes are clamped to 2–1000 cells.

### Terminal frontend

- **Start folder** (`terminalStartFolder`): the session's `cwd`, else its `gitRepoRoot`, when the session's host is this computer. Otherwise (no session, no folder, or a remote session) it is the home folder. Unlike the Files tab, there is no fallback to the configured project folder. For a remote session the tab shows: "This session's agent runs on another computer. Shells opened here run on this computer and start in your home folder."
- **No remote shells.** Iris has no SSH target setting for a host, so the tab offers no SSH shell. Adding one needs that setting first; `terminal_spawn` already accepts a program.
- **Loading.** The component imports `@xterm/xterm`, `@xterm/addon-fit` and the stylesheet on mount, and registers both event listeners before the first shell starts. A failed import shows "The terminal could not be loaded" with **Try again**.
- **Sub-tabs.** The first show opens one shell. **+** ("New shell in <folder>") opens another in the start folder at that moment. A sub-tab's title is the folder name, with ` 2`, ` 3`… added for repeats, or "Shell". Its tooltip is `<cwd> · <shell>`. The strip supports `←`/`→`, and `Delete` closes the focused sub-tab. A hidden sub-tab keeps its terminal and shell. Output that arrives before `terminal_spawn` answers is buffered and written once the id is known. A shell that ends on its own keeps its sub-tab, marked **(ended)**, with "Shell ended with exit code N." on the last line. A spawn failure shows the reason and **Try again**. With every sub-tab closed, a **New shell** button appears.
- **Terminal options:** font size 13, 5000 lines of scrollback, blinking cursor, transparent background over `--glass-code-bg`, font `--font-mono`.
- **Theme** (`terminalThemeFrom`, `TERMINAL_THEME_TOKENS`). Every terminal colour is a theme token. The component resolves tokens through `getComputedStyle` on a probe element, and re-applies them when the root's `data-theme`, `class` or `style` changes, or when the system colour scheme or contrast preference changes. A theme must define every token in the map; `terminal.test.ts` checks `dusk.css`.
- **Keys.** Key presses inside a terminal do not reach the app's shortcuts, except `app.toggleRightRail`, which still closes the rail. `Ctrl+C` copies when text is selected and interrupts otherwise. `Ctrl+Shift+C` always copies. `Ctrl+V` pastes through the webview's paste event.
- **Toolbar.** **Clear** empties the screen and scrollback of the shown terminal. **Send selection to chat** is enabled only with a selection and an open session. `fencedCodeBlock` trims terminal padding and picks a fence longer than any backtick run, and `insertIntoComposer` appends the block to that session's draft. Nothing is sent.

## Browser tab

One web page in a real browser engine inside the Iris window, with sign-ins that persist. Tab id `web`. It runs on Windows only. The desktop app on macOS and Linux, and the web app, explain this in the tab and in Settings → Browser. Source: [`browser.rs`](../src-tauri/src/browser.rs), [`browserPane.ts`](../src/lib/browserPane.ts) (tests in [`browserPane.test.ts`](../src/lib/browserPane.test.ts)), [`browserPaneIpc.ts`](../src/lib/browserPaneIpc.ts), [`BrowserTab.svelte`](../src/lib/components/BrowserTab.svelte) (tests in [`browserTab.svelte.test.ts`](../src/lib/components/browserTab.svelte.test.ts)), [`BrowserSection.svelte`](../src/lib/settings/BrowserSection.svelte) (tests in [`browserSection.svelte.test.ts`](../src/lib/settings/browserSection.svelte.test.ts)).

### Browser constraints

- **The page gets no Iris commands.** Three independent layers each block a remote page:
  1. The pane's webview (label `web-pane`) is in no capability, and `capabilities/default.json` grants only to the webview `main` (`"webviews": ["main"]`, not `"windows"`, because the pane is a second webview of the same window).
  2. `main_webview_only` in [`lib.rs`](../src-tauri/src/lib.rs) wraps the command handler and rejects any webview whose label is not `main` before a command runs. Tauri itself lets an app command through from a page it counts as local without consulting capabilities.
  3. The pane refuses to navigate to Iris's own origins (`AppOrigins`: `tauri.localhost`, the `tauri:`, `ipc:` and `asset:` schemes, and in a dev build the dev server), so it can never become such a local page.

  Tauri injects `window.__TAURI_INTERNALS__` into every webview, so the object exists in the page, but every call through it is refused.
- **Its own data folder.** The engine profile is `<browser root>/profile`. The browser root is `browser/` in the machine-local data directory (`%LOCALAPPDATA%\iris\Iris\data\browser` on Windows, so a large cache never roams), or `browser/` beside the config file when `IRIS_CONFIG_PATH` is set, so a test window keeps its own sign-ins. `WEBVIEW2_USER_DATA_FOLDER` is lifted while the pane's engine is created.
- **Nothing the interface draws is ever under the page.** The page is a native child webview above the interface; CSS cannot draw over it. It is taken off screen whenever something must appear there ([Hiding](#hiding)). Any new floating surface must carry `iris-float`, and any modal `iris-modal-backdrop`.
- **Closed rail, no engine.** The webview exists only while the body is mounted. Closing the rail closes it and waits for the engine processes to exit.
- **Extensions are opt-in.** Changing the enabled set restarts the pane and preserves its session cookies. See [Browser extensions](#browser-extensions).
- **Only `http://` and `https://` pages, and never a silent download.**
- **The engine's "save password" prompt is off** (`IsPasswordAutosaveEnabled`).

### Architecture and lifecycle

- **Child webview, not a second window.** The page is created with `Window::add_child`, behind Tauri's `unstable` cargo feature (enabled only by the `desktop` feature, together with `webview2-com` and `windows-core` at the versions Tauri's runtime uses). A child webview is clipped to, moves with and is destroyed with the main window. An aligned top-level window would need re-positioning on every move and z-ordering by hand. With `unstable`, Tauri creates the main webview as a child that fills and resizes with the window; nothing else changes for it.
- **Engine access.** Whatever Tauri's `Webview` does not offer (history state, title, focus events, the password setting, clearing data, extensions, engine exit) goes through WebView2 COM inside `Webview::with_webview` on the main thread, in `mod engine` (`#[cfg(windows)]`, with a stub elsewhere). Completion callbacks are bridged to async code with one-shot channels and a time limit.
- **State.** `BrowserPane` (managed state) holds the webview handle, `attached`, engine options, last bounds and visibility, the next address, and the last `PaneSnapshot`. A `tokio` mutex (`lifecycle`) serialises create, destroy, restart and temporary engines.
- **Events.** `iris://browser-state` carries a `PaneSnapshot { open, url, title, loading, canGoBack, canGoForward }`. `iris://browser-notice` carries `{ kind: download_blocked | scheme_blocked | own_address_blocked, url }`.
- **Lifecycle:**
  1. On first show the body asks `browser_support`, then calls `browser_open(bounds, false)` once the placeholder has a size. The webview is created hidden, on the address it last showed in this run of Iris, or on `about:blank`.
  2. A placement effect calls `browser_place(bounds | null, visible)` whenever the rectangle or hide reason changes, never repeating an unchanged placement.
  3. Switching tabs keeps the body and engine alive and hides the page.
  4. Closing the rail calls `browser_close`. `engine::destroy` waits up to 5 s for `BrowserProcessExited`, so the profile folder is free before the next engine starts. Quitting Iris destroys the child with its window.
  5. The address is remembered while Iris runs, not across restarts.
- **Commands:** `browser_support`, `browser_open { bounds, visible }`, `browser_close`, `browser_place { bounds, visible }`, `browser_navigate { url }`, `browser_back`, `browser_forward`, `browser_stop`, `browser_reload`, `browser_open_external { url? }`, `browser_clear_data`. All are desktop-only and `main`-only.

### Hiding

`BrowserTab.svelte` measures a placeholder (`getBoundingClientRect` on a `ResizeObserver`, window resize and device-pixel-ratio change). `paneBounds` rounds edges inwards to whole CSS pixels. Rust places the webview in logical coordinates. The placeholder keeps 4 px clear of the rail's resize handle. `paneHideReason` returns the first reason that applies, in this order:

| Reason | When |
|---|---|
| `tab` | Another rail tab is showing. |
| `window` | The document is hidden (minimised). |
| `inert` | An ancestor is `inert`, which happens while Settings is open. |
| `resizing` | The rail's handle is held, from the press on. |
| `cover` | The tab shows its start screen or a message (the page is `about:blank`, or not opened yet). |
| `size` | The placeholder is under 40 px in either direction, or not measured yet. |
| `overlay` | An element with `iris-float`, `iris-modal-backdrop` or `iris-drag-overlay` that does not contain the placeholder overlaps it or comes within 8 px. |

Floating surfaces are added and removed rather than hidden with CSS, so a `MutationObserver` on `document.body` finds them. While at least one exists, its rectangle is re-read once per animation frame. With none there is no frame loop, and all observers run only while the tab is on screen. Hiding takes one IPC round trip; the interface never waits for it. If the hidden page had keyboard focus, `place` returns focus to the main webview. A short note takes the page's place while it is hidden.

### Navigation, new windows, downloads

- **Address field** (`normalizeAddress`). `http(s)://…` is used as typed. Any other scheme is refused with a sentence. A host name (with optional port and path) gets `https://`, except `localhost`, `[::1]` and the IPv4 addresses `127.*`, `10.*`, `192.168.*` and `172.16–31.*`, which get `http://`; a name such as `10.example.com` is not one of them. Anything else becomes a web search at `https://duckduckgo.com/?q=`. `Esc` restores the address on screen. `parse_address` in Rust is the gate behind this: `http`/`https` only, and never an Iris address.
- **Every navigation** passes `destination_for`. `http`, `https` and `about:blank` stay in the pane; extension pages do too, but only with extensions enabled. Iris's own addresses and other schemes are refused with a notice. A cancelled navigation never reports `loading`.
- **New windows** (`window.open`, `target="_blank"`) are denied, and their address opens in the pane under the same rules. A request for an empty window is denied and nothing else happens.
- **Downloads are cancelled** at the engine's download-starting event and reported as `download_blocked`, with **Open in system browser**. The tab has no downloads list, and the embedded engine runs without the reputation check a full browser applies to downloads, so the file is left to the system browser.
- **Toolbar:** Back, Forward, Reload (Stop while loading), address field ("Enter an address or search"), **Open in system browser** (current page; `http`/`https` only). Start screen: "Enter an address above to open a page…" with **Browser settings**.

### API for other Rust modules

| Function | Purpose |
|---|---|
| `browser_root(app)` | Folder for everything Iris keeps for the Browser tab. A module stores its files in a sub-folder here, beside `profile/`. |
| `data_dir(app)` | The engine profile folder. |
| `engine_options` / `set_engine_options` | `{ extensions_enabled, extension_dirs }` for the next engine start. Default: off, no folders. |
| `restart(app, options)` | Closes the webview, waits for the engine to exit, and recreates it with `options` on the same page. |
| `navigate(app, url) -> bool` | Sends the page to `url` (caller trusted). Returns `false` when the tab is not mounted; the address then becomes the next start page. |
| `set_cookies`, `cookies` | Write or read the pane's cookie store. |
| `set_cookies_each(app, cookies)` | Writes cookies one by one and reads the store back. For each cookie it answers `Stored`, `NotStored`, `NeedsOpenTab` or `Expired`. See the rules below. Used by the sign-in import. |
| `clear_browsing_data(app)` | Deletes cookies, site storage and cache of the profile and reloads a page on screen. Other folders in the browser root are untouched. |

Cookie and clear functions work whether or not the tab is mounted. Without a page, `with_engine` starts a hidden webview on `about:blank`, runs the task and destroys it, even when creation or the task failed.

`set_cookies_each` rules:

- The engine acknowledges a write before storing it and silently drops cookies it rejects. The read-back is what makes the count true, and what keeps a temporary webview alive until writes land. If the read-back fails, the call fails and says some cookies may have been written.
- A session cookie (no expiry) is written only while the tab's own webview is attached. Otherwise the answer is `NeedsOpenTab`: in a temporary webview it would replace a lasting cookie of the same name and then vanish with that webview.
- Expiry is checked against the clock at the moment each cookie is written. A cookie within `COOKIE_EXPIRY_MARGIN_SECONDS` (60) of expiry is `Expired` and not written, because the engine treats an expired cookie as an instruction to delete the stored one.
- The whole batch runs on the main thread (`run_on_main_thread`). A write issued from a worker thread would be queued and run later.

Today only the sign-in import calls this API from outside the module.

### Settings → Browser

The page shows the description card and the data folder (`browserSupport().dataDir`), then the **Import sign-ins** entry, then **Clear browsing data** and the **Extensions** section. Clearing asks first ("Clear browsing data?", destructive), then reports "Browsing data cleared. Every site is signed out." or the error. Opening the page does not start the engine. Where the browser is unavailable, the page shows the same sentence as the tab.

## Browser extensions

[Browser extensions backend](../src-tauri/src/browser_extensions.rs) owns the store and coordinates [the browser engine](../src-tauri/src/browser.rs). The [Settings section](../src/lib/settings/BrowserExtensionsSection.svelte) edits the list; the [toolbar menu](../src/lib/components/BrowserExtensionsMenu.svelte) opens pages. Both use [the IPC adapter](../src/lib/browserExtensionsIpc.ts) and [shared presentation rules](../src/lib/browserExtensions.ts). Windows desktop only. No store client, bundled add-on or automatic updater.

### Import and identity

- `browser_extensions_add` opens the native folder or ZIP chooser. Cancellation returns null. Copy into `extensions/.incoming-<id>/` under the browser root; validate, rename to a generated 16-hex-digit folder and publish in `extensions/index.json`. The engine never depends on the original. A ZIP may include one wrapping directory. Extraction and copying reject unsafe paths and links and enforce 20,000 files and 512 MiB on actual output. The manifest and localized message files have separate 1 and 8 MiB bounds.
- Validate manifest version 2 or 3, name (including locale lookup), version, key and declared pages. Normalize relative popup and options paths within the extension; do not expose missing targets. A fixed manifest key gives a stable engine identity; reject a second copy even if the first is disabled. Without a key, distinct copies can have distinct identities. The store ID is not the engine ID. Ambiguous engine IDs cannot be used to open pages.
- `browser_extensions_list` reads the versioned index in saved order. It records `enabled`, learned `engineId` values and retired IDs. Missing index with surviving copies permits recovery disabled, not automatic activation. Do not partially interpret a corrupt index: membership controls deletion as well as loading. `browser_extensions_remove` commits the list before releasing engine handles and removing the private copy, with bounded retries. A leftover folder is reported; browser profile data may outlive removal. Clearing site data does not uninstall extensions.

### Changing a running pane

1. Serialize add, `browser_extensions_set_enabled` and remove. Compare old and new engine options. A changed active set requires a fresh engine on the same profile; a closed pane defers loading. Under the lifecycle lock, keep the open pane’s session cookies in Rust memory during the restart. This prevents imports or clearing site data from racing the handoff. Preserve the previous address unless it belonged to an unloaded extension. A successful store edit and a failed restart are distinct: show the saved list and `paneError`, not an invitation to add a duplicate.
2. Start on a blank page. Under the pane lifecycle lock, recheck the index, load approved folders and record reported IDs immediately. Reconcile the profile against wanted and forbidden IDs before releasing navigation. If IDs cannot be determined, avoid destructive cleanup based on an incomplete set. An unverifiable forbidden extension or failed forbidden removal closes the engine. Keep the address for **Try again**. A temporary blank engine for import or clearing data must not consume it. An interrupted load that never reports an ID limits later matching of that copy.
3. Restore session cookies before navigating, even when removing the last extension. WebView2’s in-process API preserves the leading dot on a domain, flags and partition keys. `session_for_restart` excludes persistent cookies and opaque partitions whose scope cannot be reproduced safely. A failed handoff closes the engine. No cookie values reach the interface or logs.
4. Distinguish an unanswered load from confirmed refusal. Read `extension_load` and the last completed engine result without substituting a previous result for a still-pending current engine. `ExtensionChange` reports saved entries, pane state, subject, refused entries, leftover directory, failure and pending status. Settings retries pending results across reopenings. `browser_extensions_menu` lists enabled entries and reports loading or refusal; `browser_extensions_open` resolves the selected popup or options page using the loaded engine identity, not an arbitrary URL. It navigates the same pane. Extension welcome pages can replace the current page; toolbar badges and side panels have no native surface.

[Menu tests](../src/lib/components/browserExtensionsMenu.svelte.test.ts), [Settings tests](../src/lib/settings/browserExtensionsSection.svelte.test.ts) and Rust tests cover persistence, identity, pending states, lifecycle and failures. For a native check, use an isolated browser profile and an inert test extension. Check disabled recovery, removal, pending display and back navigation as well as successful loading. Verify existing and imported sign-ins on the first page load after adding the first extension and removing the last. Do not infer compatibility with every extension from manifest validation.

## Import sign-ins

**Settings → Browser → Import sign-ins…** copies cookies from another browser on the same computer into the Browser tab's cookie store, for the sites the user chooses. It runs on Windows only; elsewhere `browser_import_sources` answers `available: false` with a sentence. Saved passwords, history and bookmarks are never part of it. Source: [`browser_import.rs`](../src-tauri/src/browser_import.rs), [`browserImport.ts`](../src/lib/browserImport.ts) (tests in [`browserImport.test.ts`](../src/lib/browserImport.test.ts)), [`browserImportIpc.ts`](../src/lib/browserImportIpc.ts), [`BrowserImportEntry.svelte`](../src/lib/settings/BrowserImportEntry.svelte), [`BrowserImportDialog.svelte`](../src/lib/components/BrowserImportDialog.svelte) (tests in [`browserImportDialog.svelte.test.ts`](../src/lib/components/browserImportDialog.svelte.test.ts)).

### Import privacy rules

- **Never decrypt another program's storage.** Chromium browsers on Windows encrypt their cookie files with a key bound to the browser. No code opens those files, reads that key or calls an OS decryption function, and no such route may be added. A test scans the module's own source for the names such a route would need.
- **The debugging switch belongs to the user.** Iris never turns it on, never starts the user's browser and never passes it a flag. It makes one connection with one call per import. An error is shown, not retried.
- **Only the user's browser is asked.** The browser's port file can be left over from an earlier run, and all accounts of a computer share its local ports. After connecting and before sending anything, Iris looks up the process at the other end in the system's connection table. The process must hold both the connection and the listening socket. It must also either run under the same Windows account as Iris and have started before that socket was bound, or be the browser of the chosen data folder: it has the folder's `lockfile` open, and the socket was bound before `DevToolsActivePort` was written. The second way covers a browser that runs as administrator, whose account Iris cannot look up. If neither can be confirmed, the read ends as `unreadable`.
- **Filter before write.** Everything read is filtered to the chosen sites before any cookie reaches the engine.
- **Memory only.** Cookies are held in Rust (`ImportState`, managed state) between the site list and the write. Nothing is written to disk except the pane's own cookie store, and the Firefox file is never copied. Held cookies are dropped after the write, when the dialog closes or goes back, when a newer read starts, when a write names a list that is no longer held, and `HOLD_LIMIT` (10 minutes) after the read.
- **No cookie leaves the module** except into the pane's store. The interface gets site names and counts, errors carry fixed sentences, and the two log lines carry counts only. `ImportedCookie`'s `Debug` output omits the value.
- **The result says "copied", never "signed in".** Some sites bind a session to a key held by the browser that created it.

### Source and destination boundaries

The import dialog enumerates supported installed browsers and works with the default profile. The browser controls Chromium access. Explain before the read that the browser may return its full cookie list without another prompt. Distinguish a browser that is unavailable from a refusal, timeout or unreadable result. The Firefox reader refuses a snapshot when pending changes could make it stale; a stale read could restore a signed-out session. Do not modify the source, include private or container sessions, or turn partitioned cookies into unrestricted ones.

The user chooses sites after seeing counts and sensitive-site labels. Filter before writing, recheck expiry and preserve host scope and security attributes. An attachment to the actual Browser pane is required for session-only entries: temporary engines would discard them at shutdown. Closing the rail or quitting ends them. Changing extensions preserves them. Partial completion is distinct from refusal; a count is not proof of a valid login. A page already open may need a reload.

### Commands and dialog

The desktop adapter separates discovery, request start, consent and reading, selection, import, cancellation and disposal. The single-use selection expires; the web dispatcher does not expose these commands. All are desktop-only and `main`-only. Errors are `{ kind, message }`, with `kind` one of `unavailable`, `unknown_source`, `not_running`, `debugging_off`, `declined`, `timed_out`, `no_cookies`, `unreadable`, `cancelled`, `busy`, `expired`, `nothing_selected`, `write_failed`.

**Cancelling names a request, and a cancelled request never reads.** `cancel(n)` covers request `n` and every older one, through a single `cancelled_through` number: a running read is stopped, held cookies are dropped, and a read that has not begun never will. A later request is never touched. Cancellation is checked after detection, after the port file is read and immediately before the one connection (nothing awaited in between), and inside the queued Firefox work before the database opens. Cookies are held only through `publish(id, …)`, under the same lock cancellation takes.

The dialog is a portal-rendered `iris-float` panel in an `iris-modal-backdrop`, so the Browser tab's page is off screen while it is open. Its phases are `loading` ("Looking for browsers…"), `choose` (browser radio pills, per-browser steps, **Cancel**, **Read sign-ins**), `reading` (a waiting sentence and **Cancel**), `sites` (**Filter sites**, **Select all**, **Select none** acting on the rows shown, per-site label and count, **Back**, **Import N sites**), `writing` ("Importing…", close disabled), and `done` (headline, per-site results, notes, **Done**). Closing at any phase except `writing` cancels its own read or drops its own list. A request number that arrives after **Cancel** is never used or cancelled, and an answer for a cancelled read is ignored and dropped by its token. The entry row asks the backend nothing until its button is pressed.

## Sandbox tab

Shows a remote browser or desktop the user runs themselves (noVNC, Kasm, a browser in Docker, any self-hosted remote browser), so sign-ins stay in the user's environment. Tab id `browser`. Iris stores a name, address, description, display mode and optional agent tool names per sandbox (`config.sandboxes`), never credentials. Source: [`sandboxes.rs`](../src-tauri/src/sandboxes.rs), [`sandboxes.ts`](../src/lib/sandboxes.ts) (tests in [`sandboxes.test.ts`](../src/lib/sandboxes.test.ts)), [`sandboxesIpc.ts`](../src/lib/sandboxesIpc.ts), [`SandboxBrowserTab.svelte`](../src/lib/components/SandboxBrowserTab.svelte), [`SandboxForm.svelte`](../src/lib/components/SandboxForm.svelte), [`SandboxSetupGuide.svelte`](../src/lib/components/SandboxSetupGuide.svelte), [`SandboxesSection.svelte`](../src/lib/settings/SandboxesSection.svelte) (surface tests in [`sandboxSurfaces.svelte.test.ts`](../src/lib/components/sandboxSurfaces.svelte.test.ts)).

### Sandbox constraints

- **No address is built into Iris.** Every address comes from `config.sandboxes`. Starter cards use `example.com` patterns and `http://localhost:6901`.
- **Only `http://` and `https://`.** `validate_sandbox_url` is the single gate for create, update, connection test, sandbox window and system browser. It also refuses user names and passwords in the address and a `password` query parameter. Addresses are capped at 2048 characters. `sandboxUrlError` repeats the rules in the form, and `safeSandboxUrl` is applied again just before an address reaches the frame.
- **Never a blank frame.** The frame mounts only after a connection test has passed (`sandboxView`). A sandbox that is down, refuses framing or has no usable address gets a sentence and a button.
- **Closed rail, nothing loaded.** The body is lazy, and closing the rail removes the frame.

### Rust

- **List edits:** `create_sandbox`, `update_sandbox`, `rename_sandbox`, `remove_sandbox`. Names are unique (case-insensitive) and at most 60 characters. Descriptions are at most 200. At most 24 sandboxes. `agentTools` is trimmed, deduplicated, at most 20 entries of at most 100 characters. Errors are `SettingsError` with per-field messages (`name`, `url`, `description`, `agentTools`). An update without `displayMode` or `agentTools` keeps the saved value.
- **Commands:** `sandboxes_list`, `sandboxes_create`, `sandboxes_update`, `sandboxes_rename`, `sandboxes_remove`. Each saves through `workspace_settings::apply_and_save`, answers with the new list, and emits `iris://sandboxes-changed`. That event is separate from `iris://config-changed` on purpose: the config event makes `App.svelte` reload sessions and host health, which a sandbox change does not need.
- **Connection test** (`probe_sandbox`, command `sandboxes_test_connection { url, embedderOrigin }`): one `GET` with a 4 s connect and 8 s total timeout, redirects followed, body not read. Outcomes are `reachable`, `server_error` (HTTP 5xx), `unreachable` and `invalid_url`. A 401 or 403 counts as reachable (a protected sandbox); a 404 is reachable with a note. The result carries `displayMode`, a `reason` code and `message` (`frame_reason_text`).
- **Untrusted certificates.** When an `https://` request fails for a reason other than a timeout, it is repeated once with certificate checks off. If that answers, the result is `reachable`, `window`, reason `untrusted_certificate`: a frame with a certificate error stays blank, while a window shows the webview's own warning. Only the request line is sent on the second request.
- **Framing verdict** (`frame_verdict`, pure). The embedder origin is the webview's `window.location.origin`, only compared, never fetched.
  1. Iris served over `https://` and a non-loopback `http://` sandbox: `window` (`mixed_content`).
  2. A `Content-Security-Policy` with `frame-ancestors` decides alone, ignoring `X-Frame-Options`. Every comma-separated policy must allow the embedder, and only the first `frame-ancestors` per policy counts. A source matches on `*`, on a scheme (`http:` also covers `https:`), on `'self'` with the same origin, or on a host source with matching scheme, host (`*.` wildcard) and port. No match: `window` with `frame_ancestors_none`, `_self` or `_other`.
  3. `X-Frame-Options: DENY` gives `window`. `SAMEORIGIN` gives `window` unless the origins are equal. `ALLOW-FROM` and unknown values are ignored.
  4. Otherwise `embedded`. `Content-Security-Policy-Report-Only` is not read.
- **Sandbox window** (`sandboxes_open_window { sandboxId }`, desktop only, `async` because creating a window from a synchronous command deadlocks on Windows). It reads the address from config, never from the webview, and opens or focuses a `WebviewWindow` labelled `sandbox-<id>`. The window gets no Iris commands, through the same capability and `main_webview_only` rules as the Browser tab.
- **System browser** (`sandboxes_open_external { sandboxId }`) reads the address from config and passes it to the system handler as one argument. It exists because `open_external_url` accepts `https://` only, while local sandboxes are usually `http://localhost`.
- **Web server:** list, edit and test are dispatched by `iris-web`. The two open commands are desktop only; in a browser, `sandboxesIpc.ts` opens a browser window instead. `readCommandError` turns the web transport's JSON error text back into `{ message, fields }`.

### Sandbox frontend

- **Form** (`SandboxForm.svelte`): name, address, description, **Open when an agent uses these tools (optional)**, **Test connection**, and **Where it is shown** (radio group). Saving always follows a test of the current address; a click on save runs the test first. A reachable sandbox is saved with the mode the test found, unless the user changed it afterwards. An unreachable one is saved only after a second click on **Save anyway**.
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

- **Only the Sandbox tab is per session.** The rail's open state and tab stay one window-wide pair (`RailState.open`, `RailState.tab`). `RailState.sandboxUses` maps a session key to `{ sandboxId, front }` for every session that uses the Sandbox. `shownRail(state, key)` answers open on `browser` when that session's entry has `front`, and the window-wide pair otherwise. The window-wide pair is never open on `browser`; while it is closed, its tab is the tab used last and may be `browser`, which is how the topbar toggle and the shortcut (no tab named) reopen the Sandbox, for the session on screen only.
- **Transitions** (`setRail(state, key, open, tab)`):
  - Opening `browser` adds or fronts the session's entry. A window-wide rail that is open on another tab stays open on it for the other sessions; a closed one stays closed and records `browser` as the tab used last. A session new to the Sandbox starts on `lastSandboxId`, the sandbox chosen most recently anywhere.
  - Opening another tab sets the window-wide pair and turns the session's `front` off. Its sandbox body stays mounted behind that tab, as **Keep connected when I switch tabs** promises.
  - Closing sets the window-wide `open` to false, records the tab that was on screen as the tab used last, removes the session's entry, and removes every entry that is not `front` (a session with the sandbox behind a tab has nothing on screen once the rail is closed).
- **Not shown means not loaded.** `App.svelte` passes `unloadedTabs={['browser']}` to the frame unless `usesSandbox(railState, railKey)`. Switching to a session without an entry therefore unmounts `SandboxBrowserTab` and its frame even when the rail stays open on another tab. There is one tab body at most, never one per session. Coming back mounts it again, and the connection test runs again before the frame is shown.
- **Selection.** `selectSandbox(state, key, id)` records a choice made in the tab's selector, in the setup guide or by the agent trigger. The tab reads it back as `context.sandboxSelection.selectedId`.
- **Session keys.** `moveSandboxUse` follows a draft that gets its real key on the first send or moves to another agent; `forgetSandboxUse` runs when a session is deleted or a draft is discarded. With no session on screen (for example Crons) the key is `NO_SESSION_KEY`, a slot of its own.
- **Not persisted.** The entries live in memory, like the rest of the Sandbox tab's state. After a restart no session uses the Sandbox, and nothing is written to `session-state.json` or the config file.
- **Dedicated windows** are not part of this state: `sandboxes_open_window` windows stay open across session switches.

### Opening for an agent

- `App.svelte` keeps `agentSandboxes` (`listSandboxes` plus `listenSandboxesChanged`). In `handleRunStreamEvent`, when a run gains a tool call, the run is the selected session's, the sessions view is on screen, and `sandboxShownForRun !== runId`, it asks `sandboxForTool(sandboxes, tool, preview)`. On a match it records the run, calls `setRightRailOpen(true, 'browser')`, `selectSandbox` for that session and `showSandbox(id, { onlyIfMounted: true })`. Because the run is the selected session's, the session that becomes a Sandbox user is the one whose agent called the tool.
- **Matching.** Tool name and entry are reduced to lower-case words, with every run of other characters becoming one space. The entry must occur in the tool name, so `remote_browser` matches `mcp__sandbox__remote_browser_click`. When the tool is the gateway's `tool_call` wrapper, the preview (which names the real tool) is matched too. Any other tool's preview is free text and is never matched. The first sandbox with a matching entry wins.
- **Once per reply.** Closing the rail during a reply is not undone by the agent's next tool call. The next reply opens it again. Runs of other sessions are ignored.
- `showSandbox` lives in `sandboxes.ts` so `App.svelte` does not import the tab. The tab subscribes through `onShowSandbox` while mounted. A request made while the tab is unmounted waits for its next mount, unless it is made with `onlyIfMounted`, as `App.svelte` does: the selection is already recorded for the session (`selectSandbox`) and a freshly mounted tab reads it and connects, so no request is left for a mount that could happen after a switch to another session.
- A window-mode sandbox opens the tab showing **Open in dedicated window**; Iris never opens a window by itself.
- To add another surface an agent can drive, make the same two calls at the same place: a function that names the surface for a tool call, and `setRightRailOpen(true, <tab>)`.

## Remote hosts and the bridge plugin

Artifacts, Files and Changes read on the computer the agent runs on. For a host that is not this computer (by `isLocalBaseUrl`), Rust calls the optional [`iris-gateway-bridge`](../plugins/iris-gateway-bridge/README.md) plugin on the agent's base URL, including under `/p/<profile>`, and attaches the host's bearer token in Rust. The Terminal and Browser tabs always run on this computer. The Sandbox tab is just a URL.

| Route | Plugin file | Used by |
|---|---|---|
| `GET /api/iris/fs/read?path=&max=&base=` | [`file_preview.py`](../plugins/iris-gateway-bridge/file_preview.py) | Artifacts; returns raw bytes. Rust caps the download at the class limit and applies the same text checks. |
| `GET /api/iris/fs/tree?path=` | [`file_tree.py`](../plugins/iris-gateway-bridge/file_tree.py) | Files listing |
| `GET /api/iris/fs/git-status?path=` | `file_tree.py` | Files git dots |
| `GET /api/iris/fs/files?root=&q=&limit=&hidden=` | [`attachments.py`](../plugins/iris-gateway-bridge/attachments.py) | Files filter (shared with the composer picker) |
| `GET /api/iris/git/changes?cwd=` | [`git_changes.py`](../plugins/iris-gateway-bridge/git_changes.py) | Changes list; returns raw `porcelain`, `numstat` and `untracked_lines`, parsed by the same Rust functions as a local repository (`changes_from_remote`) |
| `GET /api/iris/git/diff?root=&path=&old_path=&untracked=` | `git_changes.py` | Changes diff |

- **The same rules on that computer:** absolute paths only, network paths refused, checks on the resolved path, the same refused folders and secret files, the same hidden names, the same git settings, and the gateway's own bearer check (a missing check answers 503 rather than serving unauthenticated). Unexpected errors answer 500 without the exception text.
- **Plugin vs. local differences.** The plugin's git calls for Changes have a 30 s timeout (`git_timeout`, HTTP 504). The local Changes path has no time limit. The plugin does not special-case git's "dubious ownership" refusal; it reports it as a generic failure.
- **Telling "no plugin" from "not found".** A 404, 405 or 501 without the plugin's error marker (`error.type == "iris_bridge_error"`) is `no_bridge`, and the tab explains the optional plugin. With the marker, a 404 is `missing`. A 401 is "The host rejected the access token." Transport failure is `unreachable`.
- The plugin manifest ([`plugin.yaml`](../plugins/iris-gateway-bridge/plugin.yaml)) is at 0.11.0 and serves all routes above. Web pages over 2 MB and downloads need 0.11.0. The plugin README does not state the minimum version of the other routes.

## Path safety shared by Artifacts, Files and Changes

- **Refused folders** (`is_denied_path`, shared with inline media): any path component `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, judged on the canonical path.
- **Refused files** (`is_secret_file` plus `.env` rules): `.env`, `.env.*`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, and the extensions `pem`, `key`, `pfx`, `p12`, `kdbx`, `keystore`, `jks`.
- **Refused paths:** UNC/network paths, NUL, over 4096 characters, drive-relative forms.
- **No project containment** for previews and listings (see [Reading a file](#reading-a-file-preview_workspace_file)). Changes diffs are confined to the repository root by `is_safe_repo_path`.
- **Git never writes to a project and runs no program that a project names**, in any of these paths ([how](#sealed-git)).

## Tests and checking by hand

Run the project gates listed under [Verification](../TECHNICAL-GUIDE.md#verification). Workspace-specific tests:

| Area | Frontend (Vitest) | Rust (`cargo test`) | Plugin (pytest) |
|---|---|---|---|
| Frame | `rightRail.test.ts`, `rightRailFrame.svelte.test.ts` | `config::tests` (ui round trip of `rightRail*`) | — |
| Artifacts | `artifacts.test.ts`, `artifactRender.test.ts`, `artifactViewerTab.svelte.test.ts`, `saveFile.test.ts`, `markdown.test.ts`, `replyMarkdown.svelte.test.ts` | `workspace_files::tests` (classification, relative paths, network and malformed paths, secrets directly, via `..` and via links, missing, the limit of each class, binary, remote classification, remote display paths, large pages and downloads through a current and an older plugin, what opens in the browser), `web_server::tests` (a 25 MB page and a larger download over HTTP) | `test_file_preview.py` |
| Files | `fileExplorer.test.ts`, `fileExplorerTab.svelte.test.ts` | `workspace_files::tests` (listing order, hidden names, limit, unsafe paths, links to refused folders, porcelain parsing, real repository status, remote answers, file-manager argument) | `test_file_tree.py` |
| Changes | `changes.test.ts`, `changesTab.svelte.test.ts` | `workspace_files::tests` (porcelain and numstat parsing, joined list, repository path safety, real repository list and diff when git is installed, remote answers, project ids, note storage) | `test_git_changes.py` |
| Sealed git (Files and Changes) | — | `sealed_git::tests` (filters, hooks, monitor, external diff and fetch commands named by a repository or a submodule, a filter added meanwhile, overlong settings, `core.worktree`, bare and nested repositories, the user's filters and Git LFS, kept settings and layouts, submodule choices, the size and time limits) | `test_sealed_git.py` (the same, and that both lists of kept settings match) |
| Terminal | `terminal.test.ts`, `terminalTab.svelte.test.ts` | `terminal::tests` (real shells: spawn in folder, write, resize, kill, exit code, `kill_all`, drop, limit, missing folder, unstartable shell, default shell, UTF-8 chunking) | — |
| Browser | `browserPane.test.ts`, `browserTab.svelte.test.ts`, `browserSection.svelte.test.ts` | `browser::tests` (address and destination rules, own addresses, bounds, data folder, snapshot field names, no capability names the pane) | — |
| Import | `browserImport.test.ts`, `browserImportDialog.svelte.test.ts` | `browser_import::tests` (sites, labels, filter-before-write, hold, token, cancel-by-request ordering, expiry at write, session cookies, trailing-dot hosts, port file, a stand-in DevTools endpoint, Chromium folder states, detection, `profiles.ini`, the Firefox reader against generated databases and file-state combinations, unchanged profile folders, no cookie value in logs, errors, `Debug` or serialised output, source scan for decryption names) | — |
| Sandbox | `sandboxes.test.ts`, `sandboxSessions.test.ts`, `sandboxSurfaces.svelte.test.ts` (including the rail and the tab across two sessions) | `sandboxes::tests`, `config::tests` (round trip, older files, unknown display mode, list edits, every `frame_verdict` branch, `probe_sandbox` against local test servers) | — |

The agent-triggered opening in `App.svelte` (`handleRunStreamEvent`, once per reply, selected session only) has no automated test. `sandboxForTool` and `showSandbox`/`onShowSandbox` are unit-tested.

**By hand.** Start a test window with `IRIS_ALLOW_MULTI_INSTANCE=1`, a scratch `IRIS_CONFIG_PATH`, and (to inspect without the mouse) `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>` plus a scratch `WEBVIEW2_USER_DATA_FOLDER`. Then:

- **Artifacts:** one file of each format, a self-contained page close to 25 MB (preview and source), a missing file, an oversized file, an archive and a `.env`, for a local agent and for a remote one with and without the plugin. Use each button that opens or saves a file. Click **Download** with a real pointer: WebView2 asks before a second download that no click started, so scripted clicks stall there.
- **Files:** a session in a repository with changes. Try the tree, the filter, both toggles, every row action and a session switch.
- **Changes:** a repository with changes, a clean one, a folder outside any repository, and a remote session with and without the plugin. Type in the scratchpad, close the rail or the window, and reopen.
- **Browser (Windows):** use an isolated test profile. Check back/forward, an unsupported address, a download, an overlay and returning from Settings. Verify the pane stays hidden behind dialogs and releases its engine on close.
- **Import (Windows):** use generated fixtures, never real sign-ins. Check refusal, cancellation, expiry and a partial result; verify only selected sites are represented and no private values reach the UI.

## Known limits

- **Rail:** the sidebar width limit ignores the rail; see [Rail frame](#rail-frame).
- **Artifacts:** shelves are in memory only. Relative links in an HTML artifact do not resolve (`srcdoc`). Relative chat paths resolve only against the session's `cwd`.
- **Files:** the filter skips dependency and build folders and lists at most 200 matches. A folder lists at most 2000 entries.
- **Changes:** read-only. The local git commands have no time limit. At most 2000 files are listed, and diffs are capped at 2 MB.
- **Terminal:** local shells only, no SSH, and remote sessions start in the home folder. Shells are not restored after a restart. At most 16 shells.
- **Browser:** Windows only. One page, with no tabs, bookmarks, history list, find in page, zoom or downloads. Keys go to the page while it has focus. The page hides under menus, dialogs, Settings and while resizing, and the first frame of a menu can be drawn before the page is gone. The address is not kept across restarts.
- **Import:** Windows only. Only the browser's default profile is read. Partitioned, container and private-window cookies are not imported. Device-bound sessions stay signed out. Session cookies import only while the Browser tab is open. Firefox reads fail rather than ignore pending changes. The built-in label lists are short.
- **Sandbox:**
  - A server may answer a frame differently from a plain request (by `Sec-Fetch-Dest`, cookies or user agent). If a frame is blank although the test passed, switch the sandbox to its own window.
  - Whether HTTP basic-auth prompts appear inside a frame depends on the webview.
  - A sandbox window stays open after its sandbox is removed or the rail is closed.
  - Agent tool matching opens the first configured sandbox whose entry matches. It cannot tell which of several remote machines a tool actually used.
