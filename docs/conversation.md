# Conversation: Chat, Runs, Approvals and Scheduled Jobs

This guide covers how Iris talks with an agent: the composer, sending a turn, the durable run stream, how stored and live turns are drawn, reply Markdown and inline media, attachments, approvals, steering and stopping, run recovery, turns started by other clients, the per-session figures in the status bar, and the Crons view. Hosts, transport, settings, keyboard shortcuts, the sidebar, the model controls and the right rail's tabs each have their own guide; this one links to them only where the chat hands over.

Two rules run through all of it:

- **The webview never holds a gateway token or file content.** Every request to a gateway is built in Rust (`src-tauri/src/`), and attachments are named by id or path; Rust reads, fits, uploads and sends them.
- **A turn looks the same while it streams, after it ends, and after a reload.** Stored messages and the live run are turned into one structure (`Turn`) by two builders in [`transcript.ts`](../src/lib/transcript.ts), and one set of components draws it.

## Scope and source map

| Area | Frontend | Rust | Bridge plugin |
|---|---|---|---|
| Chat view, composer, transcript | [`ChatWorkspace.svelte`](../src/lib/components/ChatWorkspace.svelte), [`ChatArea.svelte`](../src/lib/components/ChatArea.svelte) | | |
| Run lifecycle (send, follow, recover, approve, steer, stop) | [`App.svelte`](../src/App.svelte) (`handleSendTurn`, `sendFirstTurn`, `trackRun`, `handleRunStreamEvent`, `recoverStreamDisconnect`, `finalizeCompletedRun`, `handleApproveTurn`, `handleSteerTurn`, `handleStopTurn`) | [`lib.rs`](../src-tauri/src/lib.rs) (`start_run`, `get_run`, `approve_run`, `steer_run`, `stop_run`, `subscribe_run_events`), [`gateway.rs`](../src-tauri/src/gateway.rs) (`start_run`, `control_run`, `stream_run_events`, `SseParser`) | |
| Run state reducer | [`runs.ts`](../src/lib/runs.ts), [`turnTiming.ts`](../src/lib/turnTiming.ts) | | |
| Transcript model | [`transcript.ts`](../src/lib/transcript.ts), [`messageTime.ts`](../src/lib/messageTime.ts), [`chatBubbles.ts`](../src/lib/chatBubbles.ts) | | |
| Activity stream | [`ActivityStream.svelte`](../src/lib/components/ActivityStream.svelte), [`ActivityLine.svelte`](../src/lib/components/ActivityLine.svelte), [`LiveStatusLine.svelte`](../src/lib/components/LiveStatusLine.svelte), [`activityScroll.ts`](../src/lib/activityScroll.ts) | | |
| Reply Markdown and inline media | [`markdown.ts`](../src/lib/markdown.ts), [`ReplyMarkdown.svelte`](../src/lib/components/ReplyMarkdown.svelte), [`inlineMedia.ts`](../src/lib/inlineMedia.ts), [`inlineMediaIpc.ts`](../src/lib/inlineMediaIpc.ts) | [`inline_media.rs`](../src-tauri/src/inline_media.rs) | `attachments.py` (`/api/iris/media`) |
| Composer helpers | [`composerLists.ts`](../src/lib/composerLists.ts), [`composerScroll.ts`](../src/lib/composerScroll.ts), [`slashCommands.ts`](../src/lib/slashCommands.ts), [`SlashPalette.svelte`](../src/lib/components/SlashPalette.svelte), [`MentionPalette.svelte`](../src/lib/components/MentionPalette.svelte) | | |
| Attachments | [`attachments.ts`](../src/lib/attachments.ts), [`attachmentsIpc.ts`](../src/lib/attachmentsIpc.ts), `AttachMenu`, `AttachmentChips`, `AttachmentPreviewDialog`, `ProjectFilePicker`, `ScreenshotPicker`, `AttachUrlDialog` components | [`attachments.rs`](../src-tauri/src/attachments.rs), [`attachment_send.rs`](../src-tauri/src/attachment_send.rs), [`attachment_host.rs`](../src-tauri/src/attachment_host.rs), [`attachment_commands.rs`](../src-tauri/src/attachment_commands.rs), [`project_files.rs`](../src-tauri/src/project_files.rs) | [`attachments.py`](../plugins/iris-gateway-bridge/attachments.py) |
| Approvals | [`ApprovalCard.svelte`](../src/lib/components/ApprovalCard.svelte), `runs.ts` approval helpers | `gateway.rs` (`list_pending_approvals`, `respond_pending_approval`) | [`approvals.py`](../plugins/iris-gateway-bridge/approvals.py) |
| Turns started elsewhere | [`remoteRunning.ts`](../src/lib/remoteRunning.ts) | [`running_sessions.rs`](../src-tauri/src/running_sessions.rs) | [`running_sessions.py`](../plugins/iris-gateway-bridge/running_sessions.py) |
| Session figures | [`statusBar.ts`](../src/lib/statusBar.ts), [`StatusBar.svelte`](../src/lib/components/StatusBar.svelte), [`StatusBarIcon.svelte`](../src/lib/components/StatusBarIcon.svelte) | [`session_metrics.rs`](../src-tauri/src/session_metrics.rs) | [`session_metrics.py`](../plugins/iris-gateway-bridge/session_metrics.py) |
| Scheduled jobs | [`CronsWorkspace.svelte`](../src/lib/components/CronsWorkspace.svelte) | `lib.rs` (`list_all_jobs`, `create_job`, `patch_job`, `delete_job`, `pause_job`, `resume_job`, `run_job_now`), `gateway.rs` (`list_jobs`, `list_all_jobs`, `job_action`) | |

Session state is keyed by `<agentId>:<sessionId>` (`sessionKey` in `App.svelte`). `App.svelte` owns everything that must survive leaving a session: `activeRuns`, drafts and chips per session (`draftsBySession`, `attachmentsBySession`), `historyVersions`, metrics and usage per session, and the gateway-wide approvals. `ChatWorkspace.svelte` is remounted with the selected session's slice and owns only view state (fold choices, expanded lines, scroll pinning, palettes, errors), which it resets when the session in view changes.

## Sending a turn

**From the composer (`handleSubmit` in `ChatWorkspace.svelte`):**

