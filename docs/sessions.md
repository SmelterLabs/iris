# Sessions, Sidebar and Projects

This guide covers how Iris lists, groups, names, opens and tracks sessions: the session sidebar, projects and Smart Folders, search, status symbols, unread state, new and pending sessions, the agent and folder controls of a new session, session names, `iris://` deep links and the local files that hold session state. Model choice, approvals, run streaming, keyboard shortcut definitions and the Settings framework have their own guides; this one names them only where a session feature depends on them.

## Scope and files

A session is identified everywhere by its **session key**, `<agentId>:<sessionId>` (`sessionKeyOf` in [`pendingSessions.ts`](../src/lib/pendingSessions.ts), `seenKey` in [`unread.ts`](../src/lib/unread.ts)). Drafts, attachments, selection, unread markers and title records are all keyed by it, so anything that changes a session's agent changes its key.

| Area | Frontend | Rust | Bridge plugin |
|---|---|---|---|
| State owner and wiring | [`App.svelte`](../src/App.svelte) | [`lib.rs`](../src-tauri/src/lib.rs) (commands, single instance) | |
| Grouping, ordering, filtering, project paths | [`sessions.ts`](../src/lib/sessions.ts) | [`gateway.rs`](../src-tauri/src/gateway.rs) (`normalize_session`, `derive_project`) | [`__init__.py`](../plugins/iris-gateway-bridge/__init__.py) |
| Merging list answers | [`sessionList.ts`](../src/lib/sessionList.ts) | | |
| Sidebar UI | [`SessionSidebar.svelte`](../src/lib/components/SessionSidebar.svelte), [`SidebarSessionRow.svelte`](../src/lib/components/SidebarSessionRow.svelte), [`SidebarViewMenu.svelte`](../src/lib/components/SidebarViewMenu.svelte), [`SidebarFrame.svelte`](../src/lib/components/SidebarFrame.svelte), [`OfflineBanner.svelte`](../src/lib/components/OfflineBanner.svelte), [`OverflowRow.svelte`](../src/lib/components/OverflowRow.svelte) | | |
| Sidebar layout values | [`sidebarLayout.ts`](../src/lib/sidebarLayout.ts), [`overflowRow.ts`](../src/lib/overflowRow.ts), [`pullToRefresh.ts`](../src/lib/pullToRefresh.ts) | | |
| Hosts and agent chips | [`hostFilter.ts`](../src/lib/hostFilter.ts), [`HostFilterStrip.svelte`](../src/lib/components/HostFilterStrip.svelte) | | |
| Smart Folders | [`smartFolders.ts`](../src/lib/smartFolders.ts), [`SmartFoldersEditor.svelte`](../src/lib/settings/SmartFoldersEditor.svelte), [`SidebarSection.svelte`](../src/lib/settings/sections/SidebarSection.svelte) | [`config.rs`](../src-tauri/src/config.rs) (`normalize_smart_folders`) | |
| Status symbols | [`sessionStatus.ts`](../src/lib/sessionStatus.ts), [`SessionStatusSymbol.svelte`](../src/lib/components/SessionStatusSymbol.svelte) | | |
| Unread | [`unread.ts`](../src/lib/unread.ts) | [`session_seen.rs`](../src-tauri/src/session_seen.rs) | |
| Turns started elsewhere | [`remoteRunning.ts`](../src/lib/remoteRunning.ts) | [`running_sessions.rs`](../src-tauri/src/running_sessions.rs) | [`running_sessions.py`](../plugins/iris-gateway-bridge/running_sessions.py) |
| New sessions | [`quickSession.ts`](../src/lib/quickSession.ts), [`sessionDefaults.ts`](../src/lib/sessionDefaults.ts), [`sessionSetup.ts`](../src/lib/sessionSetup.ts), [`SessionAgentControl.svelte`](../src/lib/components/SessionAgentControl.svelte), [`SessionFolderControl.svelte`](../src/lib/components/SessionFolderControl.svelte), [`SetupPopover.svelte`](../src/lib/components/SetupPopover.svelte) | | |
| Pending sessions and cleanup | [`pendingSessions.ts`](../src/lib/pendingSessions.ts) | [`local_state.rs`](../src-tauri/src/local_state.rs) | |
| Projects and folders | [`projectFolder.ts`](../src/lib/projectFolder.ts), [`AddProjectDialog.svelte`](../src/lib/components/AddProjectDialog.svelte), [`FolderChooser.svelte`](../src/lib/components/FolderChooser.svelte), [`RemoteFolderBrowser.svelte`](../src/lib/components/RemoteFolderBrowser.svelte) | [`folders.rs`](../src-tauri/src/folders.rs), [`workspace_settings.rs`](../src-tauri/src/workspace_settings.rs) | [`folders.py`](../plugins/iris-gateway-bridge/folders.py) |
| Session names | [`sessionTitles.ts`](../src/lib/sessionTitles.ts) | [`session_titles.rs`](../src-tauri/src/session_titles.rs) | [`session_titles.py`](../plugins/iris-gateway-bridge/session_titles.py) |
| Deep links | `openDeepLinkTarget` in [`App.svelte`](../src/App.svelte), [`ipc.ts`](../src/lib/ipc.ts) | [`deep_link.rs`](../src-tauri/src/deep_link.rs) | |

`App.svelte` owns all session state (`sessions`, `pendingSessions`, `selectedSessionKey`, `seenMarkers`, `titleRecords`, `remoteRunning`) and all `ui` preferences. The sidebar owns only view state that is not saved: the search text, the agent filter after startup, the **Archived** and **Bot and cron sessions** filters, expanded previews and the open menu.

## Session records from the gateway

`GatewayClient` in `gateway.rs` turns each Hermes session row into a `NormalizedSession` (`SessionSummary` in TypeScript):

