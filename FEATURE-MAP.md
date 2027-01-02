# Iris feature map

Each entry describes one capability in the current source. Start with the workflow, then follow its technical link to find dependencies, limitations and checks. Desktop, web and gateway extensions are not interchangeable. See [how to use Iris](USER-GUIDE.md) and [how to verify a change](TECHNICAL-GUIDE.md#verification).

## Connect gateways and agents

[Technical details](TECHNICAL-GUIDE.md#configuration-and-storage) · [Settings validation and tests](src-tauri/src/workspace_settings.rs)

- **Gateway roster** — add, edit and remove local or remote hosts without provisioning a server.
- **Connection test** — tests the selected transport mode before saving: local Native gateways probe Hermes CLI, `gateway tickets --probe`, read-only `attach`, and live ticket status handshake without hitting `:8642`; remote Native (HTTPS) gateways mint a single-use socket ticket (`POST /api/webapp/socket-ticket?socket=gateway`), complete the `wss:///api/ws` `runtime.describe` + bridge probe handshake, and inspect `/api/status` (reporting served profiles, bridge status, and actionable 404/405 guidance); HTTP API (`:8642`) gateways check `/health` and bearer authentication.
- **Token management** — set, replace or clear stored access tokens (gateway key for HTTP API, or session token from `~/.hermes/webapp/session-token` for remote Native HTTPS); environment references are read-only; healthy local Native gateways do not display a misleading `Key not set` warning; plain `http://` is refused for remote Native credentials.
- **Local gateway settings** — point to a Hermes home and configure the restart command and time budget.
- **Native gateway connection (local and remote HTTPS)** — one shared native `/api/ws` + `native-http` connection per host carries turns, session lists, history, `Ctrl+K` search, live sub-agents, clarify questions, live compaction progress, automatic continuation, models, skills, crons and run history, metrics, approvals, health checks, and live push updates for every agent on that host without port `:8642`. Local hosts use it by default; remote HTTPS hosts (`webapp.enabled: true`) opt in via **Settings → Gateways → Connection mode → Native gateway connection (HTTPS)** while existing remote hosts stay on **HTTP API — older mode (:8642)** for backward compatibility. Native hosts never fall back silently, and their card shows the shared connection status (`Native connection: connected (1 shared connection for N agents)`), any refusal or unavailability, and any gateway contract drift warning. [Details](docs/transport.md#session-connection-gateways-on-this-computer)
- **Agent roster & post-add attachment** — assign a host, root or named profile, label, color and optional default folder; newly added or zero-agent gateways show an inline prompt to **Use default profile** in one click or **Add named profile** with that gateway preselected.
- **Profile suggestions** — discover local profiles from Hermes home and served profiles from connected gateways (native status or HTTP detailed health) with clickable suggestions, while always allowing free-text entry.
- **Dependent agents** — move or remove a host’s agents with profile conflict checks, not data migration.
- **Host health** — inspect status and version per host, retry and refresh after partial outages.
- **Bridge plugin status & install** — every connected gateway in **Settings → Gateways** reports its installed `iris-gateway-bridge` version and whether it is current, behind (naming behind agents on multi-profile gateways), or not installed, while offline or unreachable gateways show as unknown. Packaged desktop builds bundle the runtime plugin files under Tauri resources (`bridge-plugin/`) and offer one-click **Install bridge** for local gateways (copying runtime files, enabling the plugin in `config.yaml` without touching `delegation.backend`, and restarting safely through the restart guard), while remote gateways without the plugin offer a collapsible verified **Install instructions** copyable release command and **Re-check**. [Details](docs/transport.md#bridge-plugin-core)
- **Update a gateway's bridge plugin** — behind gateways with bridge `0.14.0+` (`0.15.0+` for non-root systemd system services and custom systemd user units) offer **Update** in **Settings → Gateways** with a confirmation naming the gateway, version delta, gateway restart, and running chats and background tasks; waits up to 24 hours for idle work (chats, scheduled jobs, delegations, and background tasks) while staying visible in the status bar and cancellable (**Cancel update**), verifies downloaded archives from the official repository, updates only the plugin copies owned and served by that gateway, restarts under its own supervisor, survives Iris closing, rolls back automatically within one restart if unhealthy, requires a paired browser on the web, and shows short manual steps with the reason when self-update is unavailable. [Details](docs/transport.md#bridge-plugin-core)

## Browse and organize sessions

[Technical details](docs/sessions.md#grouping-and-ordering)

- **Session sidebar** — one list of the sessions of every agent on every host: up to 500 active and 100 archived per native agent, or one page of 100 on the older HTTP API.
- **Grouping** — group by Updated (recent run plus calendar ranges), Project, Status, Agent or None.
- **Ordering** — order by Updated, Created, Status, Name, Project or Agent, with **Order** (**Newest first** / **Oldest first**, or **A to Z** / **Z to A**).
- **Compact rows** — one line per session instead of two.
- **Pinned section** — pinned sessions listed apart; Shift-click a row to pin or unpin.
- **Collapsing** — collapse sections and groups, remembered per grouping across restarts; Collapse all / Expand all.
- **Group previews** — project and agent groups show three sessions, plus every unread, waiting or failed one, with Show all / Show fewer.
- **Hidden session markers** — a green dot on a collapsed group with an unread session, and an amber diamond on a collapsed project or agent with a waiting or failed one.
- **Other projects drawer** — with an agent chip selected, configured projects without its sessions in a collapsed list.
- **Reset to defaults** — restores the default view, density and filters.
- **Sidebar settings** — Settings → Sidebar mirrors grouping, ordering, direction and project order.

## Sidebar layout

[Technical details](docs/sessions.md#sidebar-layout)

- **Resize sidebar** — drag, keyboard or double-click the edge; width remembered and clamped to the window.
- **Hide sidebar** — top-bar button or Ctrl+B; remembered across restarts.
- **Narrow-window drawer** — in a phone-sized window (narrower than 768 pixels, or shorter than 500) the sidebar slides over the chat and closes on selection; the host pills and Accounts sit at its foot.
- **Phone layout** — one column with thumb-sized controls: a top bar of Sessions, Schedules, New session and Settings; full-width replies; a message box that is one line until tapped, then has its setup controls on their own line; **Stop** always in reach while an agent works, with **Send when done** and **Steer** once there is something to send; sub-agents and background tasks counted beside the chat title; large **Deny** and **Approve Once** buttons side by side; **Settings → Status** in place of the status bar; Settings as a list of pages; dialogs that end above the keyboard. [Details](USER-GUIDE.md#on-a-phone)
- **Offline banner** — names agents whose sessions could not load, with Retry.
- **Pull to refresh** — on touch screens, pull the list down from the top.
- **Chat title on a phone** — a tap shows all of it with the agent, host, project, folder and branch. [Details](USER-GUIDE.md#on-a-phone)

## Hosts and agents

[Technical details](docs/sessions.md#hosts-agent-chips-and-the-startup-agent)

- **Host pills** — All or one host, in a labelled **Hosts** group on the left of the top bar; the selection is remembered across restarts.
- **Agent chips** — filter the list to one agent, with a subtle trailing unread count badge (`99+` cap) per agent that stays visible across agent filters and search; grouped by host in the All view of several hosts.
- **Agent chip order** — drag a chip, Alt+Left / Alt+Right or the chip menu to reorder within its host; remembered, with Reset agent order.
- **Open the sidebar on** — a fixed agent chip to open on, set in **Settings → Sidebar**.
- **Scrolling chip rows** — chips and host pills scroll sideways with wheel, edge arrows or scrollbar.

## Search and filters

[Technical details](docs/sessions.md#search-and-filters)

- **Search everything** — Ctrl+K; words inside messages (native gateways, local or remote HTTPS), chats by name, settings and actions across every host, naming hosts that could not be searched.
- **Open a found message** — reads back to it in a long chat, scrolls to the words and marks them.
- **Sidebar search** — flat results over names, previews, agent, project, branch, model and folder of loaded sessions.
- **Archived filter** — show archived sessions.
- **Bot and cron filter** — show automated sessions, hidden by default.
- **Internal worker filtering** — hide recognized tool, subagent and delegate sessions from the sidebar.

## Arrange projects

[Technical details](docs/sessions.md#project-order)

- **Project order mode** — Manual or Most recent first (By name when ordering by name).
- **Drag to reorder** — move project rows with the pointer, including with a host or agent selected.
- **Keyboard reorder** — Alt+Up / Alt+Down on a project row, announced to screen readers.
- **Steady list** — in Most recent first, rows hold still while the sidebar is in use.

## Smart Folders

[Technical details](docs/sessions.md#smart-folders)

- **Title-prefix rules** — create, edit and remove folders in Settings → Sidebar.
- **Separate or shared** — keep matching sessions out of the regular list, or show them in both.
- **Folder counts** — session count, unread count and approvals needed, also while closed. Sessions held in a separate folder leave the agent chips' unread counts.
- **Remembered open state** — each folder stays open or closed as you left it.

## Session status and unread

[Technical details](docs/sessions.md#session-rows-and-status-symbols)

- **Status symbols** — one symbol per row: approval, failed, queued, thinking, tool, writing, unread, archived.
- **Trailing activity marks** — blue `>_` for active background tasks and an orbiting-ring icon + count for active sub-agents beside the relative age, with floating glass hover tooltips (model breakdown for sub-agents, count for background tasks).
- **Title sweep** — a light band across the name of a working session; off under reduced motion.
- **Session row details** — project, inferred mark, branch, agent and model on the second line.
- **Unread tracking** — sessions with unseen messages turn unread, kept per installation.
- **Mark as unread / read** — flag a session by hand from its menu.

## Session actions

[Technical details](docs/sessions.md#session-actions)

- **Pin and unpin** — from the menu or Shift-click.
- **Rename** — inline in the sidebar, or /title.
- **Fork session** — continue a copy of a conversation.
- **Archive and unarchive** — hide a session without deleting it.
- **Delete** — remove a session from its agent after confirmation.
- **Copy session link** — an `iris://session/…` address that opens the session in Iris.

## Right-click menus

[Technical details](TECHNICAL-GUIDE.md#interface-contracts)

- **One Iris menu** — right-click shows the actions of what was clicked in a glass menu; the webview's own menu never appears in the desktop app.
- **Touch** — a long press opens the same menus; messages, sessions and project headings also have a **⋮** button. [Details](USER-GUIDE.md#on-a-phone)
- **Keyboard** — Shift+F10 or the context-menu key opens it; arrows, Home, End, Enter and Esc operate it.
- **Messages and selections** — copy a message as text or Markdown, quote into the reply, save a sent message as a request, fork from a message, ask about a selection in a new session.
- **Code, links, pictures and attachments** — Copy code; open a link in your browser, or copy it; preview or copy a picture.
- **Web pages** — an HTML file in a reply, a sent message, Files, Changes or Environment [opens in Artifacts or in the default browser](docs/workspace.md#right-click-on-a-web-page).
- **Text fields** — Cut, Copy, Paste and Select all; the message box adds plain-text paste and the attach shortcuts.
- **Sessions and agent chips** — the session actions; a new session with an agent, the agent filter and its settings.
- **Projects** — from a project heading: new session, rename in place, change folder, open the folder in Files, collapse the others, remove the project; a heading that is only a folder name can be removed from the sidebar.
- **Code blocks** — send the code to the terminal's command line, or save it as a file.
- **Model button** — switch model, make it the agent's default, star it.
- **Files, terminal and rail tabs** — file actions and paths; copy, paste, clear, new and end shell, send the selection to the chat; reload or close a tab.
- **Status bar** — copy the usage figures; hide or show single items (the open session's message count among them), remembered between starts.
- **Account usage** — how much of each subscription's limit is used, in the status bar once an account reports it, and in **Settings → Status**; click a provider for every account and its reset times; an optional usage source for subscriptions Hermes has no figures for.
- **Sub-agents** — open the stream, steer, compare, copy the output or stop, from a pill, the work pane or the Agents tab.

## Start a new session

[Technical details](docs/sessions.md#starting-a-new-session)

- **Instant new session** — + New, Ctrl+N, group +, or /new opens a blank chat with the cursor in the message box.
- **Opening screen** — Iris opens on a new chat, with a conditional **Before you chat** readiness checklist when Hermes is missing, the gateway is unreachable, or no model provider is signed in (hidden completely when healthy), and the waiting list under the message box when something waits or failed.
- **New chat layout & unified targeting** — a larger message box in the middle, which moves to the bottom with the first message; `+ New`, `Ctrl+N`, `Ctrl+K`, and phone `+` all resolve the same target agent and display `host › agent` beside **Send** when multiple hosts are configured.
- **Honest HTTP folder certainty** — folders requested on an HTTP host without gateway confirmation show a dashed **Requested (not confirmed)** badge and tooltip instead of a verified lock icon, re-evaluating cleanly if you switch agents or hosts on a draft.
- **Saved requests** — keep a sent message for one project or every project; a click fills the box, never sends.
- **Ideas** — three ready-made requests under the box (switching the folder-oriented starter to a general planning prompt when no folder is selected), which can be hidden.
- **Empty model picker shortcut** — when zero providers or zero signed-in providers are returned, the model picker offers **Set up a provider** directly to **Settings → Providers & accounts** for that gateway and agent.
- **New session defaults** — **Start with agent** (joining gateway and agent) and **Start in project** in **Settings → Chat**, with automatic choices if a saved entry is missing.
- **Project and agent choice** — the project acted on or in view, and that project's agent, by fixed rules.
- **Reuse untouched session** — asking again in an empty new session for the same project returns to it.
- **Agent and folder controls** — change agent and folder beside the message box until the first message.
- **Recent folders** — up to five folders of recent sessions on the same host.
- **Fixed after first message** — agent and folder become labels with an explanation.

## Pending and empty sessions

[Technical details](docs/sessions.md#pending-sessions-and-the-first-message)

- **Deferred creation** — a session is created on the gateway only when its first message is sent.
- **Empty session discard** — leaving an untouched new session removes it without a prompt.
- **Draft survival & safe multi-device writes** — new sessions with text, attachments or a pin survive restarts via atomic key-level patches (`patch_local_session_state`) so desktop and paired devices never clobber each other; unsent drafts in existing chats persist device-locally in `localStorage` across reloads and mobile tab eviction (never auto-sent, cleared on send/clear, separate from **Send when done**), with a dismissible warning banner and **Retry** on save failures.
- **Failed first message** — the text returns to the message box and Iris tries to remove the empty session.
- **Leftover cleanup** — confirmed-empty sessions from earlier versions are removed once per agent at launch.

## Projects

[Technical details](docs/sessions.md#projects-and-folders)

- **New project dialog** — choose a folder, name it and add it from the Projects header.
- **Edit or remove a project** — update the folder, name and default agent; reassign affected defaults without moving files.
- **Hidden projects** — a removed heading stays out of the project list, for configured projects and plain folders; Settings lists and restores them.
- **Remember folder locations** — start from the last picker location for each host.
- **Local folder picker** — the system folder dialog for hosts on this computer.
- **Remote folder browser** — browse folders on another computer's host (bridge plugin).
- **Manual path entry** — type a full path, checked like a chosen folder.
- **Folder checks** — found, git status, missing, file, access denied, duplicate with Go to, or not checked.
- **Dropped folders** — drag a folder onto the Projects list or the dialog.
- **Inferred and Unassigned** — use a remembered folder or agent default when possible; otherwise show Unassigned.
- **Local folder fallback** — the chosen folder is remembered locally when the gateway does not store it.

## Session names

[Technical details](docs/sessions.md#session-names)

- **Automatic naming** — a short name from the first message, written by the agent's gateway.
- **Naming placeholder** — Naming… while the name is written.
- **First-message fallback** — the start of the first message when naming fails.
- **Regenerate title** — a new name from the conversation so far (bridge plugin).
- **Name sessions for me and naming model** — set in **Settings → Chat**.
- **Name catch-up** — older unnamed sessions are named when opened or scrolled into view.

## Deep links

[Technical details](docs/sessions.md#deep-links)

- **iris:// session links** — open a session from another app, cold or while running.
- **Agent, host and profile hints** — pick the right session when ids repeat.
- **Single instance** — a second launch hands its link to the running window and focuses it.
- **Windows protocol registration** — Iris registers `iris://` for the current user when `iris.exe` starts.

## Send messages

[Technical details](docs/conversation.md#sending-a-turn)

- **Send a turn** — Enter or Send starts a durable gateway run with an idempotency key; the message appears at once as Sending.
- **Failed send recovery** — a refused send puts the text and attachments back with the reason.
- **First message creates the session** — a new session is created on the gateway with its first message, with its chosen model, supported reasoning effort, and Fast mode applied first.
- **Fork & Send** — a session that cannot accept a direct send (such as one started on another surface) is forked with full history before sending.
- **Continue the gateway's own chats** — Hermes terminal and desktop sessions on a native gateway (local or remote HTTPS) take a message as they are over the session connection.
- **Per-session drafts** — typed text and attachments stay with their session when switching, and unsent text in existing chats survives reloads and mobile tab eviction device-locally without auto-sending.

## Write in the composer

[Technical details](docs/conversation.md#composer)

- **Multi-line messages** — Shift+Enter inserts a new line; the box rests at two lines, auto-grows upward up to 672 px (viewport-clamped) before scrolling, and has a top-edge drag handle with double-click reset to automatic height.
- **List continuation** — Shift+Enter continues numbered, lettered, bulleted and task lists, renumbers following items and undoes in one step.
- **Edited line stays visible** — the box scrolls just enough to show the line being edited.
- **Code blocks** — line numbers that are never copied, joined text diagrams and file trees, and **Copy** always available for the whole block; long blocks scroll inside the reply.

## Use commands and skills

[Technical details](docs/conversation.md#slash-commands-and-skills)

- **Slash palette** — typing `/` lists built-in commands and the agent's installed skills with fuzzy filtering.
- **Built-in commands** — `/new`, `/model`, `/fork`, `/stop` and `/title <name>` run locally.
- **Skills** — picking a skill inserts it for the agent to run with the message.

## Attach files and pages

[Technical details](docs/conversation.md#attachments)

- **Attach menu** — upload files or images, add project files, paste, screenshot, `@` reference, web page and recent files.
- **Attachment chips** — preview staged items and remove them before sending.
- **Temporary file cleanup** — protect restored drafts while expiring orphaned files and older handoffs.
- **Paste and drop** — Ctrl+V and drag and drop attach files and pictures; long pasted text becomes an attachment.
- **Screenshots** — capture a screen or window with Iris hidden.
- **Project references** — `@` mentions and the project picker point the agent at files by path.
- **Attach a web page** — include a URL for the agent’s gateway to read with the message.
- **Remote uploads** — files for an agent on another computer upload with progress, retry and cancel (needs the bridge plugin).
- **Picture fitting** — large pictures are shrunk to fit the gateway's request limit or the send is refused before it goes out.
- **Vision note** — a note warns when the session's model cannot see pictures.
- **Sent attachments** — pictures and files show in the sent message and look the same after a reload.

## Read replies

[Technical details](docs/conversation.md#reply-markdown)

- **Markdown replies** — GFM with tables, syntax-highlighted code and sanitised HTML.
- **File links** — Click a supported file to preview it in Artifacts. On desktop, right-click a local file or folder in a reply to [reveal it in the file manager](docs/workspace.md#links-in-the-chat). The message actions remain available.
- **Image preview** — clicking a standalone reply image opens it fullscreen. Images inside links keep their link action.

## See media in replies

[Technical details](docs/conversation.md#inline-media-in-replies)

- **Inline images** — `MEDIA:` tags and Markdown images that point at files show inline, scaled down, with a full-resolution preview. Pictures, audio and video from the web load on a click.
- **Fullscreen viewing** — click a sent picture, reply image or video surface to fit it to the screen. `Space` plays or pauses a focused video. `Esc` or **×** returns to the same chat position.
- **Inline audio and video** — stream and seek through audio and video larger than 25 MB in a reply. Select **Retry** after a playback error. Unchanged players keep their position across chat refreshes.
- **File pills** — other delivered files show name and size and open in Artifacts or, for safe local documents, their own app.
- **Remote media** — media on another computer loads through the bridge plugin, with an unavailable label when it cannot.

## Follow a turn

[Technical details](docs/conversation.md#run-stream-and-reducer)

- **Live streaming** — reply text, reasoning, tool calls and sub-agents stream in as the agent works.
- **Background runs** — turns keep streaming while another session is open.
- **Replies the gateway starts by itself** — on a native gateway connection, a finished background sub-agent or process starts the next reply without a message; it opens with a gray line saying what finished and streams live. [Details](docs/conversation.md#turns-started-elsewhere)
- **Live status line** — one line says what the agent is doing and how long the turn has run.

## Read the transcript

[Technical details](docs/conversation.md#transcript-model)

- **Bubbles and activity** — only messages and replies are bubbles; tool work is gray lines between them.
- **Live and stored parity** — merge streamed turns with stored history to avoid duplicate replies.
- **Gateway command replies** — show immediate gateway command usage, results and errors once in the originating chat without stuck running state or duplicates on reload.
- **Reload transcript** — the open session's history can be reloaded in place, keeping the reading position, with Retry after a failure.
- **Load earlier messages** — scroll up or request older pages beyond the newest 200 messages.
- **Chat that cannot be shown** — a note with Try again takes the place of the messages, and other chats keep working ([test](src/chatDrawing.svelte.test.ts)).
- **Jump to latest** — the chat follows its end until scrolled up, then offers a jump back.
- **Screen reader announcements** — turn state changes are announced once.

## Branch at a message

[Technical details](docs/conversation.md#forking-at-a-saved-message)

- **Fork from here** — copy history through a saved bubble, preserving the original draft, agent and model. Requires an idle chat and, over the HTTP API, bridge support.

## See message times

[Technical details](docs/conversation.md#message-times-and-bubbles)

- **Message timestamps** — each reply starts with the agent's name, its time and Copy; your messages have their time and Copy underneath. Times are locale-aware, with the full date on hover or focus.
- **Bubble widths** — bubbles fit their content, and streaming or rich replies take the full allowed width.

## Inspect agent activity

[Technical details](docs/conversation.md#activity-stream)

- **Tool lines** — one line per tool call with state, summary and duration; clicking opens a readable view of what that step did (diffs via `DiffView` for file edits and capped new-file previews for `write_file`, **Open file** and conditional **See in Changes**, plain command/read/search output, tidy key-value fallback for unknown tools, clear not-made callouts for failed/refused edits, and a **Show raw data** toggle), shared with sub-agent streams.
- **Capped activity window** — long activity scrolls in a ten-row window that follows the newest line.
- **Live reasoning block** — the reasoning step being written streams into a wrapped, scrolling block that follows its end; finished steps are one line that opens the same block on a click.
- **Folded summaries** — finished turns fold into Worked, Stopped or Failed summaries, with the user's choice remembered.
- **Errors stay visible** — failed lines show when folded and are counted when scrolled out of view.
- **Agent activity setting** — Folded, Open or Hidden (in **Settings → Chat**).

## Approve tool use

[Technical details](docs/conversation.md#approvals)

- **Approval card** — Approve Once (prominent), Allow Session, Always Allow (quiet) and Deny on a card above the composer, with a plain-language scope note for the wider choices offered, one line that says what a file write changes, and the agent's own words before it asked. It shares its [look](docs/conversation.md#approvals) with the question card. [Details](docs/conversation.md#approvals)
- **Reply during an approval** — **Deny & send** denies the open request and gives the agent the message at once; **Send after I answer** lets it wait, and its bubble says so. [Details](docs/conversation.md#a-message-while-an-approval-waits)
- **Show the rest** — one button opens the unread part of a long request; the allow buttons take its place once the end was on screen. [Details](docs/conversation.md#approvals)
- **Approval countdown and expiry** — time left while the agent waits; an approval that ran out turns into an **Approval expired** notice with only Dismiss and stops counting as waiting. [Details](docs/conversation.md#approval-expiry)
- **Gateway-wide approvals** — approvals from other sessions appear and can be answered natively for live sessions on native gateways, or across all clients and scheduled jobs with the bridge plugin (bridge required on the older HTTP API).
- **Approval pill, jump & persistent Needs attention** — the top bar counts pending approvals; the pill opens the one waiting session, or the waiting list when there are more. `Ctrl+Shift+A` goes to the next waiting session each time, soonest deadline first. A persistent **Needs attention** entry in the Sessions sidebar/view menu and `Ctrl+K` opens the Waiting List even at 0 or 1 items.
- **Waiting list & per-profile coverage** — approvals and questions from every host, soonest deadline first, showing `host › agent` on every row (plus approval cards and compact headers on multi-host setups), with Deny, Open chat and Approve Once, then failed chats and scheduled jobs with the reason; failing per-profile approval reads preserve previously known approvals as **Couldn't verify — Refresh** (actions disabled) with a partial-coverage header warning instead of dropping them, and distinguish HTTP hosts without the bridge plugin as in-chat approvals only. [Details](docs/conversation.md#waiting-list)
- **Approval notifications** — followed background runs can prompt on the desktop; other approvals update the window title.
- **Work alerts** — a followed turn that ran two minutes or longer, or failed, raises an alert when its session is not in front; each kind can be turned off in Settings → Appearance, which also explains blocked alerts. [Details](docs/conversation.md#alerts)

## Answer agent questions

[Technical details](docs/conversation.md#approvals)

- **Question card** — a question the agent asks mid-turn shows above the composer with its offered answers, a typed answer and Skip (native gateways, over the session connection).
- **Question attention** — the row symbol, the top-bar pill, Ctrl+Shift+A and a desktop notification point to a waiting question.

## Talk to a chat

[Technical details](TECHNICAL-GUIDE.md#live-voice) · [Call loop and tests](src/lib/voice/call.svelte.ts)

- **Voice call** — talk to the open chat through Hermes' GPT-Live, Grok Voice or Gemini Live engine, on the host's sign-in or API key (Gemini Live: API key only).
- **Engine choice** — the voice button calls on the engine set in the agent's Voice settings; right-click lists every engine with its credential, or the reason it is not set up, for one call on another.
- **Voice settings** — **Settings → Agents → \<agent\> → Voice** shows each engine's readiness, credential, model and voice for that agent (with a single voice picker and preview), and stores the engine, voice and credential preference in the agent's Hermes profile.
- **Gemini Live model** — choose among the Live models Google offers the profile's key, or follow Hermes.
- **New voice model** — a one-time line says when Hermes moved an engine to another voice model. [Checks](src/lib/voice/modelNews.svelte.test.ts)
- **Platforms** — Windows, macOS and paired browsers (**Phone & web** / `iris-web`, over HTTPS or `localhost`) ask for the microphone on the first call; Linux asks nothing and offers GPT-Live only where the system webview has WebRTC, with the reason shown otherwise.
- **Refused microphone** — after a Block on Windows, **Try again** in the call's note forgets the answer and asks once more.
- **Hand-off** — what you ask for becomes a normal turn in your words; the reply is read back, long ones from their start.
- **Spoken lines** — the voice's own lines and small talk it answered itself stay in the chat as quiet temporary rows until Iris closes (not stored in the transcript; separate from the recent spoken context passed on a hand-off).
- **While a turn runs** — corrections join the turn marked as spoken, a new request replaces it, status questions are answered by the voice.
- **Call state** — Connecting, Listening, Speaking, Hermes is working, Hermes needs you, Muted; a live caption line.
- **Mute and hang up** — mute without ending; hanging up leaves a running turn alone; a spoken stop phrase hangs up.
- **Gemini Live time limits** — the call is carried over to a new connection when Google ends one; a call that ends at the limit says so.
- **Approvals stay in the chat** — the voice announces a waiting approval or question once and never answers it.
- **Credential notice** — the tooltip names the engine and credential of a call; one moved from the subscription to a metered API key says so.

## Steer and stop

[Technical details](docs/conversation.md#steering-and-stopping)

- **Steer** — send guidance into a running turn, shown as your own bubble labelled Steer.
- **Attachments during a running turn** — pasted screenshots, dropped or picked files go with a steer into the running turn (also without text); pictures and other files are put on the agent's host and named by path, text files go in the text, and the **Steer** bubble shows them. On a host that cannot take them (HTTP API without the bridge's uploads) a note offers **Stop & send** or **Keep for next message**. Attachments are never dropped silently.
- **Send when done** — holds the next message, with attachments, until the agent has finished; it waits above the message box with **Edit** and **Remove**. After failed or stopped work, or a restart of Iris, it asks before sending.
- **Undelivered steer** — a steer that missed the turn can be restored to the composer.
- **Stop** — Stop or `/stop` cancels the running turn.
- **Dismiss** — notes about a failed turn can be cleared without removing the turn.

## Recover from drops

[Technical details](docs/conversation.md#run-recovery)

- **Stream resume** — a dropped run stream is polled and reopened from the last event seen, up to five times, separately from reconnecting the host.
- **Gateway restart handling** — interrupted runs say so and finished runs reload from history.

## See work started elsewhere

[Technical details](docs/conversation.md#turns-started-elsewhere)

- **Working sessions from other clients** — the sidebar marks sessions with a turn started elsewhere and refreshes when it ends (bridge required on the older HTTP API).
- **Live turns from other clients** — on a native gateway connection, a turn another client starts in an attached session streams in the chat; one already running shows its state and can be stopped.

## Watch session figures

[Technical details](docs/conversation.md#session-metrics)

- **Context ring** — beside Send in the composer: the provider's context use against the model's window, green, amber from 50% and red from 80%, with a popover of the figures on hover, focus or click (bridge required on the older HTTP API).
- **Compaction meter** — an amber strip on top of the message box while the gateway compacts the context, with an estimated percentage; green at 100% when it succeeds, then gone (native gateways, local or remote HTTPS). Check: send a message with the word `compact` in Preview mode.
- **Prompt cache countdown** — time left on the provider's cached prompt (bridge required on the older HTTP API).
- **Turn tokens** — input and output tokens of one turn with cache reads and writes.
- **Tokens per second** — live streaming estimate and final streamed generation or active model-time rate (excluding tool, approval, and question waits) with time to first token.

## Manage scheduled jobs

[Technical details](docs/conversation.md#scheduled-jobs)

- **Jobs across hosts** — one list of every agent's scheduled jobs with search and host, agent and state filters.
- **Last result of each job** — the first line of the answer or the reason of a failure, failed jobs first, with **Open run**.
- **Schedules in plain words** — for example Weekdays at 9:00 AM; anything Iris cannot say for certain is shown as written.
- **Create and edit jobs** — name, a day and time picker or cron code, optional timezone and prompt.
- **Run, pause and resume** — Run Now, Pause and Resume per job.
- **Delete jobs** — delete after a confirmation naming the job and agent.
- **Jobs a chat created** — a chip in the chat header counts the chat's scheduled and running jobs with the next run time, turns red after a failed run, stays quietly for a few hours after the last one ended, and opens a list with **Open in Schedules**. [Details](USER-GUIDE.md#jobs-a-chat-created)

## Choose a model for a session

[Technical details](docs/models.md#model-picker)

- **Session model picker** — Pick a session's model from the button under the message box or with `/model`.
- **Agent default in a new session** — Leave a new session on the model its agent is set to start on, before the first message.
- **Reasoning effort per model** — Each model offers its own levels, from Off to Max; a click on the Effort row applies one at once, and the model button shows the level in use.
- **Fast mode per chat** — **Fast** beside the model button requests priority processing on models that support it; kept when the effort changes, not carried to another model. [Details](USER-GUIDE.md#fast-mode)
- **Model and effort in one click** — Every model row offers that model's levels.
- **Usual effort level** — New sessions start on the level you last chose.
- **Sticky session model** — The picked model is sent with every turn and survives refreshes, restarts and forks.
- **Served model shown live** — The model button shows the model answering a running turn.
- **Provider groups and search** — Browse the connected providers, with the rest folded under Not connected, or search by name, id, lab or provider and pick the first match with Enter.
- **Custom model availability** — check the exact model ID on its profile's endpoint in a shared model picker and show Ready, Stopped, Checking, or Unverified.
- **Favorite models** — Star models to pin them at the top of every picker.
- **Favorite order** — Reorder or remove favorites in **Settings → Models**.
- **Reload a model list** — Reload an agent's models from the picker, with a retry when the gateway is unreachable.

## Read model names and logos

[Technical details](docs/models.md#model-names-and-logos)

- **Readable model names** — Show model ids as readable names with the exact id on hover.
- **Lab and product logos** — Draw each model's own or its lab's logo in colour, also through routers and clouds.
- **Provider logos** — Give provider rows the lab's or the service's logo, grey when not connected.
- **Model tints and working halo** — Tint a model's surface in its family colour and orbit a ring of light around its borderless logo while it works.
- **Name disambiguation** — Add the date or provider when two models in one list would read the same.

## Set default and fallback models

[Technical details](docs/models.md#agent-model-settings)

- **Global default model** — Set the model new sessions start on for every agent.
- **Per-agent default model** — Override the default for one agent, or go back with Use global.
- **Default applied to new sessions** — Start a new session on the resolved default once its host confirms it offers it.
- **Global fallback list** — Keep an ordered list of up to ten fallback models for all agents.
- **Per-agent fallback list** — Set, inherit, clear or keep the host's own fallback list for one agent.
- **Host fallback list view** — See the list Hermes actually uses, including read-only and longer host lists (up to 32 distinct valid entries; Iris edits up to 10).
- **Confirmed clearing** — Confirm once before any fallback list is cleared, with every affected agent named.
- **Global & per-agent sub-agent default model and reasoning effort** — Set a global default in **Settings → Models** or a per-agent override in **Settings → Agents → \<agent\> → Models** (all four inherit/pin combinations, compact effort selector when Same as agent, gateway drift detection with **Keep it** / **Use Iris's**, a **Different** list with **Match** under the global row, inline availability warning, quiet named-route hint for `model_map`/`profile_routes`, and graceful degradation without the bridge), synced directly to each profile's `delegation.provider`, `delegation.model`, and `delegation.reasoning_effort`.
- **Global & per-agent computer use model** — Configure a temporary model and reasoning effort for multi-step browser, desktop, and MCP tool loops in **Settings → Models** and **Settings → Agents → \<agent\> → Models** (activation after 2nd step or immediately on 1st step, built-in toolset toggle, per-agent **Computer use tools** under **Advanced** with dynamically discovered MCP server chips and optional extra/exit tool lists, gateway drift detection with **Keep it** / **Use Iris's**, inline availability warnings, shown only when a connected gateway reports `tool_routes` support, which no released Hermes version has yet), synced to each profile's `tool_routes` (`name: computer_use`). [Details](docs/models.md#computer-use-model-routing)
- **Failed host update recovery** — See when a host did not take a list and retry after a fresh check.
- **Removed agents' settings** — Keep or remove model settings of agents that are no longer configured.
- **Offline host recovery** — Keep saved values while a host is offline and reload when it answers.

## Know when a fallback answered

[Technical details](docs/models.md#model-notices-in-the-chat)

- **Fallback notice** — Show an amber warning line under a turn, as soon as the backup answers (from gateway switch events or when Iris detects a different answering model), naming the model that answered, the models that failed and a short reason (the full reason on hover).
- **No-model-answered notice** — List every model tried, in the same warning style, when no model could answer a turn.
- **Fallback marker on the model button** — While a chat's latest turn is answered by a fallback, the composer's model button shows that model with `⚠ · fallback`, without changing the chosen model; cleared by the next turn or by picking a model.
- **Computer-use routed notice** — Show a quiet `↪ Used <Model> (<Effort>) for computer use` line outside collapsible activity when a turn uses a temporary tool route, never triggering fallback failure wording (unless a fallback switch takes precedence on the same turn).

## Sign in to providers

[Technical details](docs/models.md#provider-sign-in)

- **Provider status per host** — See each provider's sign-in state, model count, source and expiry per host and profile.
- **Refresh providers** — Ask a gateway to re-check every provider and its models.
- **Local & custom endpoints** — Create, edit and delete a profile's named OpenAI-compatible endpoint, test model discovery and save a manually entered model ID while the endpoint is offline. [Technical details](docs/models.md#local-and-custom-endpoints).
- **Desktop local model lifecycle** — Configure trusted loopback start and stop commands, GPU exclusivity and an optional conflict port, then confirm load, swap or unload in the chat model picker, or unload a loaded model from the status bar's GPU panel. [Technical details](docs/models.md#desktop-local-model-lifecycle).
- **One-time code sign-in** — Sign in with a device code shown in Iris and approved in the browser.
- **API key entry** — Send an API key to the gateway's environment file, confirming before a replace.
- **Host command** — Copy the exact terminal command for sign-ins that only work on the host, then re-check.

## Manage provider accounts

[Technical details](docs/models.md#provider-accounts)

- **Accounts menu** — Inspect the open chat's profile and switch which pooled account a provider uses first from the top bar (requires the bridge plugin).
- **Account order** — Drag pooled accounts (or use touch controls on a phone) into the order they are tried in **Settings → Providers & accounts**.
- **Rename an account** — Give a pooled account a readable name.
- **Try limited accounts again** — Clear rate-limit and quota marks on a provider's accounts in **Settings → Providers & accounts** and the top-bar **Accounts** menu.

## Sub-agents and @model routing

[Technical details](docs/conversation.md#sub-agents)

- **Sub-agent pills** — One slim model-tinted pill per worker under the turn that delegated it: logo with a working halo, model name and cleaned task (`Fable 5.2 · Audit theme colors`), live status where there is room and timer (**Waiting to start…** while queued), then a completion dot and final duration, or **Failed**, **Needs approval** or **Stopped**. Click to open its stream, again to close, another to swap; Compare beside them.
- **Work pane** — One compact floating glass pane docked flush to the chat's right edge for this chat's sub-agents and background tasks, that slides out when either starts. For sub-agents: logos with working halos, a live count that names working, returned, failed and stopped workers apart, Compare, a collapsible list of compact rows (task first with elapsed time, model plus status/activity underneath, falling back to model first when no task is known) that open a worker's stream like its pill, and header collapse/tuck buttons that slide the pane into a slim right-edge pull-out pill lip (showing a spinner and active count while working, or a quiet `‹` chevron when idle). Stays open after completion and remembers a dismissal until the next run or a new background task, even when they overlap. Lists the latest run (the workers of the most recent delegating turn, plus any older run still working) and counts only that; finished older runs sit under a collapsed **Earlier in this chat (N)** group with a heading per run. As tall as its rows up to the height of the chat, with a bottom handle to set the height by drag or keyboard (remembered; double-click or `Enter` returns to fitting).
- **Sub-agent stream pane** — Upper section of **Agents** for the inspected worker: logo with halo, task and model with status and elapsed time in the header, return to roster, assigned task, chronological multi-turn history (steers, follow-up replies, per-turn reasoning, slim expandable tool calls with folding, and replies), a live log that says when it can no longer be read, a note explaining a worker blocked on an approval, and returned output as markdown; **Steer** and **Stop** pinned below while it runs, switching in place to **Reply** (preserving any typed draft) once finished to continue the sub-agent on its existing conversation via `plugin.iris-gateway-bridge.subagent_continue`, with **Reply…** in the sub-agent right-click menu. Follows the newest step while the worker runs, until the reader scrolls up, with **Jump to latest**. Reads the newest page of a long transcript, earlier steps on request, only while open, and recovers after a gateway restart.
- **[Right-rail Agents tab](src/lib/components/AgentsTab.svelte)** — Browse live and historical workers, refresh or compare them. Pills, drawer rows, roster rows and worker menus open the same stream above background tasks.
- **[Background tasks in the work pane](src/lib/components/ChatTaskRows.svelte)** — Scan single-line command rows (with spinning running indicator, plain-language titles, elapsed times, and a collapsible finished-tasks section) under the sub-agents, and select a task to open its output and controls in Agents. On their own they start as a count at the edge when the list would cover the messages. [Behavior checks](src/lib/components/backgroundTasksPanel.svelte.test.ts).
- **Background tasks** — In the Agents tab: the commands agents left running in the background, for **This chat** or **All profiles**, with agent badge, link to the owning chat, live run time and state; in-place output viewer (follow, **Jump to latest**, **Refresh**); **Pause** / **Resume** where the gateway supports it and **Stop** behind a confirmation. Compact rows leave room for both details. The two sections scroll independently. Refresh preserves output and marks unavailable tasks stale until confirmed. Both scopes discover new commands during a running turn. The visible list also polls for running or paused tasks and connecting gateways. It explains what is missing on hosts that cannot list tasks. A gateway restart from Iris (banner or update) first lists the running tasks with Cancel, stop-and-continue and continue-without-stopping, and when stopped tasks are not handed back to their agent, the post-restart recovery banner names each owning chat (with safe task-name hints/tooltips) and provides one-click buttons to jump directly to each chat without dismissing the banner.
- **Compare modal** — Side-by-side comparison of a whole run's final answers or full transcripts, one column per worker with up to four in view and the rest a sideways scroll away, with **Add worker** and per-column remove (`Esc` closes). A working column shows its current step, latest thought, last steps and latest message until the answer is there; only columns in or near the view read transcripts. Workers of other runs are never opened by themselves (except beside a run of one): they are counted (**10 in this run · 22 earlier**) and listed under their own heading in the pickers. A glass panel on a dimmed backdrop; each column's heading carries its model's tint and logo, a status pill (green Returned, red Failed or Needs approval, amber Stopped, accent Working, plain Queued, always with the words), chips for time, tool calls and tokens, and its own Copy, dimmed while there is nothing to copy. Full transcript opens on the newest 200 rows with **Load earlier** for the rest. Focus stays inside the view and the two views are keyboard tabs. Each column's picker is a bounded list of one-line entries (model, status, duration, start of the task) with full keyboard support, and final answers render as markdown. Offered wherever a session has two or more workers; the right-click **Compare…** item is left out below that.
- **First-class `@model` routing** — Unified `@` composer palette inserts `@model:<provider>/<model>` chips (a chip requests a model while the agent passes `target_model` when delegating); `iris_models` delegation provider routes `delegate_task` with fail-closed validation against authenticated providers; neither one-click **Install bridge** nor source/rebuild [bridge sync](src-tauri/src/deploy.rs) mutates `delegation.backend` in `config.yaml`, preserving unset and explicit choices until the user opts in via **Settings → Agents → \<agent\> → Models → Advanced** or the in-chat **Enable `@model` routing** prompt.
- **Inline model mention pills** — `@model:` mentions in the composer and sent user messages render as static model-tinted pills with the model's logo and readable name: recognised models, every model the composer offers (custom providers included) and named routes. A pill is selected as one unit, the typed text stays what is selected and copied, a screen reader reads it as text in the sentence, and unknown or malformed mentions stay plain text. The composer's draft chips read the text by the same rules.

## Workspace rail frame

[Technical details](docs/workspace.md#rail-frame)

- **Open and close the rail** — panel button at the right end of the chat header (the Schedules header, or the corner of the empty view), `Ctrl+Shift+R`, or the rail's × (when one pane is open); tab content loads on demand.
- **Split panes and maximize** — Split into up to two independent side-by-side panes (`Ctrl+\` or the header Split button); each pane has its own **×** button (and **Close pane** in its tab menu) to close that pane while keeping the other open, and Maximize expands the rail over the center chat column while keeping the sidebar visible.
- **Switch tabs** — Up to seven tabs (Environment, Artifacts, Files, Terminal, Sandbox once one is set up, Changes, Agents) by click or arrow keys, `Home` and `End`; all named from 568 px per pane; below that (scaled by app text size), narrow desktop panes name only the open tab when space allows, while every tab still fits.
- **Resize the rail** — Drag, keyboard or double-click the left edge, from 320 px wide to a minimum of 480 px of chat beside the sidebar when space allows; `Esc` cancels a drag.
- **Normal and Wide presets** — One button toggles between the default 420 px and half the window.
- **Room for the chat in small windows** — Where the sidebar, the chat and the rail do not all fit, the sidebar closes while the rail is open, slides over the chat when asked for, and returns when the rail closes.
- **Overlay in narrow windows** — In a phone-sized window the rail covers the workspace, has a horizontally scrolling strip of named tabs, and omits resize, split and maximize.
- **Remembered rail state** — Open state, width, tab, split state and secondary tab are saved in `ui` and restored at launch; the Sandbox tab is per session and never starts open.

## Inspect the chat environment

[Technical details](docs/workspace.md#rail-frame) · [Environment tab](src/lib/components/EnvironmentTab.svelte) · [Context usage detail](src/lib/components/ContextUsageDetail.svelte)

- **Environment sections** — Inspect host health, project docs, session metrics, skills, session changes, open outputs, background tasks, and the optional **Sandbox setup** invite card; show or hide sections via **Customize sections (`⋮`)**.
- **Instructions and memory** — Quick shortcuts to open project instruction files (`AGENTS.md`) and memory (`MEMORY.md`) in Artifacts.
- **Context & Usage** — Inspect per-section context breakdown and inspect raw messages on demand.
- **Session export** — Export the full session transcript as JSON.

## Artifacts

[Technical details](docs/workspace.md#artifacts-tab)

- **Open files from the chat** — File links, paths and file names written as code are verified against the session's working folder (including normal dot-folders such as `.claude/` and `.github/`, while skipping `.git` and secret paths) so only openable files appear as purple pills with a [file type icon](src/assets/file-icons/README.md) alongside previewable `MEDIA:` chips; missing or refused names stay gray code pills. A name alone [resolves to the unique shallowest match](docs/workspace.md#links-in-the-chat) or asks **Which one?** when matches tie.
- **Markdown viewer** — GFM with highlighted code, Mermaid diagrams, local pictures and links that open further artifacts.
- **Isolated HTML viewer** — Script-only sandboxed frame with a Preview/Source switch and no access to Iris; self-contained pages up to 25 MB, with embedded data left out of a large page's source.
- **Image and PDF viewer** — Images with Fit/100% on a checkered backdrop; PDFs in the WebView's viewer.
- **Code and diff viewer** — Highlighted read-only source with sticky line numbers, language badge and Copy.
- **Comments** — [Comment on selected words or a changed line](docs/workspace.md#comments) and add the comments to the message box as a numbered list; a file that changed meanwhile is named first.
- **Pin to project** — [Pin the file on screen](docs/workspace.md#pins) and find it under **Pinned in** *project* in Environment, in every chat of that project; a file that is gone is marked, never dropped.
- **Per-session shelf** — Up to 12 pills per session, deduplicated by resolved path, kept in memory until quit.
- **Open or save outside Iris** — [Open in browser, Reveal in folder or Download](docs/workspace.md#opening-or-saving-a-file-outside-iris), for files on screen and for those too large or without a viewer.
- **Reload and error states** — Reload re-reads a file; missing, too large, unsupported, refused, invalid, no plugin and unreachable each get their own message.
- **Secret-file refusal** — `.env`, key files, credential folders, Hermes and Iris keys, `.git` contents and network paths are never opened.
- **Remote host files** — Files on another computer are read through the optional bridge plugin.

## Files

[Technical details](docs/workspace.md#files-tab)

- **Session file tree** — Tree rooted at the session's working folder or project folder, with lazy per-folder loading.
- **Browse another root** — Breadcrumbs, `…` and Show only this folder re-root the tree; the house button returns.
- **Hidden items toggle** — `.git`, `node_modules`, `target`, `__pycache__` and system-hidden files appear on demand.
- **Whole-folder filter** — Multi-word name search across the folder (up to 200 matches), skipping dependency and build folders.
- **Git status dots** — Modified, added and untracked markers on files and their folders.
- **Row actions** — Open in Artifacts, Open in browser (web pages), Attach to chat, Copy relative path and Copy full path.
- **Open in the file manager** — Explorer, Finder or xdg-open for local folders in the desktop app.
- **Keyboard tree navigation** — Arrow keys, `Home`/`End`, `Enter`/`Space` and `Shift+F10` row menu.
- **Remote host listing** — Folders on another computer listed through the bridge plugin.

## Changes

[Technical details](docs/workspace.md#changes-tab)

- **Session-specific scope (`This session` default)** — Lists only files created, edited, patched, moved or deleted during the open session (from up to 20 history pages and live runs), cross-referenced with git badges/line counts and working in non-git folders; a file without a difference reads **committed** only when the chat proves the commit, else **no current change**; empty state links to **Repo** when unrelated uncommitted files exist.
- **Repository scope (`Repo`)** — Up to 2,000 files differing from the last commit across the repository, labelled **Repository**, with branch, kind letter and line counts; read-only.
- **Diff and file preview in Artifacts** — Clicking a git-changed row opens or replaces its diff, with the file's line numbers, in the Artifacts tab; clicking a session file without a git change opens its workspace file preview in Artifacts (deleted files show a clear notice).
- **Refresh on tool and turn end** — List reloads on open, on Refresh, when a live file-mutating tool finishes, and when a session turn finishes, with no timer.
- **Secret diff refusal** — Secret files are listed but their diffs are never shown.
- **Remote repository changes** — Changes on another computer listed through the bridge plugin.
- **Project scratchpad** — One autosaved Markdown note per project, stored beside the config file, never in the project or sent to a gateway.

## Terminal

[Technical details](docs/workspace.md#terminal-tab)

- **Local shells** — PowerShell 7 or Windows PowerShell on Windows, the login shell elsewhere, in a real PTY.
- **Session start folder** — New shells start in the local session's folder or repository root, else the home folder.
- **Multiple sub-tabs** — Up to 16 shells, each ending with its sub-tab; ended shells stay readable.
- **Send selection to chat** — Selected terminal text is appended to the draft as a fenced code block.
- **Copy, paste and clear** — `Ctrl+C`/`Ctrl+Shift+C` copy, `Ctrl+V` paste, Clear empties scrollback.
- **Themed terminal** — Colours and font follow the active Iris theme and system contrast.
- **Desktop-only guard** — Omitted from the rail tab strip in browsers so web/phone users keep full tab-strip width (shows a desktop-only note only if explicitly requested), and rejected server-side so no browser client can open a shell on the server.

## Sandbox

[Technical details](docs/workspace.md#sandbox-tab)

- **Offer to set one up** — With no sandbox yet, a card in **Environment** and in an empty **Artifacts** says what it is for and opens the setup; hide it with **Customize sections**.
- **Guided setup** — Three-step setup with starter cards and a copyable local Docker example.
- **Sandbox connection test** — Reachability plus a framing verdict from `X-Frame-Options`, `frame-ancestors`, certificates and mixed content.
- **Embedded or window display** — Sandboxes show inside the rail or in a dedicated window, as tested or chosen.
- **Sandbox toolbar** — Selector, reachability, Reload, Wide, dedicated window, external browser, Disconnect/Connect and Settings.
- **Open per chat session** — The Sandbox tab is open only in the sessions it was opened in, each with its own selected sandbox; other sessions do not load it, and the state is not kept across restarts.
- **Keep connected** — Optionally keeps the frame loaded across tab switches for the current run of Iris.
- **Open for agent tools** — Matching tool names open the rail on the sandbox once per reply in the chat on screen.
- **Close when the agent is done** — A tab an agent opened closes when one of the sandbox's release tools succeeds, or after a later reply that did not use the sandbox, on or off screen; a tab the user opened or took over stays.
- **Manage sandboxes** — Settings → Sandboxes adds, tests, renames, edits and removes entries.

## Remote workspace access

[Technical details](docs/workspace.md#remote-hosts-and-the-bridge-plugin)

- **Bridge plugin routes** — Optional plugin routes serve previews, listings, git status, search, changes and diffs for agents on other computers.
- **No-plugin fallback** — Without the plugin, each tab explains what to install and local tabs stay usable.

## Adjust the workspace

[Technical details](TECHNICAL-GUIDE.md#interface-contracts) · [Shortcut registry](src/lib/shortcuts.ts)

- **Settings search** — find a page, a single setting or a keyboard shortcut by name and open it.
- **Settings navigation** — sections under four headings, switched by mouse or keyboard; preferences and explicit forms save separately.
- **Chat width** — choose one of four widths for the transcript and the message box, whose edges line up with the replies. Both shrink to fit beside open panels. [Long links and inline code wrap](src/dev/check_chat_links.py) while fenced code scrolls independently.
- **Regional text zoom** — adjust and reset chat, sidebar and app text size (top bar, status bar, workspace rail, Settings, dialogs and menus) independently by key, wheel or setting, kept per device and applied before the first paint; code views, terminal output and HTML previews keep their own sizing rules. [Coverage check](src/lib/textZoomCoverage.test.ts)
- **Surface contrast** — select popup transparency with system accessibility overrides.
- **Themes** — Dusk (dark), Morning (light) or the system's choice, kept per device and applied before the first paint. [Theme checks](src/lib/theme.svelte.test.ts), [contrast checks](src/theme/theme.test.ts)
- **Bundled fonts** — the same text and code fonts on every computer, [with their licences](src/assets/fonts/README.md).
- **Status bar layout** — show, hide or compact indicators as width changes; figures appear once there is something to show; the message count of the open session sits with the session figures.
- **GPU status** — follow the current chat host's NVIDIA utilization and video memory, open connected-host device details, unload a loaded local model from the panel, and show or hide the item from Appearance or the status bar menu. [Polling and formatting checks](src/lib/gpuStatus.test.ts).
- **Keyboard navigation** — find shortcuts by area and switch views, focus search, refresh or jump to approvals.
- **Dialog controls** — confirm consequential actions in context and cancel without committing them.

## Maintain an installation

[Technical details](TECHNICAL-GUIDE.md#updates-and-recovery) · [Updater tests](src/lib/updater.test.ts)

- **Install on Windows, macOS or Linux** — a setup program, a disk image (beta), or a `.deb` or AppImage (beta). [Steps](docs/quickstart.md#1-install-iris) · [release build](.github/workflows/release-installers.yml)
- **Installation details** — see the Iris version, build date, commit and distance from the matching release tag separately from gateway versions. Locate the configuration file and copy a secret-free diagnostics summary (`Copy diagnostics`) for bug reports.
- **Channel selection** — follow Stable tags or Main commits, with scheduled and on-demand checks.
- **Update preview** — inspect version delta, action, active runs and plugin impact from the status bar or **Settings → Updates & about**.
- **Verified installer or external link** — download a matching Windows installer over HTTPS from GitHub, verify its SHA-256 digest before launching, or open the release or source page when offered.
- **Source updates** — switch to the selected tag or fast-forward Main, rebuild and relaunch where supported.
- **Local build detection** — distinguish a development reload, a ready executable and a required rebuild.
- **Bridge synchronization** — detect installed file changes and sync the optional plugin on the local host.
- **Outdated gateway bridge signal** — when any connected gateway (local or remote) runs a bridge plugin behind the version (or code fingerprint on Main) carried by this Iris build, a quiet **Plugin behind · \<gateway\>** button appears in the status bar (and on **Settings → Status** on a phone) and opens the update dialog / **Settings → Gateways**; hidden when all gateways are current or without the plugin. [Details](docs/transport.md#bridge-plugin-core)
- **Update other gateways together with Iris** — the Iris update dialog lists every other connected gateway whose bridge plugin will be behind after the update unchecked by default (opt-in) with a **Select all / Clear all** toggle (for both Stable installers and Main/Stable checkouts, including paired browsers), hands off wait-for-idle updates before Iris restarts without interrupting work or duplicating the local gateway's sync, and reports each gateway's result (**updated**, **waiting**, or **failed and restored**) in the quiet status bar slot once Iris is back. [Details](docs/transport.md#bridge-plugin-core)
- **Hermes status & dual-channel update readout** — the plain-text **Hermes v…** item in the status bar appends non-zero `stable` and/or `main` behind counts for the primary gateway and opens a multi-gateway popover ([HermesStatusPanel.svelte](src/lib/components/HermesStatusPanel.svelte)) showing every configured gateway's version and `stable`/`main` status (also shown under **Gateways** on **Settings → Status** and in **Settings → Gateways** with the update command). [Checks](src/lib/hermesUpdates.svelte.test.ts)
- **Gateway recovery** — track restart stages and late health recovery without treating degraded status alone as a restart request; the post-restart recovery banner ([RestartResumeToast.svelte](src/lib/components/RestartResumeToast.svelte), [tests](src/lib/components/restartResumeToast.svelte.test.ts)) summarizes resumed, re-attached, and approval-paused chats and gives one-click named chat links (with safe stopped-task hints) for any stopped background tasks not handed back to their agent.
- **Restart timing** — wait for live work or confirm **Restart now** when offered.
- **Resume active sessions** — reconnect or continue eligible work after an Iris-initiated restart by default (**Settings → Chat → Continue interrupted sessions**); pending questions and approvals still wait for you.
- **Old Browser tab data** — inspect and delete leftover Windows data from earlier versions in **Settings → Updates & about**. [Details](docs/workspace.md#data-of-the-former-browser-tab)

## Connecting to gateways

[Technical details](docs/transport.md#gateway-client)

- **Multi-host gateway connection** — One window combines local native gateways, remote HTTPS native gateways, and older `:8642` HTTP API hosts (named HTTP profiles use `/p/<profile>`).
- **Native gateway client** — Local hosts (via the local `hermes` ticket channel) and opted-in remote HTTPS hosts (via `X-Hermes-Session-Token` + single-use socket tickets) share one `/api/ws` socket and `native-http` per host with zero `:8642` traffic; existing remote hosts on `auto` and hosts explicitly set to **HTTP API — older mode (:8642)** use the HTTP API.
- **Cross-agent lists** — Sessions, jobs, approvals and running turns are fetched from every agent in parallel. Each host's sessions show when that host answers. An offline agent is reported and doesn't hold back or break the list.

## Using Iris in a browser

[Technical details](docs/transport.md#web-transport-iris-web)

- **Web server** — `iris-web` serves the Iris interface and supported commands over HTTP, with live events over SSE.
- **Phone & web** — a switch in the desktop app's **Settings → Phone & web** serves this Iris to your phones, tablets and other browsers, over a private address or the home network. [Details](docs/transport.md#web-and-mobile-access-desktop-app)
- **Device pairing** — a browser pairs once with a one-time code, scanned as a QR code or typed as six digits, and stays signed in with a key of its own that never leaves it; only the pairing flow, device sign-in route and `/api/health` answer an unpaired browser. On its first opening right after pairing, the newly paired device opens straight into the most recently active ordinary chat (leaving named links, notifications, later openings and the desktop window untouched). [Details](docs/transport.md#device-pairing)
- **Paired devices** — list, rename and remove devices in Settings; removing one signs it out at once, and turning access off keeps the list.
- **A layout per device** — sidebar, rail, text sizes, density, chat width and status bar are kept by each browser for itself; Smart Folders, grouping, ordering, favorites and the other workspace settings are shared and follow to every open device. [Details](docs/workspace.md#saved-preferences-per-device-or-shared)
- **A private address** — with Tailscale on the computer, one button gives Iris a private https address for your own devices, at home or away, that a phone can install Iris from; it becomes the address in the pairing code, and a second button removes it. While it is in use the home network stays closed. Without it, Iris offers the home-network address and says what it cannot do. [Details](docs/transport.md#a-private-address)
- **Keeps running for your devices** — while access is on, closing the window leaves Iris in the tray (Open Iris, the access switch, Quit Iris), with a one-time note the first time; an optional setting starts Iris hidden when you sign in to the computer. With access off, closing the window quits as before. [Details](docs/transport.md#keeping-iris-running)
- **Pairing for `iris-web`** — the same sign-in is in front of the headless server unless it is started with `--no-pairing`; `iris-web pair` prints a code. Loopback `X-Forwarded-For` headers are ignored by default and honored only with `--trust-proxy` (or automatically in desktop Phone & web only while a private-address forwarder is active).
- **Web upload quotas & burst limits** — Browser attachment uploads enforce a staged storage cap (1 GiB / 500 files, pruning expired uploads before returning `507`) and per-client concurrency and rate limits (`429`); AI-triggering web routes (`send_turn`, `start_run`, live voice sessions, session title generation, and scheduled job runs) enforce per-device concurrency and rate limits (`429`), and the bridge plugin validates caller-supplied title models against the profile catalog and caps title bursts per profile.
- **Installable web app** — The manifest and a cache-free service worker make Iris installable. An installed copy still needs the server.
- **Background recovery on phones and tablets** — The event stream is replaced after the page was frozen, went silent or changed network. A page that missed updates, also because it was too slow for them, requests replay and reconciles (showing a gap if events exceeded the replay window). [Details](docs/transport.md#catching-up-after-missed-events)
- **Desktop-only features explained** — Terminal, local file-manager/open actions, native screen/clipboard capture, local path staging and desktop rebuilds require the native app.
- **Attachments from a browser** — a phone, tablet or other browser attaches its own photos and files through the device's picker, paste or drop; each is sent to the server and then handled like any other attachment.
- **Standalone Preview mode & static public demo** — runs Iris in-browser against in-memory sample data (two hosts, three agents, transcripts, approvals, sub-agents, schedules, diffs and files) with a top-bar **Preview mode** guide popover offering one-click interactive demos and a GitHub Releases download link; builds as a subpath-safe static site via `pnpm run build:demo` (`VITE_BASE_PATH`, `VITE_IRIS_FORCE_PREVIEW=1`) without probing `/api/health` or registering a service worker, and deploys automatically to GitHub Pages. [Details](TECHNICAL-GUIDE.md#standalone-preview-mode) · [Transport](docs/transport.md#standalone-preview-mode)

## Extending a gateway with the bridge plugin

[Technical details](docs/transport.md#bridge-plugin-core)

- **Plugin installation** — The plugin is copied into the gateway's Hermes home, enabled and loaded on restart. Iris can sync it for a gateway on the same computer.
- **Version and fingerprint reporting** — `bridge_info.py` embeds the `plugin.yaml` version and line-ending-insensitive SHA-256 code fingerprint in `GET /api/iris/approvals` and WS `plugin.iris-gateway-bridge.approvals` for every profile (added in `0.15.1`).
- **Verified self-update** — `bridge_update.py` lets a gateway download and verify official `stable` (checksummed archive) or `main` (commit-verified tarball) updates over HTTPS and apply them with a detached worker (transient systemd service on Linux, including non-root system units with lingering), strict per-gateway target isolation, in-band supervisor restarts with PID-identity checks, up to 24-hour wait-for-idle with cancellation, adapter-derived health verification (specific IPv4/IPv6 bind or same-family loopback, no proxies or redirects, falling back to supervisor unit + load marker when unknown or HTTPS) and plugin-load verification, and start-limit-safe automatic rollback that waits for post-restart work on an answering gateway before restoring, without Iris ever sending code or addresses.
- **Session folder and git fields** — Session rows gain `cwd`, branch, repository root and title source, and `cwd` is stored on create.
- **Additive, per-module routes** — Routes are added to the gateway's own table under every profile. A module that can't install leaves the others working.

## Keeping credentials safe

[Technical details](docs/transport.md#secrets-and-credentials)

- **Token handling** — Rust adds stored credentials to gateway requests without returning them to the UI. Web clients update or clear host keys exclusively through `settings_set_host_token` and `settings_clear_host_token` (legacy `set_host_secret`/`delete_host_secret` routes are not exposed over HTTP).
- **Credential stores** — The desktop app uses the OS credential manager, `iris-web` uses `secrets.json`, and both accept `env:` references.
- **Attachment and URL probe hardening** — Browser clients upload via `/api/attachments/upload` (`attachments_stage_paths` is desktop-only), attachment staging/preview/upload refuses sensitive credential files and direct Windows UNC/network-share paths, and usage-source and sandbox URL probes block cloud-metadata/link-local addresses and unvalidated redirects while keeping loopback, LAN, and private-network destinations working.
- **Main-window command gate & desktop CSP** — Only the main Iris webview can call a backend command; other pages shown inside Iris cannot. The desktop webview also enforces a Content Security Policy (`tauri.conf.json`), while HTML artifacts render from an isolated local loopback preview origin inside a sandboxed iframe so their own scripts still run safely.