1. The draft is trimmed. Nothing typed and no chips: nothing happens.
2. With no chips, a built-in command (`parseBuiltinCommand`) runs locally and is never sent (see [Slash commands and skills](#slash-commands-and-skills)).
3. While a turn is running, the text is a steer, not a message (see [Steering and stopping](#steering-and-stopping)).
4. `sendBlocker(attachments)` refuses the send while an upload is unfinished or failed, with its reason in the composer.
5. The send records `pendingSend` (drawn as a pending turn: the user bubble and a status line **Sending**, "waiting for the gateway to accept the turn") and `sendAnchor`, the highest stored message id at this moment (used to recognise the stored copy of this turn later). The draft and chips are cleared and the transcript is pinned to its end.
6. On failure the text and chips come back (after any chips attached while the request was out) and the error shows above the composer, but only if the same session is still in view.

**Existing session (`handleSendTurn` in `App.svelte`):**

- A session that cannot take a message as it is (`canSendDirectly` is false: its `source` is not `api_server`, `bot_room` or empty, and it is not one of the gateway's own sessions on an agent that runs over the session connection) was started by a messaging platform or another surface and is read-only over the API. Sending forks it first (`POST /api/sessions/{id}/fork`): the fork replaces the parent row in the list, inherits its project, pin and reasoning effort, and becomes the selected session. The composer says so in a note above the box and the button reads **Fork & Send**.
- The send time is taken before the request, so the time to first token includes admission.
- `requestRun` calls `send_turn` (Rust composes the message from the text and the chips, see [Attachments](#attachments)) with `{ session_id }`, the session's `cwd` and an idempotency key `iris-<epoch ms>-<random>`. A response without `run_id` is an error.
- The listed message count is bumped at once and the gateway's own count follows on the next refresh. A session that somehow has no name yet gets one started beside the turn.
- `trackRun` creates the run state (`createInitialRunState`), maps `runId` to the session key, stores it in `activeRuns` (replacing any finished run of that session) and calls `subscribe_run_events` with no `Last-Event-ID`.

**First message of a new session (`sendFirstTurn`):** a new session exists only in Iris until its first message (pending sessions are covered in the sidebar guide). While the message is on its way the session is locked (`sendingPendingKeys`): it is not discarded on leave and its agent, folder and model cannot change.

1. If no model was chosen and the agent's model list is not loaded yet, it is fetched once so the first message goes out on the default model the Agents settings name (`withDefaultModel`, `startModelFor`). A model or effort picked during that wait is kept.
2. `createSession` uses `session.create` on a native host or `POST /api/sessions` in HTTP API mode. A native failure is reported, not retried against the older API.
3. For a chosen model, fit the explicit effort, last chosen level or Medium (in that order) to the model, omitting effort for models without a control. Native mode remembers the choice and can send a `model_override` if the session cannot be changed immediately. HTTP API mode uses `POST /api/sessions/{id}/model` with `model_options.reasoning_effort`.
4. `requestRun`. On any failure the just-created gateway session is removed again (`removeUnusedGatewaySession`), the placeholder stays, and if the user has moved to another session the text and chips are kept as that placeholder's draft.
5. On success the placeholder is replaced by the real session; anything typed or attached meanwhile moves with it; a pin set on the placeholder is applied with `PATCH`; naming starts; `trackRun` follows the run.

**Two ways to the gateway.** `send_turn` (`attachment_commands.rs`) composes the message once and then sends it one of two ways. Native hosts use the shared connection (`prompt.submit`, `image.attach_bytes` for pictures, run ID `adm_<admission id>`). Remote and explicitly older-mode hosts use `POST /v1/runs`. `runs.ts` consumes native events (`message.start`, `tool.start`, `tool.complete`, `approval.settled`, `message.complete`) alongside HTTP API SSE names. When you join a running turn, Rust attempts to replay `session.events.since(last_sequence: 0)` or recover `snapshot.inflight.assistant`; see [joined-turn rendering](#turns-started-elsewhere). Existing `api_server` chats remain writable and show **Older chat** on native hosts. The [transport guide](transport.md#session-connection-gateways-on-this-computer) owns the details.

**Pictures in stored messages.** Either way the gateway stores a picture as a path on its own host, and the transcript shows the local copy Iris kept of what it sent, found by the content hash in that path (`storedImageHash`, `hash_from_stored_path`): the HTTP API names the file `api_<hash>.png`; an upload over the session connection keeps its own name in a folder named by the SHA-256 of its content, whose first half is the same hash. A picture Iris did not send is read from that path only on a gateway on this computer, and for the folder form only when the file really is the content its folder names.

**Rust (`gateway.rs`):** `start_run` posts `POST /v1/runs` on the stream client with a 180-second timeout (admission on a busy gateway can exceed the 20-second default), sends `Idempotency-Key`, and adds the session's chosen model to the body (`session_models.apply_to_run_body`; the model guide explains why the session lock is not enough). `control_run` (`approval`, `steer`, `stop`) uses a 45-second timeout. Ordinary calls use a 20-second total and 4-second connect timeout.

## Composer

- **Text box:** a `textarea` with `resize-y`, at least one line high and at most `max-h-48`. Its placeholder is `Message <agent>… (type / for skills & commands, @ for project files, paste or drop files)`, or `Type course-correction and press Enter to steer this run…` while a turn runs.
- **Keys** come from the shortcut registry (`matchesShortcut`): `composer.send` (Enter) sends or steers, `composer.newline` (Shift+Enter) inserts a new line. Palettes take their own keys first (`mention.*`, `slash.*`). Nothing is handled during IME composition.
- **List continuation (`composerLists.ts`):** on Shift+Enter in a Markdown list item, `continueList` computes the edit: numbered items (`1.` or `3)`, up to nine digits) continue with the next number and the same delimiter, bullets (`-`, `*`, `+`) repeat, task items continue with `- [ ] `, indentation is kept, an empty item ends the list, text after the caret moves to the new item, a selection is replaced. Following items of the same contiguous numbered block are renumbered (stopping at a blank line, a shallower line or a number that did not follow on). Inside a fenced code block nothing special happens. `continueListInTextarea` applies the result as one native edit (`execCommand`, falling back to a direct replace plus a dispatched `input`), so `Ctrl+Z` undoes it in one step. `minimalEdit` keeps that edit as small as possible.
- **Keeping the edited line visible (`composerScroll.ts`):** the box keeps its height and scrolls just enough to show the caret's line. Typing at the end jumps to the native bottom; a middle edit measures the caret's wrapped line with an off-screen mirror of the textarea. `ChatWorkspace` coalesces input events into one animation frame (`requestReveal`) and cancels it on composition, blur, pointer down and wheel, so a manual scroll is never fought.
- **Drafts** belong to the session (`onDraftChange` writes `draftsBySession[key]`). Pending sessions persist theirs in `session-state.json`; drafts of gateway sessions live in memory only.
- **Controls under the box, left to right:** the attach button, the agent and folder controls (editable only before the first message), the model picker (the model guide covers it) and, from medium widths, the hint `/skills · /model · /fork · /stop`. On the right: **Send** (**Sending…**, or **Fork & Send**), or **Steer** and **Stop** while a turn runs. Send is disabled while sending, while files are being staged (**Attaching…**), or when there is nothing to send.
- **Header:** the session title (italic placeholder while it is being named), a star when pinned, a **Streaming** or **Needs Approval** badge, the agent chip, host pill, project badge (dashed and marked *inferred* when the folder is a guess), git branch, an **Older chat** pill for older `api_server` chats on a local native host, a **Fork** button for gateway sessions, the message count and the time since the last update. Token usage is never shown in the header (the status bar has it).
- **Copy buttons** in code blocks are handled by one click listener on the transcript (`handleTranscriptClick`): it decodes `data-copy-code`, writes the clipboard, and shows **Copied!** for 1.4 seconds.

## Slash commands and skills

`slashCommands.ts` holds five built-in commands: `/new`, `/model`, `/fork`, `/stop` and `/title <new title>`.

- **Palette:** `extractSlashQuery` opens it while the draft starts with `/`, has no space and no line break. `filterSlashItems` merges the built-ins with the agent's skills (`GET /v1/skills`, loaded once per agent by `ensureAgentMetadata`, retried on the next selection if the agent was offline), scores names fuzzily (exact, prefix, substring, then subsequence; a description match scores 40; commands get a small bonus) and returns at most 16. The header reads **Commands & Agent Skills** and either `Loading skills…` or `N shown · Tab/Enter to insert`.
- **The palette is not shown while a turn runs.** Typing `/stop` and Enter still works then, because `handleSubmit` checks built-ins before steering.
- **Picking an item:** `/new`, `/model`, `/fork` and `/stop` run at once. `/title` inserts `/title ` for the name to be typed. A skill inserts `/<skill> ` and is later sent to the agent as an ordinary message, which the gateway expands.
- **Keys:** `slash.next`/`slash.previous` move, `slash.complete` inserts, `slash.accept` (Enter) inserts unless the draft is already an exact built-in, in which case Enter runs it; `slash.dismiss` (Esc) clears the whole draft.
- **What each built-in does (`executeBuiltin`):** `/new` starts a new session with this session's agent and project; `/model` opens the composer's model picker; `/fork` forks the session; `/stop` stops the running turn or says "No active run to stop."; `/title` renames the session. Commands are case-insensitive and ignore extra words, except `/title`, which needs a name.
- **Edges:** a built-in typed with chips attached is not run, it is sent as text; `/title` without a name is not a command and is sent to the agent as text.
- **A stored skill message.** A gateway may store a `/skill` message the way the model received it (a note that the skill was invoked, the whole skill text, then the request), which is what sessions of the session connection do. `collapseSkillInvocation` (`transcript.ts`) shows and matches such a stored message as the command and the request the user typed, for one skill and for several invoked together.

## Attachments

**Rule: the webview never holds file content.** It names a file by path or by id and shows a chip made of a name, a size and, for pictures, a small thumbnail. Rust reads, fits, uploads and sends the file, which keeps large files out of the webview's memory and keeps the gateway token in Rust, since the request that carries the file is built there.

**What the gateway accepts.** Hermes's API server takes pictures as `image_url` parts with `data:` URLs (PNG, JPEG, GIF and WebP, at most 10, in a request of at most 10 MB) and has no route for any other file. It stores a message as text with one `[Image attached at: <path>]` line per picture, the path ending in `api_<first 32 hex characters of the SHA-256 of the bytes>.<ext>`; newer gateways add one `[screenshot]` line per picture. A gateway that expands `@` references does so for API clients in its own working folder, not the session's project folder, so a `@file:` reference sent as typed would be looked up in the wrong place. A `@url:` reference has no such problem: the gateway fetches the page and appends its text. Hence:

| Kind (`StagedAttachment.kind`) | How it reaches the agent | Local host | Remote host |
|---|---|---|---|
| `image` | `image_url` part, fitted to the request in Rust (`fit_images`) | yes | yes |
| `text` (text file up to 256 KB, `MAX_INLINE_TEXT_BYTES`) | Written into the message between `--- Attached file: name ---` and `--- End of name ---` | yes | yes |
| `file` (anything else) | Named in the message by its path on the agent's host | the file's own path | uploaded first through the plugin; without it the chip is refused with the reason |
| project file, folder, `@file:` / `@folder:` reference | Named by its path on the agent's host | yes | when the plugin serves the search; otherwise the menu entries are left out |
| web page | A `@url:` reference the gateway fetches; a gateway that does not leaves the address for the agent's web tools | yes | yes |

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

A reference typed as `@file:README.md` is listed in the files block with its resolved path and left in the sentence as `@README.md`, a form no gateway expands (`mention_as_sent`; a value that could be read as another kind of reference, such as a drive letter, is put in backticks instead). A message with pictures and nothing typed is sent with the question the gateway would add itself (`What do you see in this image?`, or `…these images?` for several), so the stored text equals what Iris sent.

**Rust.**

- *Staging (`attachments.rs`, `AttachmentStore`):* files live under `attachments/` beside the config file (so `IRIS_CONFIG_PATH` isolates them). `<id>.json` describes a staged attachment; `<id>.bin` exists only for bytes Iris made itself (a clipboard picture, a screenshot, pasted text up to 8 MB). A file the user picked stays where it is and is never copied or removed. `classify` tells kinds apart from the first bytes, not the extension.
- *Clipboard and screenshots:* `read_clipboard` (`arboard`) returns copied files, else a picture, else text. `list_capture_targets` and `capture_target` (`xcap`) list and capture screens and windows; `attachments_capture` hides the Iris window, waits for the desktop to repaint, captures, and always shows the window again.
- *Sending (`attachment_send.rs`, `send_turn`):* `compose` builds the `input` and message text from the text and the chips, in chip order. `fit_images` sends a supported picture of up to 3 MB as it is, re-encodes anything else, and shrinks the largest picture step by step (2048 px q85, 1568 px q80, 1024 px q72) until the request fits a 9.4 MB budget; when it cannot fit, the send is refused with a message instead of a request the gateway would reject. `@file:` and `@folder:` references are resolved against the session's project folder (`resolve_host_path`); web pages are checked (`checked_page_url`: `http` or `https`, no sign-in details, at most 5). `send_turn` returns `{ runId, inputText, images }`; staged files are released only after the gateway accepted the run, so a failed send leaves the chips usable.
- *Uploads (`attachment_host.rs`):* `upload_file` streams the file from disk with chunked transfer encoding (the gateway's size check applies to `Content-Length`; the plugin enforces its own limit, 256 MB, while reading). Progress is emitted as `iris://attachment-progress`; `attachments_cancel_upload` and removing a chip abort the transfer and delete an uploaded copy. `host_capabilities` reports `{ local, reachable, bridge, uploads, maxUploadBytes, projectFiles, visionLookup }` per agent.
- *Project files (`project_files.rs`):* a breadth-first walk of the project folder for a local host, the plugin route for a remote one, with the same rules (dependency and build folders skipped, hidden entries off by default, bounded depth and count). Only names and sizes are read.
- *Copies of sent pictures (`SentImageCache`):* `attachments/sent/<hash>.thumb` (480 px) and `.full` (1600 px), keyed by the hash the gateway uses in the stored file name, so a reloaded message finds its picture without asking the gateway. For a local host a picture not sent from this Iris is read from the recorded path, but only when the name has the gateway's `api_<hash>.<ext>` form. The cache is bounded (400 entries).
- *Cleanup:* `attachments_prune` runs at launch with the ids saved drafts still use; staged records older than a day that nothing refers to are removed. For Iris-owned files handed over by path, the record can be gone before the file. A second pass removes unreferenced residual files after 30 days (`HANDED_OVER_AGE`). This does not apply to a user’s original files.

**Frontend.**

- `attachments.ts` holds the rules: `addChips` (duplicates refused, at most 20 chips, 10 pictures and 5 web pages, what a remote host can receive), `checkPageUrl` and `chipFromUrl`, chip upload states (`markUploading`, `applyUploadProgress`, `markUploaded`, `markFailed`, `sendBlocker`), the menu (`buildAttachMenu`), `@` references (`mentionQueryAt`, `formatMention`, `insertMention`), draft persistence (`parseStoredChips`, `reconcileStoredChips`), recent files (12, in the webview's local storage under `iris.recentAttachments`; the menu shows 5), and reading a sent message (`parseSentMessage`).
- `attachmentsIpc.ts` wraps the commands and the system file dialog. It is the second file allowed to load the Tauri dialog plugin, for `open` only.
- **Chips belong to a session, not to the view.** Staging and uploads finish later, possibly after the user moved on, so every change goes through `onAttachmentsPatch(sessionKey, patch)`; upload progress is routed by chip id to the session the upload started in.
- **Menu entries are left out, not disabled, when the host cannot serve them.** The two project entries need `projectFiles`; with no project folder on the session they are shown disabled with the reason. Capabilities are asked again each time the menu opens, so installing the plugin on a host shows up without a restart.
- **Paste:** `Ctrl+V` with files or a picture is cancelled in the webview and read again in Rust, which gets real paths. Text longer than `LONG_PASTE_CHARS` (3000) becomes a text attachment (refused above 8 MB); shorter text is pasted as usual.
- **Drop:** the app shell finds the chat by its `data-folder-drop="chat"` mark and hands over the dropped paths (`droppedFiles`). A dropped folder becomes a path chip on a local host and is refused (with the reason) on a remote one.
- **From the rail:** the Files tab can attach entries through `railAttachments`; a request made before this chat was on screen is not replayed into it.
- **Mentions:** the `@` list appears only when the host serves project files, the session has a folder and the slash palette is closed. The search waits 120 ms after typing and lists up to 30 entries. Esc closes it for that `@` only.
- **When an upload starts:** an effect starts the upload of every `ready` chip that `needsUpload` once the host's capabilities are known, so a file attached before they loaded or restored with a draft is uploaded too; a file the host can never receive (`uploadBlockReason`) is marked failed with the reason.
- **Model and pictures:** while pictures are attached, the host is asked once per model whether it accepts them (`GET /api/iris/models/vision`). `false` shows a note above the chips; Hermes then describes the pictures to the model in text. `null` shows nothing.
- **One reading of a message for live and stored turns:** the live turn's user block is built from the text `send_turn` returns with `parseSentMessage`, the same function `buildHistoryTurns` uses. `sentMatchKey` ignores what the gateway appends to the stored text (picture lines, `--- Context Warnings ---` and `--- Attached Context ---`). Text that only resembles the format is left alone.
- **After sending:** pictures in a user bubble are thumbnails (from the send, or `getSentImageThumbnails` once per path for stored messages) that open a larger preview (`getSentImagePreview`); files are pills that preview text content when Iris has it; a picture Iris has no copy of is a named pill.
- **Persistence:** chips are saved with the draft of a pending session. At launch `attachments_lookup` says which staged files still exist; chips without one are dropped.

## Reply Markdown

Only assistant replies are Markdown. A user bubble is plain text (`white-space: pre-wrap`).

- **Parser (`markdown.ts`):** one `marked` instance with GFM and `breaks: true`, so a single line break in a reply is a line break on screen.
- **Code blocks:** highlighted with `highlight.js` core and a fixed set of languages (bash/sh/shell, css, diff, go, javascript/js, json, markdown/md, powershell/ps1/pwsh, python/py, rust/rs, sql, typescript/ts, html/xml/svelte, yaml/yml). Any other language is escaped as plain text. Each block has a header with the language name and a **Copy** button carrying the raw code in `data-copy-code`.
- **Tables** are wrapped in `.iris-table-wrap` and keep their column alignment.
- **Links** open in a new window (`target="_blank" rel="noopener noreferrer"`). A link or an inline code span that names a file the Artifacts tab can show (`artifactLinkTarget`, `artifactPathFromCode`) becomes a button with `data-artifact-path` instead; inline code inside a link stays plain code, because a button inside a link is invalid HTML.
- **Images:** a Markdown image whose target is a local or host path becomes an inline media slot (next section). Any other image is an `<img loading="lazy">` with `data-media-preview-url`; a click opens the preview dialog unless the image sits inside a link, which then wins.
- **Sanitising:** the HTML is passed through DOMPurify with `audio` and `video` added, the data attributes above allowed, and URIs limited to `http`, `https`, `mailto`, `file` and base64 `data:image/png|jpeg|jpg|gif|webp`.
- **Cache:** results are kept in a 400-entry LRU keyed by source. `ReplyMarkdown` renders with `cache: false` while its turn is streaming, so the growing text does not fill the cache; the whole reply is re-rendered on each update. (`splitMarkdownBlocks` exists for block-wise rendering but nothing calls it.)
- **Clicks (`ReplyMarkdown.svelte`):** an artifact button opens the file in the Artifacts tab (`openInArtifacts`); a previewable image opens the preview dialog.

## Inline media in replies

Agents deliver files with Hermes `MEDIA:<path>` directives, with Markdown images that point at a path, or with structured image parts. Iris draws them inside the reply.

- **Parsing (`inlineMedia.ts`):** the `irisMedia` inline extension of the Markdown parser recognises `MEDIA:` followed by a Windows path, a POSIX absolute path, `~/…`, `file://…` or `http(s)://…`, optionally quoted or in backticks, modelled on Hermes's own `MEDIA_TAG_CLEANUP_RE`. A path may contain spaces up to a known deliverable extension and never runs into another `MEDIA:`; a bare path ends at whitespace, punctuation, CJK punctuation or the next directive. `classifyMediaExtension` gives the kind: image (png, jpg, jpeg, gif, webp, bmp, avif, ico, svg), audio (mp3, wav, ogg, oga, opus, m4a, aac, flac), video (mp4, m4v, mov, webm, mkv, ogv), else file.
- **HTTP(S) targets** are drawn directly: an image (clickable for preview), `<audio controls>` or `<video controls>`, or a link for other files.
- **Path targets** become a placeholder slot (`.iris-media-slot` with the encoded path and kind). `ReplyMarkdown` hydrates each slot through `resolve_inline_media`: lazily, when the slot comes within 400 px of the view (`IntersectionObserver`). While a reply is still streaming, a slot with nothing after it is not fetched yet, because its file name may still be arriving.
- **Cache (`InlineMediaCache`):** 120 entries, 48 MB of data URLs and 4 loads at a time, with in-flight deduplication. Only successful results are cached, so an offline gateway or a file still being written recovers on the next render. An image that fails to decode is evicted and replaced by a pill.
- **Local host (`inline_media.rs`, a gateway on a loopback address):** the path is expanded (`~`, `file://`), canonicalised, and refused when any component is `.ssh`, `.aws`, `.gnupg`, `.kube` or `.docker` or the file is `.env` / `.env.*`. The file is opened once and read up to 25 MB (`MAX_MEDIA_BYTES`). Images for inline display are reduced to 1280 px on the longest side, or re-encoded (JPEG quality 86) above 600 KB; the preview dialog asks again in `full` mode for the original bytes. Files that are not image, audio or video return metadata only.
- **Remote host:** the plugin's `GET /api/iris/media?path=` streams the bytes of an allow-listed media type (absolute paths only, the same denied folders and `.env` files, 415 for other types, 413 over 25 MB). `meta=1` returns `{ kind, name, size, mime }` for any regular file without reading it. Rust trusts the plugin's `Content-Type` over the extension. Without the plugin, or when the file is gone, the slot shows an unavailable pill with the reason, never a broken image.
- **File pills:** a file the Artifacts tab can show opens there, on any host. Another file opens in its own application only when it is on this computer and its extension is on the safe document list (`pdf`, `txt`, `md`, `csv`, `tsv`, `json`, `yaml`, `yml`, `xml`, `doc`, `docx`, `xls`, `xlsx`, `ppt`, `pptx`, `rtf`, `epub`, `log`; `open_local_media`). Executables, scripts, shortcuts and HTML are never launched. Anything else is a plain chip with its name and size.
- **Structured image parts** of a stored reply (`extractMessageParts`) are drawn under the text as clickable images.

## Run stream and reducer

**Transport of frames.** `subscribe_run_events(agentId, runId, lastEventId)` starts one Rust task per `agentId:runId` (a new subscription aborts the previous one). The task reads `GET /v1/runs/{id}/events` with `Accept: text/event-stream` and, when given, `Last-Event-ID`. `SseParser` handles LF and CRLF framing, multi-line `data:` fields and `:` keepalive comments. Every frame is emitted as `iris://run-event` with `{ agentId, runId, kind: "frame", frame }`; when the stream ends the task emits `kind: "closed"`, or `kind: "error"` with the message. `App.svelte` listens once (`listenRunEvents`) and routes each payload by `runIdToSessionKey`.

**The reducer (`applyRunStreamPayload` in `runs.ts`)** is pure and applies one payload to an `ActiveRunState`:

- Frames with a sequence number (`seq` in the JSON, else a numeric frame id) at or below `lastSeq` are dropped, so a replay after a `Last-Event-ID` reconnect is never applied twice. Any accepted frame resets `reconnectAttempts`.
- Every event also advances generation timing (`turnTiming.ts`, see [Session metrics](#session-metrics)).

| Event | Effect |
|---|---|
| `run.queued`, `run.started` | status `queued`, `running` |
| `message.delta`, `assistant.delta` | appends to `content` and to the last text part of the timeline (`parts`) |
| `message.interim`, `assistant.commentary` | a note part, unless `already_streamed` |
| `reasoning.delta` | continues the reasoning part with a streamed piece (session connection) |
| `reasoning.available` | appends to the reasoning part |
| `tool.started` | a running tool call with the gateway's short `preview` (capped at `LIVE_DETAIL_LIMIT`, 4,000 characters) |
| `tool.completed`, `tool.failed` | matches the call by `tool_call_id`, else the newest running call of that tool; state, duration (the gateway's, or the local time between the two events when it reports 0 or none) and result preview. A completion without a start becomes its own item |
| `subagent.start`, `subagent.complete` | a `subagent` tool item with the goal, summary and duration |
| `approval.request` | status `waiting_for_approval`, `pendingApproval` parsed (`request_id` or `prompt_id`, `execution_generation`, tool, command, description, reason, choices; default choices `once`, `session`, `deny`) |
| `approval.responded`, `run.steered` | status `running`; the approval is cleared |
| `clarify.request` | `pendingQuestion` parsed (`request_id`, `execution_generation`, question, choices, `multi_select`, `timeout_s`); the status stays `running`. An event without an id or a question is ignored |
| `clarify.settled` | clears the question with that `request_id` |
| `run.completed` | final `output` reconciled into the timeline (`reconcileFinalOutput`), `usage`, `runtime` (the model and provider that answered and the ones requested), `pending_steer` |
| `run.cancelled` | status `cancelled`, `pending_steer` |
| `run.failed`, `run.interrupted` | status and error (`error`, else `turn_exit_reason`, else "Run interrupted by gateway restart." / "Run failed.") |
| payload `kind: "error"` | sets `error` while the run is not finished (the status line then reads **Reconnecting**) |

Every terminal event, and a polled terminal status, clears an open question.

**After each event (`handleRunStreamEvent`):** a newly waiting approval or question raises a desktop notification (see [Approvals](#approvals)); a new tool call of the session in view that works in a known sandbox opens that sandbox in the right rail once per run; a finished tool refreshes the session's metrics (at most every 5 seconds) and, like any new step, the session's summary in the list; the first output token triggers a fallback-model check (the model guide covers the notices); a run that just finished is finalised; a `closed` or `error` payload on an unfinished run starts [run recovery](#run-recovery).

**Finalising (`finalizeCompletedRun`):** records the run's `usage` and measured token rate for the session, refreshes metrics, re-checks the model notice, increments the session's `historyVersion` (so the transcript reloads) and refreshes the session summary without changing the name on screen. The live overlay of a completed run is removed only once the reloaded history has arrived (`handleHistoryLoaded`), so the turn never disappears in between. A cancelled, failed or interrupted run, or a completed one with an undelivered steer, stays as an overlay with a **Dismiss** button ("Clear this notice; the turn stays in the transcript").

## Transcript model

**Rule: only a user message and a written reply get a bubble.** Tool calls, tool results, reasoning and status updates are items of an activity stream: small gray lines with no background, border or pill. Do not put a box inside the transcript for them, and do not render an assistant bubble that has no text.

`transcript.ts` is plain TypeScript with no Svelte or DOM dependency. Two builders produce the same structure:

- `buildHistoryTurns(messages)` groups the latest page (normally 200 messages). [Native reads](../src-tauri/src/native_gateway.rs) request `order=latest` and can use `session.transcript` over the socket. The transcript and [title generator](../src/lib/sessionTitles.ts) prefer `display_content` to model-facing wrappers; the transcript retains images from the original content. A turn starts at a user message and runs to the next one.
- `buildLiveTurn(run)` builds the turn of an `ActiveRunState` from its timeline (`run.parts`). `buildPendingTurn` draws a message that has not been accepted yet.

A `Turn` is a list of blocks in the order things happened: `user` (a bubble; `steer: true` for a mid-turn steer), `reply` (a bubble, never empty) and `activity` (the stream). Text, tools, text is three blocks. `mergeTurns` appends the live turn to the stored ones.

| Source | Becomes |
|---|---|
| Assistant row with `tool_calls` and no text | tool items only; no bubble |
| Assistant `tool_calls` entry plus the `tool` row with the same `tool_call_id` | **one** tool item (arguments, result, state, duration) |
| `tool` row whose call is outside the loaded window | one tool item without arguments |
| `reasoning` / `reasoning_content` | a reasoning item, before the text of the same row |
| `display_kind: hidden`, role `session_meta` or `system` | nothing |
| User row with `display_kind: steer` | a `user` block inside the running turn (a delivery envelope is removed by `unwrapSteer`) |
| User row with `display_kind` `model_switch`, `async_delegation_complete`, `process_complete`, `internal_notification` | a status item (a gateway notice, not something the user typed) |
| Assistant row with `display_kind: failed_turn` | turn outcome `failed`, the text as an error status item |
| Hidden row with `finish_reason: interrupted` | turn outcome `stopped` |

- **Tool state in stored turns:** a stored result has no error flag, so `isToolResultError` judges the top-level shape of a JSON result (non-zero `exit_code`, `success: false` with a message, or a non-empty `error`), never words in the text. A call with no result is `unknown`, not `running`.
- **Live order:** the gateway reports `reasoning.available` once a model response is complete, after that response's text. `buildLiveTurn` moves reasoning that directly follows text in front of it, which is the stored order.
- **Timing:** every timeline part is stamped with `at` (and `endAt` for text) and the run with `endedAt`. A block's duration runs from the previous boundary of the turn (the user message, or the end of the previous text) to the end of the block; stored turns use message timestamps for the same boundaries. Stopped and failed blocks state the time since the start of the turn. Live and reloaded figures can differ by about a second.
- **Summary line:** `activitySummary(block)` gives `Worked for 2m 13s · 5 tool calls`, `Stopped after …`, `Failed after …` or `Thought for …` (reasoning only), with `· N failed` when tool calls failed.
- **Folding:** `isActivityOpen(block, mode, userChoice)` is the single rule. The user's choice for that block always wins; otherwise a running block is open unless the mode is `hidden`, and a finished block is open only in `expanded`. Every block of a running turn is `running`, so nothing folds before the turn ends. `foldedVisibleItems` keeps failed tools and error status items on screen while folded. Modes are **Compact** (default), **Expanded** and **Hidden** (`ACTIVITY_DETAIL_OPTIONS`, set in Appearance).
- **Needs the user:** a pending approval is `Turn.needsInput`, never an activity item, so no mode or fold can hide it.
- **Reply labels:** the first reply of a turn carries the agent's name, and a stored reply whose row has a positive `token_count` shows `N tok` beside it. A stored row whose role is not user, assistant or tool is labelled with its role.

**The live turn is not shown twice.** The gateway stores a run's user message when the run starts and each step as it completes, so reloading history during a run returns part of the turn the live view already shows. `findLiveTurnInHistory` identifies the stored copy: only the last stored turn can be it, its user text must equal what was sent (`sentMatchKey` of `run.sentText`), and its message id must be higher than the highest stored id known when the message was sent (`sendAnchor`, kept per run id). When no id is known, the stored message must not be older than the run's start by more than ten minutes. `mergeTurns` leaves the copy out. When a completed run is replaced by its stored turn, `carryFoldChoices` moves the user's fold choices from `run:<runId>/a0` ids to `m<messageId>/a0` ids.

**Loading and reloading.** Opening a session or changing its `historyVersion` calls `getSessionMessages(agentId, sessionId, 200)`. The effect depends only on agent id, session id and version, not on the summary object, which is replaced on every stream event. Effect cleanup discards late results. A same-session reload keeps the transcript mounted, including on failure, so a reader who scrolled up stays in place; switching sessions clears the old history first. Opening a session scrolls to its end; reloading keeps the position. `reloadTranscript` in `App.svelte` (the open saved session's **Reload transcript** action and the inline **Retry** after "Failed to load messages: …") rechecks that the session is still in view, rejects pending sessions and overlapping manual requests, and increments only that key's version. `refreshAll` (host and list refresh) also bumps the version of the session in view when the gateway reports a newer update or more messages and no run of it is live.

**Scrolling.** The transcript follows its end while pinned (`isNearScrollEnd`); scrolling up unpins it and shows **↓ Jump to latest**. A send or a session opening pins it again.

**Announcements.** The transcript has one `role="status"` live region that announces `describeTurnAnnouncement`: working, waiting for approval, or finished with the summary. Lines and timers are not announced.

## Forking at a saved message

Stock `POST /api/sessions/{id}/fork` receives `{}` and requests the full transcript. The sidebar, `/fork` and the automatic fork on a read-only send retain that contract. Never send a cutoff to this endpoint.

For message forks, Rust opts into `X-Iris-Fork-Revision: 1` on the existing latest-page request. The optional [bridge](../plugins/iris-gateway-bridge/README.md#message-forks) returns an opaque revision in the same header. Rust exposes it as `forkRevision` and keeps the bearer in the backend. A redirected or multi-session transcript cannot establish a single physical prefix. A missing revision, missing or unsafe id, active turn or failed reload also blocks the action with an explanation.

`buildHistoryTurns` carries the saved row id and owning session on each user or assistant bubble. A multipart row has one boundary. Live blocks, tool lines and notices have none. `MessageTime` places a 14px icon in a 28px button beside the bubble, reserving 36px plus the scaled label width. With no time it reserves just 36px. The focused date hint opens towards available space inside the scroll area.

Both desktop and web dispatch `fork_through_message`. The HTTP API path uses the authenticated profile route. A retry of the same cut after an error reuses the request id. On that path Rust checks the echoed cutoff, revision, parent and writable child before inheriting the source folder fallback and model choice, reasoning effort included. The native handler instead uses `session.mutate` with `branch`, `through_message_id` and the request ID, then copies the model choice. Check that the loaded page supplies the required `forkRevision` before testing the native command; the existence of the RPC alone does not make the action available. The app keeps the source and its draft, and selects the child only if the source is still selected. The handler never enters the send path. Coverage includes the mounted chat and app, the Rust scripted gateway and the bridge’s SQLite fixtures.

## Message times and bubbles

**Rule: a bubble shows the time of its own message, or nothing.** A time is never taken from the session or a neighbouring message.

- `UserBlock.atMs` and `ReplyBlock.atMs` come from the builders. Stored: the row's `timestamp` (epoch seconds on the host's clock; an assistant row is written when that model response completes). Live: the user bubble uses the send time (`run.timing.sentAt`, else `run.startedAt`), a steer its part's `at`, a reply the start of its text while it is the newest part and its last text time afterwards. Missing, zero, negative or unparseable values are `null` (`validTimeMs`) and render nothing.
- `formatMessageTime(atMs, nowMs)` compares calendar days in the local time zone: the time today; the locale's word for yesterday (`Intl.RelativeTimeFormat`, `numeric: 'auto'`) and the time; a short weekday for two to six days back; otherwise short month, day and time, with the year when it differs. Everything is `Intl.DateTimeFormat` with no locale argument, so wording, date order and hour cycle follow the webview's locale; an operating-system clock format changed away from the locale's default is not visible to it. `formatFullMessageTime` (full date, long time with zone) is the tooltip.
- One timer for the whole chat (`watchDayChange`): a `setTimeout` for the next local midnight plus a `visibilitychange` check, running only while timestamps are shown. Do not give `MessageTime` its own timer or a "minutes ago" label.
- `MessageTime.svelte` renders `<time datetime title aria-label data-full tabindex="0">`, absolutely positioned beside the bubble on the side facing the middle and vertically centred, so it takes no space in the flow. `.iris-bubble-timed` caps the bubble's width so the time lane (`MESSAGE_TIME_LANE_REM`, 4.5rem at text size 1) always fits. `user-select: none` keeps times out of copied text.
- **Bubbles (`chatBubbles.ts`):** your messages are anchored to the right edge of the chat column and the agent's to the left; each may grow to `BUBBLE_MAX_SHARE` (0.82) of the column, so long messages overlap across the middle. In a column of 24rem or less both use the full width. `assistantBubbleWidth` makes every reply of a running turn wide (one width from first token to last), and a finished reply wide when it holds fenced code, a table, an image, matching raw HTML, a `MEDIA:` directive or attached images; otherwise it shrinks to fit. Text in a bubble is always left-aligned. The chat-width and bubble arithmetic is covered in the chat layout section of the technical guide.

## Activity stream

`ActivityStream.svelte` renders one activity block; `ActivityLine.svelte` one line (state glyph, tool name, one-line summary, duration; a click shows arguments and result in a plain `<pre>`, formatted only while open by `formatToolArgs` and `formatToolResult`); `LiveStatusLine.svelte` the status line of a running turn, which holds the transcript's only timer (one `setInterval` per running turn). A running turn whose last block is not activity gets a status line of its own (`tailBlock`).

**The status line (`describeLiveStatus`)** reads **Waiting for your approval** with the command, tool or description; **Reconnecting** with the error while the stream is down; **Queued**; or **Working** with the running tool and its preview, "thinking", "writing the reply" or "waiting for the model". Before acceptance it reads **Sending**. Clicking it shows or hides the lines.

**Rule: every open list of lines is the same capped window, whatever the state of the turn.** One element (`.iris-activity-window`, `data-activity-window`) and one cap; do not add a second list variant for finished turns or a detail mode.

- **Cap:** `ACTIVITY_WINDOW_ROWS` (10). The component passes it as `--iris-activity-rows` and `app.css` sets `max-height: calc(rows * (1.55em + 2px))`; one row is one line (`.iris-activity-line` has the same `min-height`), and because the unit is `em` the cap follows the chat text size.
- **Below the cap** the window is a plain group: no `tabindex`, mask, scrollbar, reserved space or wheel listener.
- **Past the cap** (`scrollEdges`): `data-scrollable="true"`, `tabindex="0"` (arrow keys and PageUp/PageDown scroll it), `role="group"` labelled `Agent activity, N lines`. The slim scrollbar is transparent until hover or focus and sits in the chat gutter, so lines keep their width.
- **Fades:** `data-fade-top` and `data-fade-bottom` set one `mask-image` gradient, each only while lines are hidden on that side.
- **Following (`nextFollowing`):** a running window is put at its end after every new line and height change (a `ResizeObserver` covers expanded details, text size and width). A scroll event follows within `ACTIVITY_FOLLOW_GAP_PX` (12 px) of the end and stops only when the position moved up; growth underneath never counts as scrolling away. Opening a line's details also stops following. A finished window is never moved and starts at its first line.
- **Wheel (`handleWindowWheel`):** a gesture that starts inside the window stays attached to it; once the window reaches its end the remaining events of that gesture (within `WHEEL_GESTURE_MS`, 450 ms) scroll the `[data-transcript-scroll]` element by hand. The listener is non-passive, attached only while the window scrolls, and ignores Ctrl/Cmd+wheel (text size).
- **Failed lines out of view (`hiddenLines`):** counted per side and shown as a small button at that edge outside the mask (`data-activity-jump`): **↑ N error(s) above**, **↓ N error(s) below**. A click centres and focuses the nearest one.
- **Details:** inside the window a `<pre>` has no height limit and no scroll of its own. Only details of failed lines under a folded summary keep their own `max-height` and scroll.
- **Text size:** the window carries `data-zoom-scroll` (`follow` or `keep`) and its lines `data-zoom-anchors`, so a text size change keeps the reading position.
- **Layout stability:** when a block folds without a click (the turn ended) above the visible part, `ActivityStream` corrects the transcript's `scrollTop` by the change in height. The window is `position: relative`, so visually hidden labels inside it scroll with it.
- **Limits:** a running stream keeps the newest `ACTIVITY_LIVE_RENDER_LIMIT` (150) lines in the DOM and a finished one the first 150; **Show N earlier lines** / **Show N more lines** adds up to `ACTIVITY_RENDER_STEP` (300). Expanded details are cut at `ACTIVITY_DETAIL_LIMIT` (20,000 characters) with a note. While a tool runs only the gateway's short `preview` is known, so a line's summary can read differently live and after a reload (`summarizeToolArgs`). Motion (fade-in, spinner) is off under `prefers-reduced-motion`.

## Sub-agents

Over a native session connection (`HostTransportMode::Native`), Iris tracks delegated sub-agents per `(agentId, sessionId)` keyed by `subagentId` (`src/lib/subagents.ts`):

- **Live stream:** `src-tauri/src/session_link.rs` emits all six Hermes `subagent.*` events (`spawn_requested`, `start`, `tool`, `thinking`, `progress`, `complete`) on `iris://subagent-event` before gating on an active `admission_id` (so post-turn background workers with `execution={}` are never dropped).
- **Native RPCs and cold reopen:** `list_session_subagents` (merging live `subagent.list` with historical `plugin.iris-gateway-bridge.subagents_list` lineage rows), `get_subagent_tail`, `get_subagent_transcript` (`session.transcript` with `subagent_id`), `steer_subagent`, and `stop_subagent` are wired in `native_gateway.rs`, `lib.rs`, `web_server.rs`, and `src/lib/ipc.ts`, degrading to `supported: false` on Legacy HTTP API hosts.
- **UI surfaces:** `SubagentActivityGroup.svelte` renders the workers anchored to a turn as [pills](#sub-agent-pills) in `ChatWorkspace.svelte`; `AgentWorkingPane.svelte` floats the [agent pane](#agent-pane) with every worker of the chat over the chat stage; `AgentsTab.svelte` renders the lazy right-rail `Agents` tab (worker drill-down with Activity/Transcript/Live log and Steer/Stop, and with no worker inspected the roster as `SubagentRow` rows with Refresh and Compare); `SubagentCompareModal.svelte` renders a 2-up Final answer / Full transcript comparison modal.
- **Model mentions in sent messages:** the text of a user bubble in `ChatWorkspace.svelte` is rendered from `splitModelMentions(text)` (`src/lib/modelMentions.ts`), a pure function that returns text and mention segments whose `text`, joined, is always the input. A token is a mention only when it starts the text or follows white space or an opening bracket, its identifier is well formed (`[A-Za-z0-9._:@+-]` parts separated by single `/`), and `describeModel` knows the model's lab; trailing sentence punctuation stays text. Named `model_map` routes, unknown models and malformed tokens therefore stay plain text. Each mention is drawn by `ModelMentionPill.svelte`: an inline pill (radius 999px) carrying `modelTintStyle(modelTint(target))`, a `ModelLogo` with `ring={false}` and no `working` state (no halo, no motion), and the name from `describeModel`. Copying is kept exact by construction, not by a clipboard handler: the typed token is the pill's only text node (drawn at zero size), and the readable name is generated content (`::after` from `data-name`), which no selection includes. The pill is `display: inline` on purpose: a flex or inline-block box makes the webview put line breaks around the token when a selection is copied. The each-block in the bubble is written on one line because the bubble keeps white space (`white-space: pre-wrap`). Replies are not affected. Tests: `modelMentions.test.ts` and `components/sentModelMentions.svelte.test.ts`; the first message of the [Activity](../dev-checks/activity-stream.html) page shows the pills.
- **Per-worker `@model` routing:** `plugins/iris-gateway-bridge/delegation_models.py` registers the `iris_models` `DelegationProvider` exposing deterministic `target_model` and `reasoning_effort` parameters on `delegate_task`, strictly validated against configured and authenticated providers (failing closed with `DelegationRouteError`). Native `get_delegation_routing` (`GET /api/delegation/routing`) and `set_delegation_backend` (`PUT /api/delegation/backend`) power the Settings → Agents selector and the composer `@` mention palette (`src/lib/modelMentions.ts`, `src/lib/delegationIpc.ts`).

### Sub-agent pills

`SubagentActivityGroup.svelte` draws the workers `anchorSubagentBatchesToTurns` placed on a turn as one wrapping row of pills (`border-radius: 999px`), with no container and no toggle. A pill is a button in its model's [tint](models.md#model-tints-and-the-borderless-logo) (`modelTintStyle` on the pill, translucent, so the chat shows through) holding a 19px `ModelLogo`, the model's readable name (`describeModel`; **Sub-agent** in the accent tint when the worker reported no model), and then:

| Worker | Pill (`data-subagent-state`) |
| --- | --- |
| `running` | `working`: the logo's halo orbits; `· ` and the activity line, cut at 175px; live elapsed time |
| `queued` | `queued`: no orbit; **Waiting to start…**; live elapsed time |
| `completed` | `returned`: green dot; final duration |
| `failed`, or an approval-blocked summary | `failed`: red dot; **Failed** or **Needs approval**; duration |
| `interrupted` | `stopped`: amber dot; **Stopped**; duration |

The task and the full status line are the pill's tooltip. **Compare** follows the pills when there are two or more workers, and the read-only note follows the row when the roster is `supported: false` (a host on the legacy HTTP API). Hover lift and transitions are off under `prefers-reduced-motion`. The pill's own colours are theme tokens (`--subagent-pill-*` in `dusk.css`).

- **Inspected worker ([`subagentInspection.svelte.ts`](../src/lib/subagentInspection.svelte.ts)):** one piece of module state, the id of the worker being inspected in the chat on screen, or null. `subagentInspection.inspectedId` is reactive; `toggle(id)` is what a click does (select, swap to another, or clear when it is already the one) and returns the id now inspected; `select(id | null)` and `clear()` set it directly; `bindSession(key)` names the chat (`subagentSessionKey`) and drops the id when the chat changes. Any surface may read and write it: the pills mark the inspected worker with a ring (`iris-subagent-pill-inspected`, `aria-pressed`), the agent pane's rows mark it the same way and toggle it with the same call, and `App.svelte` passes it to the Agents tab as `selectedSubagentId` and writes the tab's own selection back through `onSelectSubagent`. Nothing is persisted.
- **Showing the inspected worker:** after a click the pill row or the agent pane calls `onInspect(id | null)`. `App.svelte` (`showInspectedSubagent`) opens the rail on **Agents** for an id and remembers where the rail was; on null it puts the rail back, unless the rail was used directly in between. Closing the rail or leaving the Agents tab clears the inspection (`setRightRailOpen`), so a pill never keeps a ring with no view behind it.
- **Text shown for a worker (`cleanSubagentText` in [`subagentView.ts`](../src/lib/subagentView.ts)):** a goal, thought or summary is prompt and model output, so it is reduced to one line of plain text before display. Markdown markers written with asterisks, backticks, tildes, headings, quotes, bullets and links are removed and their words kept; a leading worker label (`Subagent:`, `Delegated task:`) and capitalised section labels (`CONTEXT:`) are dropped; a `TASK:`, `GOAL:`, `OBJECTIVE:`, `ASSIGNMENT:`, `REQUEST:` or `ASK:` section is preferred to what precedes it; a placeholder that is only labels and a counter (`Subagent: CONTEXT: #88`) cleans to nothing. Underscores are left alone because they are part of names far more often than emphasis. `subagentTitle(worker)` is the cleaned goal with **Sub-agent task** as the fallback; `formatSubagentActivityLine` cleans thoughts and summaries and only puts a tool's argument preview on one line. The pills, the agent pane and the Agents tab use both.
- **Elapsed timers ([`secondTick.svelte.ts`](../src/lib/secondTick.svelte.ts)):** `holdSecondTick()` keeps one shared one-second interval alive and returns its release; `secondTick.now` is the reactive time. A pill row holds it from an effect only while one of its workers is active, and the agent pane only while it shows a running worker's row (not while tucked or collapsed), so every surface on screen shares one interval and an idle chat runs none.
- **Check without a gateway:** the [sub-agent pills page](../dev-checks/subagent-pills.html) under `pnpm run dev` draws invented workers in every state and tint, as pills and in the agent pane over them.

### Agent pane

[`AgentWorkingPane.svelte`](../src/lib/components/AgentWorkingPane.svelte) is the floating pane that lists every sub-agent of the chat on screen. `ChatWorkspace.svelte` mounts it in the chat stage (`data-chat-stage`: a positioned box around the transcript, below the chat header and above the composer), once per chat (`{#key viewKey}`), so its tucked and collapsed states belong to that chat and are never saved. It is not part of the right rail and does not change with the rail's tabs.

- **Surface:** the component renders its own layer (`data-agent-pane-layer`: `position: absolute; inset: 0`, clipped, `pointer-events: none`) and, at its top right, the pane (`data-agent-pane`): the edge tick and the island. Both are `.iris-float`, so they are the same translucent glass as every other floating surface and follow the transparency setting and the system's reduced-transparency and contrast preferences; the island's radius is 24px. With no workers (`roster` null or empty) the component renders nothing at all, not even the layer.
- **Sliding out and tucking:** `tucked` is component state. A pane mounted on a chat with a `queued` or `running` worker is out; one whose workers have all finished starts tucked. Whenever the chat goes from no active worker to one, the pane untucks; a worker joining work already under way does not, so a pane the user tucked stays tucked until the next batch. Tucked, the pane is translated right until only the 26px tick is inside the stage (`iris-agent-pane-tucked`, `data-tucked`), the island is `inert`, and the tick shows a pulsing dot (`data-agent-pane-pulse`) while any worker is active. A pane that has just been rendered slides in from past the edge (`@starting-style`). Motion is CSS transitions on `transform` and `right` only, and off under `prefers-reduced-motion`.
- **Tick:** a button (`data-agent-pane-tick`) with `aria-expanded`, `aria-controls` naming the island, and `aria-label` **Agent pane:** followed by the count line.
- **Header:** up to three 16px `ModelLogo`s (two and `+N` past three workers), orbiting while their worker is `running`; the count line (`summarizeAgentPane` in `subagentView.ts`: one group reads `2 agents working` or `1 agent returned`, several read `1 working · 1 returned`, with `failed` and `stopped` named apart; queued counts as working); **Compare** (`data-agent-pane-compare`) with two or more workers when the host passes `onCompare`; and the chevron (`data-agent-pane-collapse`, `aria-expanded`) that collapses the list. The chevron's hit area is the whole header, so its tooltip also carries the count line; Compare sits above it.
- **Rows ([`SubagentRow.svelte`](../src/lib/components/SubagentRow.svelte)):** one button per worker with a 19px `ModelLogo` (orbiting while `running`), the model's name (`subagentModelName`), the elapsed time, and one line from `formatSubagentRowLine`: the cleaned activity line while the worker is active, then `Returned · 3 steps` (the status label and `toolCount`), or **Needs approval**. The cleaned task is the tooltip and part of the `aria-label`. The row carries `data-subagent-state` (`subagentDisplayState`, the same states as a pill) and, when inspected, `aria-pressed` and a wash and ring in the model's tint. The row holds no state and no timer; the Agents tab uses the same component for its roster.
- **Inspection:** a row click is `onInspect(subagentInspection.toggle(id))`, the same as a pill. When `subagentInspection.inspectedId` changes to a worker from anywhere else, the pane untucks and expands its list.
- **Layout hooks for the host:** `shift` (pixels) is written to `--agent-pane-shift` on the layer and moves the layer's right edge that far in from the stage's, with the same transition, for a host that docks something of that width there. The pane, its tucked position, its clipping and its maximum width are all relative to the layer, so nothing of it is drawn over the reserved room. `autoTuck` says the stage is too narrow for the pane to stay out: while it is set the pane tucks itself and starting work does not slide it out, the tick and an inspection still do, and when it is unset a pane tucked this way comes back. `ChatWorkspace.svelte` passes neither today.

## Approvals

On native hosts, live turns use `approval.respond`. For gateway-wide discovery, [`list_pending_approvals_hybrid`](../src-tauri/src/native_gateway.rs) tries the bridge RPC per profile and, if the method is absent, queries `approval.pending` for live sessions. That narrower fallback need not cover scheduled or messaging work. The `/v1/runs` and `/api/iris` paths here and below are specific to HTTP API mode; see [native turn controls](transport.md#session-connection-gateways-on-this-computer) for steering and stopping.

**Approvals of runs Iris follows.** `approval.request` puts the run in `waiting_for_approval`; `ApprovalCard.svelte` is docked above the composer inside the chat column (`role="region"`, label "Approval required") with the tool, the reason, the description, the command with a **Copy** button, and one button per choice the gateway offers, ordered **Deny**, **Always Allow**, **Allow Session**, **Approve Once** (primary). Unknown choices keep their raw name.

`handleApproveTurn`:

1. When the event lacked `request_id` or `execution_generation`, `GET /v1/runs/{id}` fills them from `execution_generation` and the `pending_controls` entry of kind `approval` (`prompt_id`).
2. `buildApprovalResponseBody` sends exactly `{ request_id, execution_generation, choice }` when both are known (gateways with a session authority reject missing or extra keys with `400 invalid_params`), else the legacy `{ choice, request_id? }`.
3. `POST /v1/runs/{id}/approval`. A refusal containing `approval_not_pending` or `approval_not_active` means the prompt was already answered elsewhere and is treated as settled (`isApprovalAlreadySettled`).
4. `clearAnsweredApproval` removes the card as soon as the gateway accepts, without waiting for `approval.responded` (which can arrive late or not at all). A different approval that arrived meanwhile is kept.

**Gateway-wide approvals.** A run started by another client (a task board, a scheduled job, another agent, a terminal session) can wait for approval in a session Iris is not streaming. With the bridge plugin, `GET /api/iris/approvals` lists every live pending approval of the profile from the gateway's session authority (`collect_pending_approvals`: the controls snapshot of each live session, with the run id from the API server's run table when known; choices default to `once`, `session`, `deny`). Rust asks every agent in parallel with a 4-second timeout; an agent that fails contributes none. The list is read in `refreshAll` only: at startup, on `Ctrl+R`, when a turn started elsewhere ends, after a configuration change and after the web event stream reconnects.

- `externalApprovalsBySession` keeps the first one per session and skips sessions whose own run already has a pending approval. The open session's card shows it like a run approval.
- Answering posts `POST /api/iris/approvals/respond` with `{ session_id, request_id, execution_generation, choice }` (45-second timeout). An approval without an integer `execution_generation` is refused in Iris ("Pending approval is missing execution_generation; refresh and try again."). The plugin attaches to the session as a short-lived actor with `session:read`, `session:approve` and `session:respond`, checks the prompt is still pending (`409 approval_not_pending` otherwise), responds and detaches. Without a session authority the list is empty and a response is `503 authority_unavailable`. On success the item is dropped and the transcript reloads.

**Attention.** `pendingApprovalsCount` counts runs Iris follows that wait plus sessions with a gateway-wide approval. When above zero the window title reads `(N Approval(s)) Iris` and the top bar shows a pulsing **N Approval(s) Pending** pill; it and `Ctrl+Shift+A` call `jumpToNextApproval`, which selects a waiting run's session first, then a gateway-wide one. The chat header shows **Needs Approval**, the status line **Waiting for your approval**. `notifyApprovalNeeded` raises a system notification ("Approval needed · <agent>", the command or description as body, tag `iris-approval-<runId>`) when a run Iris follows starts waiting while its session is not selected or the window has no focus. Permission is requested the first time it is needed; a click focuses the window and selects the session. Gateway-wide approvals raise no notification.

**Questions from the agent.** Over the session connection an agent can ask the user something in the middle of a turn (the clarify tool). `QuestionCard.svelte` is docked where the approval card goes (an approval, when both wait, is shown first): the question, one button per offered answer (click to answer; with `multi_select` the buttons toggle and **Answer** sends the picked ones, one per line), a box for a typed answer (`Enter` sends), a line saying how long the agent waits, and **Skip**. `handleAnswerQuestion` calls `answer_run_question` (`clarify.respond`; an empty answer is the skip) and `clearAnsweredQuestion` removes the card once the gateway accepts; `clarify.settled` removes it when the question was answered elsewhere or timed out. While a question waits the status line reads **Waiting for your answer**, the sidebar row shows the waiting symbol with those words, the top bar pill reads **N Question(s) Waiting** (or **N Waiting for You** together with approvals), `Ctrl+Shift+A` jumps to it after approvals, and a background session raises a **Question · <agent>** notification. The HTTP API's run events carry no question, so the card appears only for turns over the session connection.

## Steering and stopping

- **Steer:** while a turn runs, Enter or **Steer** (`handleSubmit` → `handleSteerTurn`) posts `POST /v1/runs/{id}/steer` with `{ input }`. Steering carries text only; chips stay for the next message. On success the draft is cleared and `appendRunSteer` adds a steer part at the local time, drawn as a user bubble labelled **You · steer** at that point of the turn; on failure the text stays and the error shows. `run.steered` keeps the run `running`. Stored steers come back as user rows with `display_kind: steer`.
- **Undelivered steer:** a steer the gateway accepted but could not deliver before the run ended is reported as `pending_steer` on the terminal event or the polled status. The turn then shows **Undelivered steer: "…"** with **Restore to composer**, which puts the text back in the draft. A completed run with a pending steer stays on screen until **Dismiss**.
- **Stop:** **Stop** or `/stop` posts `POST /v1/runs/{id}/stop` with `{}`; the end arrives as `run.cancelled` on the stream (or through polling). The button reads **Stopping…** meanwhile. A stopped turn's summary reads **Stopped after …**.

## Run recovery

Switching sessions changes what is drawn, not which runs are followed. Native hosts recover the [shared session connection](transport.md#session-connection-gateways-on-this-computer) in Rust, with replay and receipt reconciliation. The five-attempt limit below belongs to the UI’s per-run recovery, not to that socket. The HTTP paths describe the older API; native `get_run` and subscriptions use the link instead.

- **A dropped stream** (`closed` or `error` before a terminal event) calls `recoverStreamDisconnect`: `GET /v1/runs/{id}` is applied with `applyPolledRunStatus` (status, output, usage, runtime, approval, error, `pending_steer`). A terminal status finalises the run; the last generating stretch is closed at the last event seen and the rate stays approximate. Otherwise the stream is reopened with `Last-Event-ID` set to `lastSeq`, after 0.5, 1, 2, 4 and 4 seconds for up to five attempts; frames already applied are dropped by sequence number.
- **When the status request itself fails** (the gateway is restarting), it is retried after 1, 2, 3, 4 and 5 seconds, five times. Any frame that arrives resets the count.
- **When the attempts run out** the run keeps its last state (the status line reads **Reconnecting** with the error when the stream ended in an error, otherwise its last **Working** text); nothing retries it again in the desktop app. **Dismiss** is offered only for finished runs, so the overlay stays until Iris restarts. A host refresh (`Ctrl+R`) reloads sessions but does not resume runs.
- **The web event stream** (the browser build) can drop as a whole. `onEventStreamReconnected` calls `handleEventStreamReconnected`, which resets the attempt count of every unfinished run, recovers each, and refreshes everything.
- **History is the backstop.** A finished run always ends in a transcript reload (`finalizeCompletedRun`), and the stored turn replaces the live one.
- **Interrupted runs** (`run.interrupted`, typically a gateway restart) show "Run interrupted by gateway restart." unless the gateway gives a reason.

## Turns started elsewhere

**On a gateway on this computer (session connection).** The gateway starts a turn by itself when a background sub-agent or process of a session finishes, and another client can send into the same session. For every session Iris is attached to (one it sent to, or one opened since the connection was made: the session in view is attached by `watch_session`), such a turn is announced with `iris://session-turn` and `handleSessionTurn` shows it as the session's live run (`origin`, `noticeKind`, `noticeText`, `joined` on `ActiveRunState`) and subscribes to it:

- **A turn the gateway started** opens with the same gray line the stored turn has and no user bubble (`buildLiveTurn`, `noticeItem`). The line is the gateway's own wording of the notice (`display_text` of the event, `display_metadata.display_text` of the stored row; for example **Subagent Task Completed: …**), with the text the model was given as the line's detail. A notice without such wording shows a label and the start of that text (**Delegated task finished: …**, **Background process finished: …**, or **Gateway notice: …** for any other turn the gateway starts for itself).
- **A turn another client's message started** streams without its message; the transcript is reloaded once so the message is there, and `mergeTurns` keeps the stored message in front of the live turn.
- **Joining a running turn:** Rust attempts to rebuild the turn from replay or an in-flight snapshot ([link tests](../src-tauri/src/session_link/tests.rs)). Check this separately from rendering: [`buildLiveTurn`](../src/lib/transcript.ts) has a `stateOnly` branch for joined turns from elsewhere, and `App.svelte` also refreshes the visible transcript as steps finish (at most every 3 s). Test both the status controls and the text shown before completion.
- **Telling the stored copy from the live turn.** Such a turn has no sent text to compare. Its stored copy is the last stored turn when that turn opens the same way (the same kind of notice, or a message) and was written after the run began: by message id when the transcript on screen was read before the run started (`anchorFor`), otherwise by time within 15 s (both clocks are this computer's).
- **A message sent from here that has not ended keeps the view.** An announcement for the same session is then ignored; the other turn is read from the stored transcript when this one ends.
- A turn in a session the user is not looking at is followed the same way: the sidebar shows it working, and it turns unread when it ends.

**Everywhere else.** The gateway's session list has no "running" flag, so a turn started by another client or another agent's message would be invisible in the sidebar.

- **Plugin (`running_sessions.py`):** wraps the API server adapter's `_run_agent` to count turns per session id in a thread-safe registry and serves `GET /api/iris/sessions/running` → `{ bridge: { version: 1 }, session_ids }`, oldest turn first, at most 500 ids. A turn that never reports its end stops counting after six hours. Only ids are served, and the route fails closed (503) without the gateway's bearer check. Only turns the API server adapter runs are counted.
- **Rust (`running_sessions.rs`):** asks every agent in parallel, rebuilds the answer from an allow-list (plain strings up to 128 characters, no control characters, deduplicated, 500 per agent) and returns session keys. An agent that is offline, lacks the plugin or errors contributes none.
- **Frontend (`pollRemoteRunning`, `remoteRunning.ts`):** polls every 4 seconds while something runs elsewhere and every 12 seconds otherwise, and skips the request while the window is hidden. `overlayRemoteRunning` shows an idle or archived session as running unless Iris streams it itself. `applyRemoteRunning` asks for a list refresh when a turn elsewhere ended (new messages to count) or one runs in a session the list does not hold yet (once per such session).

## Session metrics

[Native metrics](../src-tauri/src/native_gateway.rs) combine `session.stats` and `session.context_breakdown`. Context use falls back to `context_tokens` then `last_prompt_tokens` when the breakdown lacks `context_used`; the cache figure depends on `prompt_cache`. The plugin routes and measurements below describe HTTP API mode.

The left side of the status bar describes the session in view: context window, prompt cache, turn tokens and tokens per second. (The bar's frame, version items and narrow-width rules belong to the status bar section of the technical guide.)

**Rule: an unknown figure is a dash with a tooltip saying what is needed.** No segment estimates silently or shows zero for unknown. Approximate figures carry `~`: a context percent whose size the gateway estimated or whose limit is the gateway's default, and the tokens-per-second figure while streaming.

**Rule: the context figure is the provider's count, or it says it is not.** `used` is the prompt size the provider reported for the session's most recent model request (uncached input, cache reads and cache writes), never a sum and never from an earlier request. `max` is the window Hermes resolved for the model that answered; Iris holds no table of windows. Neither is clamped: `used` above `max` is a full ring with both figures in the tooltip, because it means the limit is wrong.

| Segment | Source | Without the bridge plugin |
|---|---|---|
| Context window | `GET /api/iris/sessions/{id}/metrics`: `context.used`, `context.max` | Empty ring and a dash; the tooltip names the plugin |
| Prompt cache | Same route: `cache.warm_until` from Hermes's prompt-cache clock | `Cache —`; the last turn's cached-token counts still come from `run.completed.usage` |
| Turn tokens | The selected run's `usage`, else the last usage reported for that session in this window | Works unchanged |
| Tokens per second | Iris, from the run event stream (`turnTiming.ts`) and `usage.output_tokens` | Works unchanged |

**Plugin (`session_metrics.py`).** The figures live on the agent that runs a turn, which the gateway may drop when the turn ends, so they are captured where a turn is handed to an agent: `TurnRunner._run_conversation_with_approval` (gateways with a session authority run every turn there, whichever route started it) and `APIServerAdapter._create_agent` (gateways that build an agent per request), each through `MetricsRegistry.tracked`, which keeps a weak reference for the turn and records a snapshot in a `finally` block (a failed turn still leaves one). Hooking `AIAgent.run_conversation` for the whole class was rejected: auxiliary agents can run under a session's id and would overwrite its figures. Nothing is read from an agent between turns. When several models answer one turn, the answering model's own prompt size is used; `max_defaulted` marks a default window. The route answers from the running agent once it has made a model call (`source: "live"`), else from the snapshot (`last_turn`), after a gateway restart from the session store (`stored`, with `context: null`), and `none` with status 200 for an unknown session, so a 404 always means "no plugin". Compression can move a turn to a new session id: snapshots are filed under both and the route answers with the newest figures of the lineage; right after a compression `context` is `null`. At most 256 snapshots are kept. `now` (the gateway clock) comes with every answer.

**Rust (`session_metrics.rs`):** `get_session_metrics` maps 404, 405 and 501 to `bridgeAvailable: false`; an offline host or rejected token is an error the frontend ignores. The session id is limited to `[A-Za-z0-9._-]`. `parse_metrics` rebuilds the answer from an allow-list: negative or non-numeric values become `None`, context needs a positive limit, `used` passes unclamped.

**Frontend.**

- `statusBar.ts` holds the logic as `describe…` functions returning `StatusSegment`s; `StatusBar.svelte` only renders them.
- **Context ring:** `describeContext` returns a meter (0–100 or `null`) and the percent padded to the width of `100%`; amber from 70% (`CONTEXT_WARN_PERCENT`), red from 90% (`CONTEXT_DANGER_PERCENT`). `StatusBarIcon.svelte` draws an arc from 12 o'clock in `currentColor`; a non-zero percent never draws less than a sliver.
- **Turn tokens:** `describeTurnTokens(runUsage ?? lastUsage)`; a partial report leaves a dash for the missing count. Never fill a gap from another turn, a rate estimate or bridge metrics.
- **Tokens per second (`turnTiming.ts`):** output tokens divided by generating time. A generating stretch opens at the first `message.delta` or `reasoning.available` after the start or after a tool, and closes at `tool.started`, `subagent.start`, `approval.request` or the end, so waits for the first token, tool execution and approval waits are excluded. Times are the gateway's event `timestamp`, so a replayed burst measures the same as live frames. While streaming the figure is streamed characters divided by 4, always `~`; at the end `finalTurnRate` uses `usage.output_tokens`. Time to first token is measured on the local clock from just before the request. A model call that streams no text before a tool contributes tokens but no time, so such turns read slightly high.
- **Cache countdown:** `toSessionMetricsView` converts `warm_until` to the local clock with the gateway's `now`; `cacheState` is `warm`, `cold` or `unknown`. The bar's only timer is one `setTimeout` for the next change of text (each minute, each second in the last minute), only while warm and a session is in view.
- **When figures are fetched (`refreshSessionMetrics`):** never on a timer. When a session comes into view (at most every 3 seconds), when a tool finishes in the session in view (at most every 5 seconds), when a turn ends, and in `refreshAll`. A request that arrives while one is in flight runs once it finishes.
- **Across a gateway restart (`mergeSessionMetrics`):** a measured answer (`live`, `last_turn`) replaces what Iris holds; a `stored` or `none` answer never erases a measured one, and only a cache deadline the store still knows replaces the old one.
- Session segments appear only while a session is in view (Sessions view, Settings closed, a session selected).

## Scheduled jobs

The routes below describe HTTP API mode. [Native jobs](../src-tauri/src/native_gateway.rs) use the selected profile on `/api/cron/jobs`, with `PUT` for edit and `POST …/{id}/trigger` for **Run Now**. The native link also forwards `cron.changed` notifications.

The **Crons** view (`activeView === 'crons'`) manages the gateway's scheduled jobs across every configured agent. Iris only edits job records; the gateways run them.

- **Reading (`list_all_jobs`):** `GET /api/jobs` for every agent in parallel. Each record carries `id`, `name`, `prompt`, `schedule` (with `expr` when it is a cron expression), `schedule_display`, `timezone`, `enabled`, `state`, `model`, `provider`, `next_run_at`, `last_run_at` and `paused_reason`, plus the host and agent it came from. Agents that fail are listed in a warning ("Could not read jobs from N agents: …"); the others still show.
- **Writing (`job_action`):** create `POST /api/jobs`, edit `PATCH /api/jobs/{id}`, delete `DELETE /api/jobs/{id}`, and `POST /api/jobs/{id}/pause`, `/resume`, `/run` (**Run Now**). Every action reloads the list and shows a one-line result ("Paused: "…"", an error in red).
- **The view (`CronsWorkspace.svelte`):** the list is read when the view opens and on **↻ Refresh**; there is no polling. Filters: free text over name, prompt, agent, schedule and id; host (which narrows the agent list); agent; state (**All states**, **Active**, **Paused**). A job is paused when `enabled` is false or its state is `paused`. Each row shows the state badge, name, agent chip, host, schedule (the display text, else the expression), two lines of the prompt, the pause reason, next and last run (locale short date and time), and the model with its logo.
- **The dialog:** **+ New Job** opens it with **Target Agent** (grouped by host; the agent filter's choice, else the first agent), **Name**, **Schedule (cron or interval)** prefilled `0 9 * * *`, **Timezone (optional)** and **Prompt**. Name, schedule and prompt are required. The body is `{ name, schedule, prompt, timezone? }`; the schedule string is passed through for the gateway to parse. **Edit** opens the same dialog (`role="dialog"`, `aria-modal="true"`, `Esc` closes when not saving) with the agent fixed and the expression, saved timezone (if any) and prompt filled in; clearing a previously saved timezone sends `timezone: ""` so the gateway resets it to the profile default. A job's model cannot be chosen here: an unpinned job runs on its profile's model and fallback chain.
- **Delete** asks first through the shared confirmation dialog ("Delete scheduled job?", naming the job and its agent, "This cannot be undone.").

## Bridge routes

Routes of `plugins/iris-gateway-bridge` this area uses. All are registered through the gateway's route table (so they also exist under `/p/<profile>`) and run the gateway's bearer check first. A gateway without the plugin answers 404 and Iris degrades as described in each section.

| Route | Module | Used for |
|---|---|---|
| `GET /api/iris/approvals`, `POST /api/iris/approvals/respond` | `approvals.py` | [Gateway-wide approvals](#approvals) |
| `GET /api/iris/sessions/running` | `running_sessions.py` | [Turns started elsewhere](#turns-started-elsewhere) |
| `GET /api/iris/sessions/{id}/metrics` | `session_metrics.py` | [Session metrics](#session-metrics) |
| `GET /api/iris/media?path=&meta=` | `attachments.py` | [Inline media](#inline-media-in-replies) on a remote host |
| `GET /api/iris/attachments/capabilities`, `PUT`/`DELETE /api/iris/attachments/uploads`, `GET /api/iris/fs/files`, `GET /api/iris/models/vision` | `attachments.py` | [Attachments](#attachments) |

Gateway routes used without the plugin: `POST /api/sessions`, `POST /api/sessions/{id}/fork`, `GET /api/sessions/{id}/messages`, `POST /api/sessions/{id}/model`, `POST /v1/runs`, `GET /v1/runs/{id}`, `GET /v1/runs/{id}/events`, `POST /v1/runs/{id}/approval|steer|stop`, `GET /v1/skills`, and `/api/jobs`.

## Tests and checks

- **Session connection:** `src-tauri/src/session_link/tests.rs` (a scripted gateway on a loopback WebSocket; the list is in the transport guide); `runs.test.ts` (streamed reasoning, a question and its settlement, clearing an answered question); `transcript.test.ts` (the notice line of a turn the gateway started, its stored copy by id and by time, a message another client sent, a turn followed from the middle, the waiting-for-an-answer status).
- **Run reducer and approvals:** `src/lib/runs.test.ts` (tokens, reasoning, tools, approval and completion with replayed sequence numbers; timing; polled reconciliation; the message as sent; the exact three-key approval body and the legacy fallback; clearing an answered approval; already-settled refusals).
- **Timing:** `src/lib/turnTiming.test.ts`.
- **Transcript and reload:** `src/lib/transcript.test.ts`, `src/reloadTranscript.svelte.test.ts` (reload only on the open saved chat, keeping position on failure, overlapping and late reads, deduplication of a live turn on reload), `src/turnTokens.svelte.test.ts` (turn counts follow the selected chat; never in the header).
- **Activity window:** `src/lib/activityScroll.test.ts`, `src/lib/components/activityStream.svelte.test.ts` (jsdom with supplied geometry).
- **Times and bubbles:** `src/lib/messageTime.test.ts`, `src/lib/components/messageTimestamps.svelte.test.ts`, `src/lib/chatBubbles.test.ts`.
- **Composer:** `src/lib/composerLists.test.ts`, `src/lib/components/composerScroll.svelte.test.ts`, `src/lib/slashCommands.test.ts`.
- **Markdown and media:** `src/lib/markdown.test.ts`, `src/lib/inlineMedia.test.ts`, `src/lib/components/replyMarkdown.svelte.test.ts` (hydration of each kind, deferral of a trailing directive while streaming, image preview, Artifacts links, opening files); Rust tests in `inline_media.rs`; `test_attachments.py` (media route: headers, auth, denied folders and types, `meta`, missing and relative paths, size limit).
- **Attachments:** `src/lib/attachments.test.ts`, `src/lib/components/attachmentSurfaces.svelte.test.ts`, the Rust tests in `attachments.rs`, `attachment_send.rs`, `attachment_host.rs`, `attachment_commands.rs` and `project_files.rs`, and `test_attachments.py`.
- **Turns started elsewhere:** `src/lib/remoteRunning.test.ts`, the Rust tests in `running_sessions.rs`, `test_running_sessions.py`.
- **Gateway-wide approvals:** `test_approvals.py` (normalising, idempotent install, auth including fail-closed `503` when the gateway auth check is absent, invalid parameters).
- **Metrics:** `src/lib/statusBar.test.ts`, Rust tests in `session_metrics.rs`, `test_session_metrics.py`.
- **Rust client:** `gateway.rs` tests run a scripted gateway through run start with an idempotency key, approval, steer, stop, SSE parsing and `Last-Event-ID` resume, and the jobs list.
- **Scheduled jobs:** delete confirmation (`src/lib/components/confirmDialog.svelte.test.ts`) and edit dialog timezone prefill/clear + `Esc`/ARIA semantics (`src/lib/components/cronsWorkspace.svelte.test.ts`); creating, pausing and filtering are not yet covered.
- **Dev check:** `pnpm run dev`, then open `/dev-checks/activity-stream.html`. It mounts the real `ChatWorkspace` over an invented transcript and a stand-in gateway (`src/dev/activityStreamBackend.ts`) that plays scripted runs through the real reducer: a short run, one with 70 tool calls, one that asks for approval and one that fails, plus a stored turn with 24 tool calls. The chat's own Stop, Steer and approval buttons work on the scripted run. **Run check** verifies the structure (no empty reply bubble, nothing boxed inside a stream, no stream inside a bubble, every open list inside a window no taller than its cap and marked scrolling exactly when it overflows, no details scrolling by themselves, no user message twice in a row) and sets `document.body.dataset.activityStreamCheck` to `pass` or `fail`. It is not part of the production bundle.
- **By hand:** start a test window, send to an agent on this computer and one on another, use each attach entry, approve, steer and stop a turn, then reload the session and compare.

## Known limits

- A run whose stream cannot be resumed within its five attempts stays on screen unfinished until Iris restarts; a gateway restart usually takes longer than the retry window.
- Gateway-wide approvals are read only on a full refresh and raise no system notification; an answer given elsewhere clears the card when it is next clicked or on the next refresh.
- [Standalone Preview mode](transport.md#standalone-preview-mode) uses in-memory sample commands and events. It does not exercise Rust or a gateway; unsupported commands report a preview error.
- Native hosts can list live sessions; full turn announcements require attachment. HTTP API hosts need the bridge to report work started elsewhere.
- Over the HTTP API (remote hosts and local hosts explicitly in older mode) the client owns every next turn: when a background sub-agent or process finishes, the gateway stores the result and the agent says nothing until the next message. Only the session connection lets the gateway carry on by itself.
- A question from the agent (the clarify tool) reaches Iris only over the session connection.
- Steering carries text only. The slash palette is hidden while a turn runs.
- The whole reply is re-rendered as Markdown on each streamed update.
- Inline media is limited to 25 MB; on a remote host it needs the bridge plugin, and remote files that the Artifacts tab cannot show cannot be opened.
- The transcript loads the last 200 stored messages.
- The Crons view does not poll and cannot choose a job's model.