- **Title:** the gateway title when it has one (`titleOrigin: gateway`, with `titleSource` `derived`, `llm` or `user` only when the bridge reports it); else the first 64 characters of the preview (`titleOrigin: preview`); else `Untitled session` (`titleOrigin: none`). The displayed title is later replaced by the session-naming logic (see [Session names](#session-names)).
- **Times:** `createdAt` is `started_at`; `updatedAt` is `last_activity_at`, else `last_active`, else `started_at`.
- **Status:** the list only says `archived` or `idle`. Running, failed, waiting and unread are overlays added in `App.svelte` (`sessionsWithLiveStatus`), never sent by a gateway.
- **Folder and project:** `cwd` is the recorded folder, else `git_repo_root`. `derive_project` names the project after the longest configured `projects[].path` that contains the recorded repository root or folder, else after the folder's own name; with nothing recorded it uses the agent's `defaultProject` and sets `projectInferred: true`; with neither, `Unassigned`. The frontend mirror is `deriveSessionProject` in `sessions.ts`.
- **Local metadata:** when a host has an explicit `hermesHome` and the profile's `state.db` exists, Rust fills empty `cwd`, `git_branch`, `git_repo_root`, `billing_provider` and `last_activity_at` from it, opened `SQLITE_OPEN_READ_ONLY` (list: one query for the table; single session: a primary-key lookup). Iris never writes `state.db`.
- **Folder fallback (`session-folders.json`):** stock Hermes ignores `cwd` on `POST /api/sessions`. `create_session` therefore remembers the requested folder per agent and session and, while the gateway does not echo it, returns it with `projectInferred: true`. A fork inherits the parent's remembered folder. Entries are dropped when the gateway or `state.db` records a real folder, when the session is deleted, and for ids missing from a full, unfiltered list answer (offset 0, no `has_more`, no source or title filter).

## Loading and refreshing the list

`refreshAll` in `App.svelte` requests up to 100 sessions per agent (`SESSION_PAGE_LIMIT`). [Native hosts](transport.md#session-connection-gateways-on-this-computer) use ticketed `/api/sessions` with ETags and can show cached metadata while connecting; other hosts use the HTTP API. The list is fetched in parallel, together with host health and the gateway-wide approval list. An agent whose request fails is reported in `fetchErrors` and the others stay usable. There is no pagination: each agent contributes the first 100 rows its gateway returns.

`mergeSessionList` (`sessionList.ts`) handles answers that are older than the screen: a session Iris created after the list was requested is kept (`createdHereAtMs`), a session with a running turn keeps the message count Iris already counted (`mergeLiveSummary`), and a title given after the request survives (`reviewTitle`, `renamedAt`). Answers to pin, archive and rename go through `applySessionChange`, which copies only the fields that were asked to change (`withFields`).

The list is read again on launch, `Ctrl+R`, **Refresh all hosts**, pull-to-refresh, the offline banner's **Retry**, an `iris://config-changed` event, an event-stream reconnect, a deep link that names an unknown session, and when a turn started elsewhere ends or appears in an unknown session. On local native hosts, `session-cache.json` beside `config.json` paints cached session metadata immediately on startup while the shared gateway socket opens, `iris://host-link-ready` reconciles live rows once connected, and gateway push events (`sessions.changed` / `session.title` → `iris://sessions-changed`) trigger debounced refreshes (with `ETag` / `304 Not Modified` caching on `/api/sessions`) instead of polling. The only background timer on the session list is the running-session check (see [Turns started elsewhere](#turns-started-elsewhere)).

When a refresh shows that the open session gained messages or activity while no run of its own was streaming, its history is invalidated so the transcript reloads.

## Sidebar layout

- **Frame (`SidebarFrame.svelte`):** owns the pane width and hiding. The saved width (`ui.sidebarWidth`, default 320) is clamped to 240–560 when read and clamped again to the window so the main pane keeps 360 pixels, without rewriting the saved value. The drag handle uses pointer capture and applies at most one width per animation frame, saving once on release; `Esc` during a drag cancels it. With the handle focused, `←`/`→` move 16 pixels, `Home`/`End` jump to the limits, `Enter` and a double-click restore 320. A hidden sidebar stays mounted, so search text and filters survive. `ui.sidebarCollapsed` is saved.
- **Narrow windows:** below 768 pixels the sidebar is a slide-over drawer (`min(86vw, 340px)`) over a backdrop. The top-bar button and `Ctrl+B` open and close it; selecting a session, starting one or clicking the backdrop closes it. The drawer state is not saved and `ui.sidebarCollapsed` is not touched.
- **Contents (`SessionSidebar.svelte`), top to bottom:** search box and **+ New**; agent chips in an `OverflowRow`; the offline banner; then either the flat **Results** list (while searching) or the **Pinned** section, the **Sessions** section (titled **Projects** when grouped by project) and **Smart Folders**. The Pinned section is always shown and reads "Shift-click a session to pin" when empty.
- **Collapse state:** `ui.collapsedGroups` holds `<groupBy>:<group key>` per group and `section:pinned` / `section:sessions` for the two section headers, so collapse state is separate per grouping mode. It is capped at 200 entries, oldest dropped first.
- **Offline banner:** shown while any agent's list failed. **Retry** calls `refreshAll` and stays disabled with a spinner and `Retrying…` until the promise settles and at least `MIN_RETRYING_MS` has passed. Under reduced motion the spinner is a still dot.
- **Menus:** the view menu is rendered under `<body>` and placed with `clampPopupPosition`, because the sidebar's backdrop filter would re-base `position: fixed`. The session actions menu and the agent chips' menu are the window's [shared right-click menu](../TECHNICAL-GUIDE.md#interface-contracts); their items come from `contextMenus/sidebar.ts`. An agent chip offers a new session with the agent, the filter toggle and shortcuts to **Settings → Agents** (default model) and **Settings → Agents & projects**. The view menu opens below its button or above it when there is more room above. Arrow keys move through items (`moveMenuFocus`).
- **Pull to refresh (`pullToRefresh.ts`):** a one-finger touch drag down from the top of the list past 72 pixels calls `refreshAll`. Touch only, disabled during a project drag, and ignored while a refresh runs. The browser's own pull-to-refresh never fires because the list scrolls inside the window.
- **Empty states:** "No sessions yet", "No sessions match these filters", "Everything here is pinned…" and "Matching sessions are in Smart Folders below." are chosen by `SessionSidebar.svelte` from what the filters left.

## Hosts, agent chips and the startup agent

- **Host selection (`hostFilter.ts`):** `App.svelte` owns `hostFilter` (a host id, or `null` for All hosts) and changes it only through `setHostFilter`, which also saves `ui.hostFilter`. `HostFilterStrip.svelte` renders **All** and one pill per entry of the host health list; clicking the selected pill returns to All (`toggleHostFilter`). `parseHostFilter` turns a removed host into All.
- **Agent chips:** `layoutAgentChips` lists agents in configured order. In the All view with several hosts they are grouped by host in host order, each group introduced by the host name and each chip's tooltip naming its host. Clicking a chip filters to it; clicking it again, or **All**, clears the filter.
- **Host change:** `agentFilterForHost` keeps the selected agent when it is on the new host, otherwise selects the host's first agent, and clears the filter for All hosts. Independently, `validAgentFilter` clears a filter whose agent has no chip.
- **Startup agent:** `ui.startupAgentId` is a fixed choice made in **Settings → New session defaults**. `resolveStartupView` applies it once when the configuration loads: a still-configured agent is selected and wins over the saved host (a host that would hide its chip gives way to All, in memory). A missing or removed agent leaves the saved host and opens on All agents. Clicking chips never saves anything.
- **Scrolling rows (`OverflowRow.svelte`):** chips and host pills scroll sideways in a row of constant height (a 4-pixel scrollbar strip is always reserved). Edge arrows appear only on a side that hides items and are not tab stops. The wheel scrolls the row only when it can move and is left alone with `Ctrl` held (text size). The current item is revealed by setting the row's own scroll position, never `scrollIntoView`.

## Search and filters

- **Shared filter (`filterSessions`):** removes sessions whose `source` is `tool`, `subagent` or `delegate` before anything else, whatever the automation filter says, so internal workers never appear as conversations. Their records are not deleted and remain reachable by key. It then applies the archive filter (`archived` or status `archived`), the automation filter, host and agent.
- **Automation filter:** **Bot and cron sessions** is off by default. `isAutomatedSession` counts sources `cron`, `oneshot`, `webhook`, `subagent`, `delegate`, `email` and `scheduler`, and any session titled "Bot chat".
- **Search:** case-insensitive substring match over the displayed title, the preview, agent name, project name, the word `inferred` for inferred projects, git branch, model id and folder path. It searches only the sessions already loaded and already narrowed by the host, agent, archive and automation filters; it does not search message text or ask a gateway. It replaces all sections with one flat **Results** list in the current ordering. Every eligible session appears once, including pins and sessions held in Smart Folders. `Esc` in the box or **×** clears it; `Ctrl+K` focuses it.
- **Not saved:** search text, the agent filter (after startup), **Archived** and **Bot and cron sessions** reset when Iris restarts. **Reset to defaults** in the view menu appears when grouping, ordering, direction, density or either filter differs from the default, and resets all of them (grouping Updated, ordering Updated descending, comfortable density, archived hidden, automated hidden).

## Grouping and ordering

`organizeSessions` (`sessions.ts`) sorts with `compareSessions` and returns groups in display order. Pinned sessions sort first within any list (`compareSessions`), but outside search they are removed from the groups and listed in **Pinned**.

- **Orderings:** Updated, Created, Status (`statusPriority`: waiting for approval, running, failed, unread, read, archived, then most recent), Name (title), Project, Agent; ties fall back to last activity. **Reverse order** flips the direction.
- **Updated grouping:** `recentRunCutoff` finds the newest stretch of activity, ended at a pause of at least 30 minutes, never across a gap over 8 hours, choosing the cut that leaves closest to five sessions. Those sessions come first without a caption. Older sessions fall into calendar ranges (`calendarBucket`): Earlier today, Yesterday, Earlier this week, Last week, Earlier this month, then one per month (with the year once it differs). The first range on screen is always headless. The week start comes from the locale (`localeWeekStartDay`, Monday when unknown).
- **Project and Agent groupings:** one row-shaped header per group with `GROUP_PREVIEW_COUNT` (3) sessions until **Show all N sessions** is clicked; **Show fewer** folds it back. Groups are ordered by most recent activity, or by name when the ordering is Name or matches the grouping. Project groups are keyed by the lowercased project name; **Unassigned** is always last. With no agent filter, every configured project is listed, empty ones just before Unassigned. With an agent filter, configured projects without a matching session go into a collapsed **N other projects** drawer whose rows offer `+` but cannot be dragged.
- **Status grouping:** Working (running or waiting for approval), Failed, Unread, Done. Empty groups are omitted.
- **None:** one headless flat list.
- **Hidden unread marker:** a group header shows a dot in the unread colour while an unread session of the group is not listed (collapsed, or behind **Show all**). The header's `aria-label` says so too.
- **Relative time:** `formatRelativeTime` shows `now`, minutes, hours, days (under 14), weeks (under 60 days), then months.

## Project order

Project groups follow `ui.projectOrderMode`: `manual` applies the saved `ui.projectOrder` (`applyProjectOrder`: listed keys first in that order, unlisted projects after them in automatic order, unknown keys ignored, Unassigned fixed); `recent` shows the automatic order. `parseProjectOrderMode` reads a missing value as `manual` when an order is saved and `recent` otherwise, so old configurations look unchanged.

- **Switching modes:** the view menu's **Project order** section (only while grouped by project) and **Settings → Sidebar** call `onProjectOrderChange(order, mode)`. Choosing `recent` never changes `ui.projectOrder`. Choosing `manual` with nothing saved seeds the order from the groups on screen, completed from every project in automatic order (`seedProjectOrder`, `allProjectKeys`), so a project hidden by a filter still gets a place. There is no reset action: the automatic order is a mode.
- **Moving a project:** pointer events on the group header (never HTML5 drag and drop, which is reserved for folder drops). A drag starts after 5 pixels, captures the pointer and computes the slot with `insertionSlot` over `[data-reorder-block]` wrappers (header plus sessions), so dropping on a neighbour's sessions counts. The list auto-scrolls near its edges and `Esc` cancels. `Alt+↑` / `Alt+↓` on a focused header move it one place and announce the new position through a live region. Moving works whenever project groups are on screen with no search, also with a host or agent selected: `reorderProjectKeys` keeps hidden saved keys beside their saved neighbour.
- **A move in `recent` mode** saves the on-screen order plus the move (`projectOrderAfterMove`) together with `manual`, and shows "Project order is now Manual" for 5 seconds.
- **Holding still:** in `recent` mode the group order is frozen while the pointer is over the sidebar, a control in it has keyboard focus (`:focus-visible`; focus left by a mouse click does not count) or a drag is under way. New groups are inserted after their nearest predecessor (`holdGroupOrder`) and the real order applies when the hold ends. Sessions inside groups are not held. Group wrappers animate with `animate:flip` for 180 ms, 0 under reduced motion.
- **Renaming or removing a project** in Settings renames or drops its key in `ui.projectOrder` (`workspace_settings.rs`).

## Smart Folders

A Smart Folder is a saved rule, `{ id, name, titlePrefix, alsoShowInRegular, open }` in `ui.smartFolders`, that collects sessions whose displayed title starts with a prefix, across projects and agents. There are no built-in rules.

- **Editing:** **Settings → Sidebar** renders `SmartFoldersEditor.svelte`, which keeps an unsaved draft until **Save**. A new rule gets a random id once; both flags start false. `normalizeSmartFolder` trims id, name and prefix and rejects a blank one. Rust (`normalize_smart_folders`) rejects invalid saves including duplicate ids and skips blank or repeated entries on load; names and prefixes may repeat. Omitting the key in a save keeps the stored array, so **deleting the last rule sends `[]`** or the disk merge would restore it.
- **Saving:** edits, removals and the open/closed toggle go through `handleSettingsChange`. A failed write restores the previous rules if nothing else changed them, and the editor keeps the draft with an error for retry. `saveCurrentUi()` serializes preference writes so a slow toggle cannot overwrite a later removal.
- **Membership (`deriveSmartFolders`):** computed from the filtered rows on every change and never saved on a session or sent to a gateway. Matching uses the trimmed, lowercased displayed title and a literal prefix (brackets are literal). Pinned sessions stay in **Pinned** only. An unpinned session appears in every matching folder; if any matching folder has `alsoShowInRegular: false`, it is removed from the regular list, and so from group previews, counts, unread markers and project recency. The regular remainder is what `organizeSessions` groups, in every grouping mode, and what seeds project order.
- **Display:** the section appears once a rule exists. Each folder header shows its count (following the host, agent, archive and automation filters, also while closed) and how many sessions need approval, counting both Iris-streamed approvals and gateway-wide pending approvals once each. Clicking the header toggles `open`, which is saved. Rows inside a folder keep the project and agent on a second line even at compact density, and show the amber approval symbol for gateway-wide approvals.
- **Rows are the same sessions:** selection, busy state and actions use the original session key; inline rename tracks the folder id so only the row whose menu was used opens an editor.

## Session rows and status symbols

`SidebarSessionRow.svelte` renders one session. The first line is the status symbol, the title (bold when unread) and the relative time; on hover or keyboard focus the time is replaced in the same slot by the **Session actions** button, so the width never changes. At comfortable density (and always inside a Smart Folder) a second line shows, when the project is named: a folder icon, the project, `(inferred)` and the git branch, then the agent's colour dot and name, a subtle dashed `older` tag for older `api_server` chats on a local native host (`isOlderApiChat`), then the model label on the right. Without a named project (under a project header, or a session without one) the agent leads. Project and agent truncate together. The row tooltip lists title, state in words, agent, project, branch and model.

**Rule: a row shows exactly one status symbol, and its colour belongs to the state, never to the agent.**

- **Live status:** `overlayRunOnSession` lays a run Iris is streaming over the gateway row: `waiting_for_approval` → `needs_approval`; a run whose agent asked a question → `needs_approval` with `awaiting: 'answer'` (the row's words are then **Waiting for your answer**, and Smart Folder approval counts leave it out); `queued` and `running` → `running` plus an activity; `failed` and `interrupted` → `error` with `failure` set. Completed and cancelled runs leave the gateway status alone. The served model replaces the listed one.
- **Working sub-state (`deriveRunActivity`):** `queued` while queued; `tool` while any tool call is running (the latest one named); `writing` while the last streamed part is text; otherwise `thinking`.
- **Symbol (`resolveSessionIndicator`):** the first that applies of waiting for approval, failed (`Connection lost` for `interrupted`), queued, thinking, using a tool (`Using <tool>` with underscores and dashes as spaces), writing, unread, archived, read. A session running elsewhere has no activity and shows thinking.
- **Drawing (`SessionStatusSymbol.svelte`):** inline SVG in a fixed 16-pixel slot using `currentColor` and the theme tokens `--warn`/`--warn-glow`, `--err`, `--info` and `--ok`; a read session renders the empty slot with no role. Thinking, tool and writing add a light band across the title (`title-sweep`, paint only). Under `prefers-reduced-motion: reduce` every animation and the sweep are off, so shapes and colours alone must distinguish states.
- **Naming placeholder:** while a name is being written the title shows **Naming…** dimmed and italic (`title-naming`), with screen-reader text "Naming this session".
- **Dev check:** `pnpm run dev`, then open `/dev-checks/session-status.html` (`?group=none|agent|project|status`), which mounts the real sidebar at both densities over invented sessions in every state.

## Unread state

A session is unread when the user marked it unread, or when its message count is higher than the count last seen on this installation, it is not working, and it is not on screen. "On screen" means selected, the sessions view showing, Settings closed and the window focused (`onScreenSessionKey`, fed by window `focus`/`blur`).

- **Why message count:** renaming, pinning or archiving moves `updatedAt` without adding anything to read, so `updatedAt` is stored only to choose which markers to drop first.
- **Seen markers (`reconcileSeenMarkers`):** a map of session key to `{ updatedAt, messageCount, manualUnread?, heldInView? }`. A session without a marker gets one at its current values, so the first sight of a session counts as read. The on-screen session's marker follows its values. A marker above the current count is lowered. The function returns the same object when nothing changed, which keeps the effect in `App.svelte` from saving every pass.
- **Finishing a run off screen:** `finalizeCompletedRun` reloads the session, raising its count above the marker, so it turns unread until seen.
- **Marking by hand:** **Mark as unread** / **Mark as read** (`handleUnreadToggle`) only rewrite the local marker; nothing goes to a gateway. `manualUnread` makes a session unread whatever its count (a working session keeps its working symbol and gets the bold title). It clears when the session is on screen at a reconcile pass, except that marking the selected session also sets `heldInView`, which lasts while it stays selected (losing focus or opening Settings does not end it). The item is not offered for pending sessions. There is no multi-select.
- **Storage (`session_seen.rs`):** `session-seen.json` beside `config.json`, written through a temp file and rename under a lock, refused above 20,000 markers. The two flags are written only when true, so older builds read newer files. `App.svelte` loads it before the first list (an unreadable file is empty), and saves 400 ms after the last change. Nothing is unread until it has loaded.
- **Pruning (`pruneSeenMarkers`, after each list load):** markers of removed agents go; for an agent whose list loaded with fewer than 100 rows, markers of sessions missing from it go; offline agents and full pages keep theirs. Deleting a session drops its marker at once. Beyond 5,000 markers the oldest activity goes first.

## Turns started elsewhere

The gateway's session list has no running flag, so a turn started by another client or another agent's message would stay invisible.

- **Gateways on this computer:** a turn that starts in a session Iris is attached to over the [session connection](transport.md#session-connection-gateways-on-this-computer) is announced (`iris://session-turn`), shown and streamed like a turn sent from Iris; see the conversation guide. `list_running_sessions` also adds the sessions an open connection reports as running, because the bridge route below does not count them.

- **Bridge route:** `GET /api/iris/sessions/running` (`running_sessions.py`) wraps the API server's `_run_agent` to count turns per session id and serves `{ bridge: { version }, session_ids }`, oldest first, at most 500. A turn that never reports its end stops counting after 6 hours. Only ids are served, behind the gateway's own bearer check (503 when that check is missing). It counts turns that pass through the API server, not cron jobs or Hermes's own terminal and desktop chats.
- **Rust (`running_sessions.rs`):** `list_running_sessions` asks every agent in parallel and returns session keys rebuilt from an allow-list (plain strings, at most 128 characters, deduplicated, 500 per agent). An agent that is offline, lacks the plugin or errors contributes nothing and nothing is shown as an error.
- **Frontend (`remoteRunning.ts`, `pollRemoteRunning`):** `overlayRemoteRunning` turns an `idle` or `archived` session into `running` unless Iris streams it itself, never over a failure or approval. `applyRemoteRunning` asks for one `refreshAll` when a listed turn ends (new messages make the session unread) and once per running session the sidebar does not hold. The check runs every 4 s while something runs elsewhere and every 12 s otherwise, as a self-rescheduling timeout so checks never overlap, and is skipped while the document is hidden. **Do not replace it with a faster fixed interval: it is the only background polling of the session list.**

## Session actions

The HTTP routes below apply to older-mode and remote hosts. Native hosts use [`session.mutate`](../src-tauri/src/native_gateway.rs) for sidebar edits, deletion and branching, with revision and generation checks. A whole-session fork does not specify a cutoff.

[**Fork from here**](conversation.md#forking-at-a-saved-message) copies a saved prefix rather than the entire session. Only that action uses the bridge revision and cutoff contract.

The actions menu opens from right-click, `Shift+F10` on the focused row or the row's **Session actions** button (focus moves into the menu when opened from the keyboard; `Esc` or `Tab` closes it). `sessionMenuItems` in `contextMenus/sidebar.ts` builds the items for all three. **Copy session link** copies `iris://session/<id>?agent=<agent>&host=<host>` ([deep links](#deep-links)) and is not offered for a pending session.

| Item | Gateway session | Pending session |
|---|---|---|
| **Pin** / **Unpin** (also Shift-click the row) | `PATCH { pinned }` | stored on the pending session, applied after the first message |
| **Mark as unread** / **Mark as read** | local marker only | not offered |
| **Rename** (inline; `Enter` or blur saves, `Esc` cancels; blank or unchanged is ignored) | `PATCH { title }`, ends any naming in flight | stored as the request title |
| **Reload transcript** (only for the open session) | reloads history, keeps draft and scroll position | not offered |
| **Regenerate title** | see [Session names](#session-names); disabled while **Naming…** shows or when the gateway has no title route | not offered |
| **Fork session** | `POST /api/sessions/{id}/fork`, selects the fork; Rust copies the remembered model and folder | not offered |
| **Archive** / **Unarchive** | `PATCH { archived }` | not offered |
| **Delete** (after a destructive confirmation naming the session and agent) | `DELETE`, then drops the local marker, title record, model choice and folder entry | forgets it locally |

`PATCH /api/sessions/{id}` accepts only `title`, `pinned`, `archived`, `hidden`, `unread` and `end_reason`; Iris sends `title`, `pinned` and `archived`. Action errors appear in the bar under the top bar.

## Starting a new session

**Rule: there is one way to start a session.** **+ New**, `Ctrl+N`, the `+` of the Sessions header (outside project grouping), the `+` of a project or agent group, and `/new` all call `startNewSession(trigger)` in `App.svelte`. It opens a blank pending session (no dialog), selects it, closes Settings and puts the cursor in its composer (`composerFocusKey`). Nothing reaches a gateway before the first message.

`planNewSession` (`quickSession.ts`) decides what the blank session starts with:

- **Trigger:** `agentId` is an agent the action names (agent group, `/new`); `preferredAgentId` is the sidebar's agent filter; `projectPath`/`projectName` the project group whose `+` was used; `noProject` marks the Unassigned group. `Ctrl+N` passes nothing; **+ New** passes the agent filter.
- **Project:** the project the action was taken on; else the project of the session on screen (only `sessionInView`, never one left behind Settings or Crons), but only when neither a named agent nor the agent filter points at a different agent than that session's; else the saved default project; else none. A borrowed folder is widened to the configured project that owns it (`findMatchingProject`, longest match), so a session in a subfolder starts where the project's `+` would. `sessionProjectPath` uses the sidebar's own precedence (repository root, recorded folder, listed project, agent default).
- **Agent with a project from the action or the session on screen (`resolveProjectAgent`):** an agent named by the action; else the project's `defaultAgentId`; else the single agent whose `defaultProject` is the project folder (several do not decide); else the agent of the most recently updated loaded session in the project; else the saved default agent (or the first agent on the default host). The agent filter never decides a project's agent.
- **Agent without such a project (including the saved default project):** the agent named by the action, else the agent filter, else the saved default agent. When no rule names one, the filtered agent, else the agent of the session on screen, else the first agent.
- **Folder follows the agent only for its own default:** `projectExplicit` is false only when the project was inferred from an agent's default folder and the session opens on that same agent; otherwise the folder is kept when the agent changes.
- **Reuse:** when the session on screen is an untouched pending session (no draft, no attachments, nothing sending; `isEmptyPendingSession`) and the action asks for the same project (by owning configured project, else folder, or no project on both sides) and names no other agent, the cursor simply returns to it, keeping its agent, folder and model.
- **No agent configured:** `startPendingSession` returns `null` and the error bar says to add an agent in Settings.

`resolveNewSessionPrefill` (`sessionDefaults.ts`) is no longer called by `App.svelte`; it remains the answer the Settings dev check prints for the saved defaults alone.

## Pending sessions and the first message

**Rule: a session is created on the gateway when its first message is sent, not when it is opened.** Deleting on leave would need a reachable gateway at the moment of navigation or shutdown; a session that was never created needs no cleanup.

- **Shape:** `PendingSession { id: 'pending-…', agentId, request, createdAt, pinned, reasoningEffort?, folderAuto?, modelChosen? }`. `buildPendingSummary` turns it into a `SessionSummary` with `localOnly: true` titled `Untitled session` (or the chosen title) with 0 messages. Pending summaries are prepended to the gateway list in `sessionsWithLiveStatus`. Any code that would call a gateway for a session must check `localOnly` first.
- **Empty:** no sent message, a draft that is blank after trimming and no attachment chips (`hasComposerContent`). Agent, folder, model and title are not content.
- **Leaving:** one effect watches `sessionInView` (the selection, or nothing while Settings or Crons shows) and calls `leaveSession` for the session just left, covering every way of leaving. `shouldDiscardOnLeave` discards only a pending session that is empty, not pinned and not sending. Changing the agent re-keys the session and is not a leave.
- **First message (`sendFirstTurn`):** marks the session as sending (so it cannot be discarded or re-targeted), applies the saved default model if the agent's model list was not yet known, creates the session, applies reasoning effort only when a model was chosen (fitted to that model; a picked level must succeed; the default level is best-effort), starts the run, and only then swaps the pending session for the real one, moving selection and anything typed meanwhile. The new session counts its first message immediately. A pending pin is sent as a `PATCH` afterwards. Naming starts once the run is accepted (unless a title was set). If the run cannot start, the created session is deleted again; a failed delete is remembered in `orphanedSessions` and retried at the next launch, and the text returns to the composer (or to the session's draft if the user moved on).
- **Persistence:** only pending sessions with a draft, attachment chips or a pin are written to `session-state.json` and restored, so closing Iris removes empty ones. Saves are debounced by 250 ms, flushed on `beforeunload` and on unmount, and a failed save is silent and retried on the next change. Drafts of existing gateway sessions are kept in memory only.
- **Launch cleanup (`cleanUpEmptyGatewaySessions`):** once per launch after the first list, it handles `orphanedSessions` and, once per agent, leftovers from versions that created sessions on open. `selectLeftoverCandidates` shortlists idle, unpinned, unarchived, API-created sessions with no messages, no preview, `titleOrigin: none` and the title `Untitled session` that are not in use (selected, running, with a draft or a title record). `cleanupEmptySessions` then loads each history and deletes only a positively empty one; an unreachable host or unrecognised answer leaves it for the next launch and an HTTP 404 counts as gone. An agent joins `leftoverCleanupAgents` only when its list loaded and nothing of its own is unresolved. Only the 100 listed sessions per agent are examined. Nothing here shows an error.

## Agent and folder beside the composer

`ChatWorkspace.svelte` renders `SessionAgentControl.svelte` and `SessionFolderControl.svelte` between the attach button and the model picker, styled like the model picker's trigger (`SETUP_TRIGGER_CLASS`). Both report a choice through a callback and own no session state; the popover is `SetupPopover.svelte` (under `<body>`, `z-[60]`, `Esc` in the capture phase, arrow keys over `[data-nav]`, focus to the composer on close).

- **What the gateway allows:** `PATCH` cannot carry `cwd`, the bridge writes `cwd` only once on create while the stored value is empty, and no route moves a session to another profile. So once a session exists (`!localOnly`), or while its first message is sending, both controls render plain labels with an explanation in the `title` and in visually hidden text (`FOLDER_FIXED_NOTE`, `AGENT_FIXED_NOTE`), not disabled buttons. If a gateway route for changing the folder appears, make `setupEditable` in `ChatWorkspace.svelte` depend on it and add the call next to `handleSelectFolder`.
- **`startPendingSession`:** the prefilled agent and the prefilled folder, else the agent's `defaultProject`; with neither, `request.cwd` is absent and the control shows **No folder**.
- **`folderAuto`:** true while the folder was not chosen for this session; invariant: while true, `request.cwd` equals the agent's `defaultProject` (or is absent). `withPendingFolder` sets a chosen folder or hands it back to the agent; `withPendingAgent` moves the session and a `folderAuto` folder follows the new agent.
- **`modelChosen`:** set once the user picks a model or **Agent default**; until then `withDefaultModel` applies or withdraws the saved default model as the agent's model list allows. It returns the same object when nothing changes, so the effect does not loop.
- **Changing the agent changes the key:** `handleSelectAgent` replaces the pending session, moves drafts and attachments with `rekeyComposerState` and moves the selection in one step.
- **Folder rows:** first **Agent default: <name>** (or **No folder** when the agent has no default, because Rust fills in `defaultProject` when `cwd` is omitted); then configured projects; then **Recent folders** (`recentSessionFolders`: folders of the newest sessions on the same host that are not a project's folder, at most 5, derived from the loaded list and stored nowhere); then the shared `FolderChooser` as the popover footer. A folder chosen there is applied only after its own check returns usable.

## Sessions from other surfaces

`/v1/runs` admits turns only for sessions owned by `api_server` or `bot_room` (`isWritableApiSession`; an empty source counts as writable). `canSendDirectly` adds the gateway's own sessions (`source` `local`, `tui` or `gui`: Hermes's terminal and desktop chats, and the sessions Iris creates over the session connection) when their agent runs over the [session connection](transport.md#session-connection-gateways-on-this-computer) (`sessionConnectionAgents`, from `get_session_links`, refreshed with every list load): those take a message as they are. A temporary native outage does not change this decision. For other sources (such as messaging apps or terminal chats on HTTP API hosts), the composer explains the source and offers **Fork & Send**. Sending forks it (`session.mutate` with `branch` on native hosts, `POST /api/sessions/{id}/fork` otherwise), replaces the original row with the fork in place (keeping project, folder, pin and reasoning effort), selects the fork and sends the message there. The original session is not deleted on the gateway.

## Projects and folders

- **A project** is `{ id, name, path, defaultAgentId }` in `config.json`, not tied to a host. A session belongs to the project whose folder contains its recorded repository root or folder (longest match). Names and folders are unique; ids are slugs generated once. Renaming a project renames its key in `ui.projectOrder`; changing its folder updates agents whose `defaultProject` was the old folder; removing it clears or reassigns those agents and drops its order key. Removing an agent clears `defaultAgentId` on every project that named it.
- **Grouping key:** sidebar groups use the lowercased project name, so a recorded folder that matches no configured project forms a group named after its last folder component.
- **Inferred and Unassigned:** `projectInferred` marks a project taken from the agent's `defaultProject` (nothing recorded) or from the local folder fallback (not yet confirmed by the gateway). `Unassigned` means no folder was recorded and the agent has no `defaultProject`.
- **Adding a project:** with grouping set to Project, the Projects header `+` opens `AddProjectDialog.svelte`; **Settings → Agents & projects → Add project** offers the same folder control. The dialog looks for the folder on the sidebar's selected host, else the first local host, else the first host (`defaultFolderHostId`); **Folder is on** only decides where to look and is not saved. It saves through `settings_create_project`, and `iris://config-changed` updates the rest of the app.
- **Folder chooser:** a host is local when its gateway address is loopback. Local hosts use the system folder dialog (`tauri_plugin_dialog`, `dialog:allow-open` only); remote hosts use `RemoteFolderBrowser.svelte` through the bridge route `GET /api/iris/fs/dirs` (folders only, absolute paths, at most 2000 entries, bearer-checked). Without the plugin the chooser explains why and shows a typed path field. **Enter path manually** is always available. Every chosen folder is checked where it lives (`inspect_folder`), and `evaluateFolder` decides whether it can be used; an unverifiable folder may be saved with the reason shown. Git status is read from `.git` and `HEAD` without running git. The parent of the last pick is remembered per host in `ui.folderStartDirs`.
- **Duplicates:** a folder that is already a project shows **Go to …**, which closes the dialog and reveals that project (with a note when the agent filter hides it).
- **Reveal:** after a project is added or jumped to, `App.svelte` passes `revealProject` (`{ key, seq }`); the sidebar clears search and agent filter, uncollapses the section and group, marks the header selected until a session is picked, focuses it and scrolls it into view.
- **Dropped folders:** the webview's native drag-and-drop events carry full paths. A folder dropped on the sidebar list while grouped by project (`data-folder-drop="projects"`) or on the open dialog opens or updates the dialog with the first path and the first local host. A drop on the chat becomes composer attachments instead.

## Session names

**Rule: a session is named from its first message once; only an intentional rename or Regenerate title replaces a visible name, including a first-message fallback.**

Hermes names sessions itself: an instant title cut from the first line (provenance `derived`), then a model title (`llm`) from its `auxiliary.title_generation` task. A title set through `PATCH` has provenance `user` and is never replaced by Hermes. Re-read during the first turn so a long reply does not leave the row at “Untitled session” and “0 msgs”.

- **Live re-reads:** after a first message is accepted, `App.svelte` reads `GET /api/sessions/{id}` at 1.2, 2.5, 4, 6, 9, 13 and 20 s (`TITLE_WATCH_DELAYS_MS`) and when a turn step finishes (at most every 5 s). `mergeLiveSummary` never lets the message count or last activity go backwards. No polling happens outside a running turn. History is keyed on the session's agent and id, not the summary object, so stream events do not refetch it.
- **Who writes the title (`chooseTitleMechanism`):** `native` (the gateway names with a model and no naming model is chosen: Iris watches and asks the bridge after 8 s), `bridge` (no model naming on the gateway, or a naming model chosen in Settings: ask at once), `watch` (no title route: wait for a real name, treating first-line echoes, ellipsized prefixes and the greeting placeholder as temporary, fallback after 20 s), `off` (auto-naming disabled: show the first message locally and send nothing).
- **Bridge route:** `POST /api/iris/titles` is one stateless completion through Hermes's auxiliary client (reasoning off, at most 256 output tokens) that carries no session id and writes nothing; `GET /api/iris/titles` reports whether it can run and whether Hermes's own naming is on. The bridge also adds `title_source` to rows. Credentials stay on the gateway; Iris never calls a model provider.
- **Cleaning (`cleanGeneratedTitle`, mirrored by `clean_title` in the plugin):** first line, unwraps think blocks, fences and `{"title": …}`, strips labels, markdown, quotes, emoji and trailing punctuation, replaces a URL by its host and a path by its last segment, caps at 60 characters on a word boundary. It rejects empty answers, refusals, answers over 110 characters or 12 words, and anything that looks like a key, token or email address.
- **Storing:** before each title `PATCH`, Iris re-reads the session and checks the attempt is still current; uniqueness conflicts retry numbered variants (`titleVariants`). A rename waits for a title write already dispatched. The gateway has no conditional write, so a change from another client between the read and the write cannot be detected atomically.
- **Records and fallback:** Pending requests retain prompt and attachment names in memory only. `titleRecordsToPersist` converts them to settled fallback names when possible; `session-state.json` stores settled names under `titleRecords`. A failure or timeout shows the first useful line, cut at 48 characters on a word boundary, or an attachment name, kept locally without patching the gateway. Once a name is visible, only `titleSource: user` is accepted as a rename from elsewhere; without provenance Iris keeps what it shows.
- **Naming model (`pickNamingModel`, `resolveNamingModel`):** `ui.newSessionDefaults.namingModel`, else a small model from the agent's model list (signed-in providers, the provider in use first, then the smallest family by name). After an automatic pick fails or times out, no model is sent for 10 minutes. A chosen model is always sent.
- **Older sessions (`createTitleBackfillQueue`):** a session with messages but no title, settled record or usable preview is queued when its row scrolls into view (`IntersectionObserver` in `SidebarSessionRow.svelte`) or it is opened; one request at a time, at least 4 s apart, at most 12 in 5 minutes, once per session per run of the app, sending only the first user message.
- **Regenerate title:** uses the conversation so far; disabled while the first name is pending. Rename, `/title` and regeneration invalidate older attempts.
- **Resilience:** naming failures are quiet. On reconnect `reconcileTitleRecords` refreshes capabilities and retries only sessions still lacking a useful name. Naming starts only after a run is accepted, never for a pending session, and a session with a naming record counts as in use for cleanup.

The title request accepts up to six messages, 1,200 characters each, and eight attachment names. The [bridge](../plugins/iris-gateway-bridge/session_titles.py) caps the excerpt at 3,000 characters and generation at 256 tokens, with 18 s model and 22 s route timeouts. The UI allows 20 s before fallback. Its title validation limits the result to 60 characters and 12 words; automatic model retries back off for ten minutes. A late result must not overwrite a name the user can already see.

## Deep links

`iris://` links open a session from another application (for example a task board or chat message).

- **Shapes (`parse_iris_url` in `deep_link.rs`):** `iris://session/<id>`, optionally `?agent=<agentId>&host=<hostId>&profile=<profile>`, and `iris://session?session=<id>&…`. `sessions` and `open` are accepted as the first segment; `session_id` and `id` as query aliases, `agent_id` and `host_id` as aliases. The scheme prefix is matched as `iris://` or `IRIS://`; values are percent-decoded and `+` is a space. Anything else is ignored.
- **Cold start:** `run()` scans the process arguments with `extract_from_args` and stores the first link in `PendingDeepLink`. After the first session list, `App.svelte` takes it with `take_pending_deep_link`.
- **Already running:** unless `IRIS_ALLOW_MULTI_INSTANCE` is `1`, `true` or `yes`, `tauri_plugin_single_instance` hands a second launch's arguments to the running instance, which stores the link, emits `iris://deep-link` and unminimizes, shows and focuses the main window.
- **Opening (`openDeepLinkTarget` / `deepLink.ts`):** looks for the session id among loaded sessions, respecting explicit `agent`, `host`, or `profile` qualifiers (an agent without a profile counts as `default`). When nothing matches it runs `refreshAll` once and checks again, then falls back to direct single-session `get_session` lookups across candidate agents so sessions older than the loaded 100 still open. A match upserts the session if fetched directly, closes Settings, switches to the sessions view, selects the session, widens the in-memory host view only if the session lives on a different host (without overwriting the saved `ui.hostFilter` in `config.json`), and clears any conflicting sidebar agent chip, search text or archived filter so the row is visible. A link that matches nothing on any configured agent reports an error banner instead of failing silently.
- **Registration:** on Windows, every launch of an executable named `iris.exe` (case-insensitive) writes `HKCU\Software\Classes\iris` in the background (`reg.exe`, no window) pointing at itself. Other platforms and other executable names register nothing. The web app does not support deep links (`take_pending_deep_link` answers null and no event listener exists outside the desktop runtime).

## Local records

All files sit beside `config.json`, so `IRIS_CONFIG_PATH` isolates them for test windows. None holds a credential or is sent to a gateway.

| File | Owner | Holds | Written |
|---|---|---|---|
| `session-seen.json` | `session_seen.rs` | unread markers | temp file and rename, 400 ms after the last change |
| `session-state.json` | `local_state.rs` (opaque JSON), `parseLocalSessionState` (shape) | pending sessions worth keeping, `orphanedSessions`, `leftoverCleanupAgents`, `titleRecords`, `usualReasoningEffort` | temp file and rename, 250 ms debounce |
| `session-folders.json` | `gateway.rs` | requested folders not yet confirmed by a gateway, per agent and session | temp file and rename on change |
| `session-models.json` | `session_models.rs` | the model chosen per session (see the model guide) | on change |
| `config.json` `ui` keys | `config.rs` | `groupBy`, `orderBy`, `orderDirection`, `density`, `projectOrder`, `projectOrderMode`, `smartFolders`, `sidebarWidth`, `sidebarCollapsed`, `collapsedGroups`, `hostFilter`, `startupAgentId`, `newSessionDefaults`, `folderStartDirs` | `save_config` (temp file and rename, unknown keys preserved) |

`App.svelte` writes the complete `ui` object on every save (`currentUi()`), so one preference never drops another. `ui.hostFilter` is always written, also as `null`, because a missing key would be copied back from disk by the unknown-key merge; `ui.startupAgentId` is removed after that merge when cleared for the same reason. A missing or damaged `session-state.json` or `session-seen.json` reads as empty, never as an error.

## Bridge plugin routes

The optional `iris-gateway-bridge` plugin adds what stock Hermes lacks for sessions; every route runs the gateway's own bearer check and Iris degrades when it is absent.

| Need | Route or hook | Without the plugin |
|---|---|---|
| Folder of a new session | wraps `POST /api/sessions` (both known handler names and `_http_route_table`); writes `cwd` only when the stored value is empty | the local `session-folders.json` fallback, marked inferred |
| Folder and git metadata on rows | adds `cwd`, `git_branch`, `git_repo_root`, `billing_provider`, `last_activity_at`, `title_source` | `state.db` when `hermesHome` is set, else none |
| Turns started elsewhere | `GET /api/iris/sessions/running` | shown only after a manual refresh |
| Session names | `GET`/`POST /api/iris/titles` | Hermes's own naming, then the first-message fallback; no Regenerate title, no naming model |
| Remote folder browsing | `GET /api/iris/fs/dirs` | typed path only |

## Tests and checks

| What | Where |
|---|---|
| Grouping, ordering, filtering (including internal sources), project paths, project order, holding | [`sessions.test.ts`](../src/lib/sessions.test.ts), [`projectOrder.svelte.test.ts`](../src/lib/components/projectOrder.svelte.test.ts) |
| List merging | [`sessionList.test.ts`](../src/lib/sessionList.test.ts) |
| Status symbols | [`sessionStatus.test.ts`](../src/lib/sessionStatus.test.ts), [`sessionStatusRow.svelte.test.ts`](../src/lib/components/sessionStatusRow.svelte.test.ts), [`sessionDetailRow.svelte.test.ts`](../src/lib/components/sessionDetailRow.svelte.test.ts) |
| Unread | [`unread.test.ts`](../src/lib/unread.test.ts), [`sessionUnreadMenu.svelte.test.ts`](../src/lib/components/sessionUnreadMenu.svelte.test.ts), `session_seen.rs` |
| Smart Folders | [`smartFolders.test.ts`](../src/lib/smartFolders.test.ts), [`smartFolders.svelte.test.ts`](../src/lib/components/smartFolders.svelte.test.ts) (mounts the app: Settings, six runs across two projects, previews, unread, search, removal, approvals, pins, rename, save failure, reload, every grouping), `config.rs` |
| Hosts, chips, startup agent, overflow rows, other-projects drawer | [`hostFilter.test.ts`](../src/lib/hostFilter.test.ts), [`overflowRow.test.ts`](../src/lib/overflowRow.test.ts), [`hostFilterSurfaces.svelte.test.ts`](../src/lib/components/hostFilterSurfaces.svelte.test.ts) |
| Sidebar width, collapse, pull to refresh, offline banner | [`sidebarLayout.test.ts`](../src/lib/sidebarLayout.test.ts), [`pullToRefresh.test.ts`](../src/lib/pullToRefresh.test.ts), [`offlineBanner.svelte.test.ts`](../src/lib/components/offlineBanner.svelte.test.ts) |
| Running elsewhere | [`remoteRunning.test.ts`](../src/lib/remoteRunning.test.ts), `running_sessions.rs`, `plugins/iris-gateway-bridge/tests/test_running_sessions.py` |
| Sending into a session as it is, session connection | [`sessions.test.ts`](../src/lib/sessions.test.ts) (`canSendDirectly`, `sessionConnectionAgents`), `session_link/tests.rs` |
| New sessions and setup controls | [`quickSession.test.ts`](../src/lib/quickSession.test.ts), [`sessionDefaults.test.ts`](../src/lib/sessionDefaults.test.ts), [`sessionSetup.test.ts`](../src/lib/sessionSetup.test.ts), [`newSessionSidebar.svelte.test.ts`](../src/lib/components/newSessionSidebar.svelte.test.ts), [`sessionSetupControls.svelte.test.ts`](../src/lib/components/sessionSetupControls.svelte.test.ts) |
| Pending sessions, persistence, cleanup | [`pendingSessions.test.ts`](../src/lib/pendingSessions.test.ts), `local_state.rs` |
| Folder fallback, project derivation, create/fork | `gateway.rs` tests, `plugins/iris-gateway-bridge/tests/test_bridge.py` |
| Projects and folders | [`projectFolder.test.ts`](../src/lib/projectFolder.test.ts), [`projectFolderSurfaces.svelte.test.ts`](../src/lib/components/projectFolderSurfaces.svelte.test.ts), `folders.rs`, `workspace_settings.rs`, `plugins/iris-gateway-bridge/tests/test_folders.py` |
| Session names | [`sessionTitles.test.ts`](../src/lib/sessionTitles.test.ts), [`sessionTitles.svelte.test.ts`](../src/sessionTitles.svelte.test.ts), [`sessionTitleRow.svelte.test.ts`](../src/lib/components/sessionTitleRow.svelte.test.ts), `session_titles.rs`, `plugins/iris-gateway-bridge/tests/test_session_titles.py` |
| Reload transcript | [`reloadTranscript.svelte.test.ts`](../src/reloadTranscript.svelte.test.ts) |
| Deep links | `deep_link.rs` (parsing and argument scan), [`deepLink.test.ts`](../src/lib/deepLink.test.ts) (matching, disambiguation, direct out-of-window fetch, missing target) |

Run them with `pnpm run test`, `cargo test --manifest-path src-tauri/Cargo.toml` and `python -m pytest plugins/iris-gateway-bridge/tests`. `src/testSetup.ts` supplies the `getAnimations` and `scrollIntoView` calls jsdom lacks, so any test that mounts the sidebar can reorder groups. The visual check is `/dev-checks/session-status.html` (see [Session rows and status symbols](#session-rows-and-status-symbols)).

## Known limitations

- **100 sessions per agent.** The sidebar, search, Smart Folders, unread pruning and launch cleanup see only the first 100 rows each gateway returns; older sessions are not listed in the sidebar unless opened directly (for example via an `iris://` deep link).
- **Search is local.** It matches titles, previews and metadata of loaded sessions, not message text.
- **Filters reset on restart.** Search text, the agent chip (apart from the startup agent), **Archived** and **Bot and cron sessions** are not saved.
- **Unread is per installation.** It is not stored on the gateway and does not follow the user to another computer.
- **Turns started elsewhere** are listed through the native live-session query or the HTTP bridge’s running-sessions route. The bridge stops counting a turn after six hours if it never reports its end.
- **Agent and folder are fixed in the composer after the first message.** A native workspace command exists, but the composer does not offer it.
- **Gateway-wide approvals** (approvals of runs Iris is not streaming) mark Smart Folder rows and counts, but regular sidebar rows show the approval symbol only for runs Iris streams.
- **Project groups are keyed by name**, so two unconfigured folders with the same final folder name share one group.
- **Deep links** register only on Windows, only for an executable named `iris.exe`, and the last copy launched takes over the protocol.
- **Title writes are not atomic** against other clients, because the gateway offers no conditional title update.
- **Leftover cleanup** examines only the 100 listed sessions per agent and never runs again for an agent once it has finished.
