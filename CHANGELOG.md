# Changelog

All notable changes to Iris are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Iris adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Search in Settings:** A search box at the top of Settings finds single settings and keyboard shortcuts and opens their page. The pages now sit under four headings (**Iris**, **Agents**, **Models**, **Connections**), **Agents** is called **Agent models**, and **Settings → Sidebar** uses the same words as the sidebar's view menu for grouping and ordering. The **Default model** card in **New session defaults**, which only pointed to another page, is gone. Your settings are unchanged.
- **See how scheduled jobs went:** The **Crons** tab is now **Schedules** (still `Ctrl+2`). A job whose last run failed is listed first, in red with the reason. Every job that ran shows its last result, and **Open run** opens the chat of that run; on the older HTTP API it says **Run history unavailable**. Schedules read as plain words, such as **Weekdays at 9:00 AM**, and the job form has a day and time picker, with cron code under **Custom**. **Edit** and **Delete** moved into the **⋯** menu of a job. Also fixed: saving an edited job failed on a gateway on this computer, and so did editing a job that runs only once.

### Changed

- **The same letters on every computer:** Iris now brings its two fonts, Inter for text and IBM Plex Mono for code and the terminal, instead of using whatever is installed. Code no longer draws `===` as three lines or joins other signs. The installer grows by about 1 MB; the fonts' licences are in the `licenses` folder beside the program.
- **Workspace rail:** The open tab shows its name beside its icon whenever all seven tabs still fit, which they do at the default width. In **Environment**, **Changed in this chat** replaces **Modified Files** and lists the same files and figures as **This session** in the **Changes** tab; the whole project is under **Repo** there. In **Changes**, a file is marked **committed** only when the chat shows that it was. Any other file without a difference, such as one whose edit was undone, says **no current change**.

### Fixed

- **Export session saves the whole chat:** It now writes every saved message, not only the latest 200, and says how many. If the messages cannot all be read, it says why and saves nothing; before, it could save a file without messages and report success. The desktop app now saves files of up to 128 MB this way (it was 16 MB).
- **Room for the chat beside the workspace rail:** On a tablet or in a small window, opening the rail no longer squeezes the chat until an approval cannot be read. The chat now keeps 480 pixels where the window has them (it was 288). If the sidebar does not fit as well, it closes while the rail is open and comes back afterwards; the sidebar button or `Ctrl+B` slides it over the chat in the meantime.
- **Sessions that need you stay in the list:** A project or agent in the sidebar still lists three sessions, and now also every other one that is unread, waiting for your approval or answer, or failed. When you close the project or agent, its heading shows the amber diamond for waiting or failed sessions and the green dot for unread ones.

### Security

- **Variable references in model settings:** In Hermes, `${NAME}` in a setting stands for a variable on the gateway, which can be a key. Fallback models, sub-agent defaults, computer use and custom endpoints now show such a reference as it is written, never its value, and Iris can no longer add one. Those you wrote in the Hermes configuration keep working and stay in place when you edit the setting; Iris now lists `${NAME}` there instead of the model name behind it. Changing these settings also no longer writes a neighbouring entry's key into `config.yaml`. Update the bridge plugin on each host to get this.
- **Tighter access from a phone or browser:** Removing a device or turning Web and mobile access off now also ends what that device had just asked for, and holds for an `iris-web` that shares the same settings folder. Once Iris has a private address, your home network stays closed while that address cannot be found; Settings says so and offers **Use my home network instead**. Updating `iris-web` and restarting the gateway from a browser now need a paired browser, so a server with `--no-pairing` is updated on the server itself. A browser can no longer ask for the clipboard or the open windows of the computer, other websites cannot show Iris inside their pages, idle connections are closed so they cannot keep your devices out, and settings saved at the same moment in two places no longer undo each other.
- **What a reply can show or do:** Text and HTML in a reply can no longer imitate or cover Iris's own controls, change what **Copy** or **Send to terminal** uses, ask for input, or lead the Iris window to another page. **Pictures, audio and video from the web now wait for a click** on a button that names the server; files from your agents and projects show as before. An approval counts only for the request on the card you clicked: further requests wait their turn, hidden characters are spelled out, and a long request has to be read to its end before it can be allowed. On a voice call, only something you said starts, corrects or cancels work, always in your own words.
- **Files with passwords and keys stay closed everywhere:** File previews, downloads, pictures and recordings in a chat, and the diffs in the **Changes** tab now follow one rule, on this computer and, once the bridge plugin is updated there, on other hosts. New on the list are the settings and sign-ins in a Hermes folder (such as `config.yaml` and `auth.json`), the files in which Iris keeps its own keys, the contents of `.git`, `.envrc`, and the saved sign-ins of common command line programs. A file renamed from a refused one, and a folder that contains one with changes, show no diff. Documents, attachments, skills and workspaces in a Hermes folder still open, and **Reveal** still shows where a settings file lies.
- **Tokens, addresses and answers of a gateway:** Iris now holds a gateway to the address you gave it and to a sensible amount of data.
  - **A saved token stays with its address.** When you change a host's address, the form asks for the token of the new one and **Save host** deletes the old token. **Test connection** uses a saved token at the saved address only. A host that read its token from an environment variable starts without one after a move. Renaming a host changes nothing.
  - **Redirects are not followed.** If a host is saved with an address that redirects, for example from `http://` to `https://`, enter the final address.
  - **Everything a gateway sends has a limit,** well above normal use: answers, streamed replies, upload receipts, titles, previews and ids. Iris no longer runs out of memory or freezes when a gateway sends without end, or sends a title or message made to be slow to read.
  - **`iris-web` keeps its token file closed to other accounts** from the first byte. On a drive without file permissions it no longer saves a token and suggests an environment variable; tokens already saved there keep working.

## [0.4.5] - 2026-12-25

### Removed

- **Browser tab:** The built-in browser beside the chat (Windows) is gone, with its extensions and **Import sign-ins**. It showed one page at a time without downloads, and kept copied sign-ins that needed guarding. Links in a chat open in your usual browser, as they already did with a click. Pages, PDFs and pictures an agent makes still open in **Artifacts**, and the **Sandbox** tab is unchanged. **Its data is not deleted for you:** if you used the tab, **Settings → About** shows the folder and its size and can delete it.

### Added

- **Remove any project from the sidebar:** Right-clicking a heading that is only a folder name now offers **Remove from sidebar**. Its folder and sessions are kept, and search, **Pinned** and the other groupings still show them. **Settings → Agents & projects → Hidden projects** brings it back.

### Fixed

- **Files tab marks changed submodules:** A submodule in which something changed now has a dot in the file tree, as it already had an entry in the **Changes** tab.
- **A removed project stays removed:** Removing a project that still had sessions brought its heading straight back under the folder's name. It now stays out of the project list until you restore it, add the folder again or start a new session there.
- **Iris freezing while a background task runs:** A background task whose command was a shell loop or `if` containing a pipe (`|`), a redirect such as `2>&1`, a background `&` or an unmatched `)` made the window stop responding, and it froze again on every restart until that task ended. Naming such a task now always finishes.
- **Iris freezing on certain replies:** A finished reply with a long row of dashes that is almost a table could freeze the window each time its chat was opened. It is now read at once.
- **Mute holds from the first moment of a GPT-Live call:** Pressing **Mute** while a call was still connecting showed **Muted** but left the microphone on. It now stays off until you unmute.

### Security

- **`iris-web` asks for device pairing by default:** The headless server now lets in paired browsers only, also on `127.0.0.1`, which every account on the computer can reach. **After updating, each browser pairs once:** type the code the server prints on the terminal at its first start, or one from `iris-web pair`. Scripts that call the server's API need a paired device's cookie. If a proxy in front of the server already checks who is asking, start it with `--no-pairing` (or `IRIS_WEB_PAIRING=0`). `--pairing` is still accepted.
- **Websites cannot use an `iris-web` server without pairing:** With `--no-pairing`, a page open in the browser of someone who can reach the server could point its own name at it, or post to it, and run commands. Both are refused. If browsers open such a server by a name over plain `http://`, add `--allow-host <name>`; an IP address, `localhost` and `https://` need nothing.
- **Restart command and Hermes folder:** `iris-web` no longer lets a browser change a host's **Gateway restart command** or **Hermes home**, as the desktop app already did. Set them in its config file. Everything else about a host can still be edited in the browser.
- **Opening a project no longer runs programs that the project names:** A folder's own git settings can name programs that git starts just to compare files. The **Files** and **Changes** tabs now leave those settings unread, for projects on this computer and, once the Iris bridge plugin there is updated to 0.11.1, on other hosts. Your own filters, such as Git LFS, and submodules work as before. A project's `core.worktree` setting can no longer make these tabs list and show the files of another folder. A filter set up in the project itself, as git-crypt does, no longer runs for these tabs, so such a file can show as modified after it was only saved again.
- **`@` references in attached files:** Text such as `@url:…`, `@file:…` or `@diff` inside a file you attach, or in its name, is no longer carried out by the gateway. The agent sees it with a full-width `＠` and is told what that stands for.
- **Links to other computers' files:** More spellings of a network address are refused when Iris opens a file link or restores a picture in an earlier message, so a message cannot make Windows sign in to a file server.
- **PDF preview:** The Artifacts tab shows a file as a PDF only when it is one. A file that is only named like a PDF is reported as not viewable.
- **Files private to your account on Linux and macOS:** Settings, sessions, notes, attachments, pairing codes and the gateway restart log are now readable by your account only. Files from an earlier version are closed to others when Iris starts.
- **Scheduled jobs:** A job id can no longer lead a request to another part of the gateway.
- **Slow or endless answers:** Error answers from a gateway and the model check of a custom endpoint are now limited in size and time.

## [0.4.1] - 2026-12-22

### Added
- **Steer a running turn with pictures and files:** Paste a screenshot, drop a file or pick one while the agent works, and press **Steer**: the attachments reach the agent in that same turn and show in your **You · steer** bubble, with or without text. The agent is given each picture and file by its path on its host and opens it, or looks at the picture with its vision tool. A gateway used over the HTTP API needs the Iris bridge plugin with uploads; without it the composer still offers **Stop & send** or **Keep for next message**. Update the bridge plugin on gateways whose agents run in a sandbox, so pictures are kept where the vision tool may read them.
- **Open or save a file from the Artifacts tab:** **Open in browser** opens a web page in your default browser, **Reveal in folder** shows a file in the file manager, and **Download** saves a copy when the file is on another computer or you use Iris in a browser or on a phone. The same buttons are offered when a file is too large to preview or has no viewer, where the tab used to be a dead end. Files on another computer need version 0.11.0 of the Iris bridge plugin there.

### Fixed

- **Large web pages open in the Artifacts tab:** A self-contained HTML report, album or deck with its pictures and fonts inside it is now shown up to 25 MB, like images and PDFs, instead of being refused above 2 MB. **Source** leaves out the embedded data of a page over 2 MB, so it stays quick to open and readable. For agents on another computer, update the Iris bridge plugin there to 0.11.0; until then the tab says that the plugin is the older one.
- **Large files over a slow connection:** Reading a picture, PDF or web page from another computer no longer fails after 20 seconds while data is still arriving.
- **Sub-agent model for all agents:** Settings → Agents could read **Same as agent** for all agents while an agent's host was set to a different sub-agent model. Those agents are now listed right under that row with the model and effort they really use, and **Match** makes one follow the global setting. Agents that could not be checked are named as well.
- **Installers no longer carry paths from the build machine:** The program inside earlier installers contained the folder names and user name of the computer it was built on. These are now removed, and an installer is unpacked and checked before it is published.
- **Computer use model appears only where it works:** Settings → Agents offered this setting on every host, but it needs a Hermes feature that is not in a released version yet. It is now hidden until a connected host reports support. Saved choices are kept.
- **Scheduled jobs suggest your own time zone:** The hint in a job's **Timezone** box shows this computer's time zone.
- **Settings → Accounts is described correctly:** The page's description no longer mentions a separate account switcher that was removed.
- **Tool names with `workstation_` in them:** They are now labelled by the service they belong to, not as a remote workstation.

## [0.4.0] - 2026-12-18

### Added
- **Web and mobile access:** Use the Iris on your computer from the browser of a phone, tablet or another computer. Turn it on under Settings → Web and mobile access, choose **Pair a device**, and scan the code with the device's camera or type its six digits. A paired device stays signed in and shows the same sessions, unread marks and settings. Settings lists the paired devices with **Rename**, **Remove** (signs the device out at once) and **Remove all devices**; turning the switch off keeps the list. A paired device can do what you can do in Iris, except what only the computer should decide: turning access on or off, pairing and removing devices, updating Iris, and changing the command Iris runs to restart a gateway. On your home network the connection is not encrypted, so use that only on a network you trust; a private address (below) is encrypted and works away from home.
- **Iris keeps running for your phone:** While Web and mobile access is on, closing the window no longer quits Iris. It stays in the tray with **Open Iris**, the access switch and **Quit Iris**, and tells you so the first time. A new setting, **Start Iris when I sign in to this computer** (off by default), starts it quietly in the tray after a restart. With Web and mobile access off, closing the window quits Iris exactly as before.
- **A private address for your devices:** Settings → Web and mobile access now asks **How will you connect?** With Tailscale installed and signed in, **Set up private address** gives Iris a private `https` address that only your own devices can open, at home or away, and that a phone can install Iris from as an app. Iris says so when Tailscale is signed out or your account does not hand out secure addresses yet. Without Tailscale it offers your home-network address and says plainly that it works on the same Wi-Fi only and cannot be installed. The user guide has a short walk-through. Iris never gives itself a public address.
- **A layout per device:** A phone, tablet or other browser now keeps its own layout: sidebar and workspace rail (open, width, tab), text sizes, density, chat width, status bar and menu transparency. Changing them on one device no longer changes them on the others. Smart Folders, grouping and sorting, project and agent order, collapsed groups, favorite models, new-session defaults and the host filter stay shared, and a change made on one device now appears on the others while they are open.
- **Device pairing for `iris-web`:** Start the headless server with `--pairing` (or `IRIS_WEB_PAIRING=1`) to let in paired browsers only, and run `iris-web pair` to print a pairing code. Off by default, so existing deployments are unchanged.
- **Voice calls:** Talk to a chat on a gateway that runs on this computer. The microphone button beside **Send** starts a call on Hermes' GPT-Live engine, using the host's ChatGPT sign-in or OpenAI API key. Requests you speak are sent into the chat as your own message and the reply is read back; you can mute, correct a running turn by voice, and hang up without stopping it. Approvals and questions are announced and still answered in the chat.
- **Grok Voice for voice calls:** A voice call can now run on Hermes' Grok Voice engine as well as GPT-Live, on the host's SuperGrok / X Premium+ sign-in or xAI API key. When both engines are set up, the microphone button lists them with the credential each would run on and starts the call on the one you choose; right-click the button to see the list at any time, including why an engine is not set up. A call on a sign-in draws on that plan's allowance.
- **Gemini Live for voice calls:** A voice call can now run on Hermes' Gemini Live engine. It needs a Gemini API key in Hermes on the host (no Google plan covers it; the key has a free tier), and is listed greyed out with the reason when the host has none. When Google ends a connection at its time limit, the call carries on over a new one; a call that cannot be carried over says it reached the time limit.
- **Voice calls on macOS and Linux:** The macOS app now declares its use of the microphone, so the first call shows the system's prompt instead of being blocked. On Linux the microphone is switched on for the Iris window, and GPT-Live is shown as unavailable with the reason when the system's webview has no WebRTC; Grok Voice and Gemini Live still work there. Neither has been confirmed on real hardware yet.
- **Spoken lines in the chat:** What the voice says itself during a call ("Sure, checking that now") and small talk it answers without the agent now stay in the chat as small grey rows under the turn they were said in. They are shown only: never sent to the agent or a model, not saved with the chat, and gone when Iris closes.
- **Try again after a blocked microphone:** On Windows, choosing **Block** in the microphone prompt used to make every later call fail. The call's note now offers **Try again**, which forgets that answer for the Iris window and shows the prompt once more.
- **Voice settings & live voice previews:** **Settings → Voice** uses agent pills across the top, an **Active default** card for the agent's default engine and voice, and tabbed engine panels showing one engine at a time (readiness, credentials, credential mode, and voice) without changing the default when inspecting another engine. Each ready live engine includes a **Preview** button that plays a short live sample without opening the microphone. Choices are stored in the agent's Hermes profile, so every Hermes client uses them, and the microphone button starts from the stored engine.
- **Local runtime presets & shell-style command arguments:** Configuring local models now supports runtime presets and shell-style quoted command arguments.
- **Unload local models from the GPU panel:** The status bar's GPU panel now lists the local models Iris manages that are loaded on each host, with **Unload** beside each, so you can free video memory without opening a model picker. The memory reading updates as soon as the model has stopped.

### Changed

- **Unloading no longer waits for an idle chat:** When a chat is mid-turn on the model, the unload confirmation says how many chats it would interrupt and lets you go ahead, from the GPU panel and from the model picker. Loading and swapping still wait for those chats to finish.
- **Web and mobile access keeps to the private address:** While a private address is in use, Iris no longer also answers on the home network, where the connection is not encrypted. Removing the private address brings the home-network address back.
- **Install Iris from the browser tab:** The web app now offers to install itself as a full-screen app, with one **Install** button where the browser allows it and the right steps for Samsung Internet, Safari and others. It explains the Google Play Protect question that Samsung Internet's install leads to, which ended in "Couldn't install web app" when declined.
- **Spoken corrections are marked as spoken:** A correction you say while the agent works is now sent with a mark that the voice already answered you, so the agent applies the change without replying to it again. It needs a Hermes on the host whose gateway contract lists the mark; with an older one the correction is added as before.

### Fixed

- **A greeting no longer opens your next request:** Words the voice answered itself, such as "Hi", were sometimes put at the start of the next request sent to the agent. They are now left out.
- **Local model swap reliability:** Local model swaps now work when profiles share one server, proceed while chats on other models are running, and finish cleanly if the chat refreshes mid-load.
- **Tablet PWA status bar clipping:** Fixed bottom status bar clipping on tablet PWAs by using `h-full` instead of `100dvh`.
- **In-app update & rebuild accuracy:** Fixed false **Update available** notices when a local checkout is older than the running build, resolved the local checkout from the running binary, and scoped in-app desktop rebuilds to `--bin iris`.
- **Private address when Tailscale wants an administrator:** When Tailscale refuses because only an administrator may change what it shares, Settings now shows the exact command to run once, with a copy button, and no longer points to a guide whose steps were refused the same way.
- **Pairing lockout behind a private address:** Wrong pairing codes from one device no longer lock out your other devices when they all arrive through the private address.

## [0.3.5] - 2026-12-17

### Added
- **Local & custom endpoints:** Create, edit, and delete named OpenAI-compatible endpoints for a Hermes profile under **Settings → Models & providers**, discover model IDs or enter one while the server is offline, and see each custom model's availability when opening the model picker.
- **Desktop local model lifecycle:** Configure local start and stop executables, group mutually exclusive GPU models, and optionally check another application's TCP port. Confirm load, swap, and unload in chat, see inline progress, and switch models after verified readiness.
- **GPU status:** See NVIDIA utilization and video memory for the current chat host in the status bar. Open its upward panel for device readings across connected hosts, with memory pressure highlighting and temperatures where available.
- **Phone layout:** In a phone-sized window, upright or on its side, Iris is now one column with thumb-sized controls. The top bar keeps Sessions, Crons, New session, and Settings; hosts and Accounts move to the foot of the session drawer; messages take the full width with their time and copy button underneath; wide tables scroll sideways and no longer break one letter per line; the message box puts agent, folder, and model on their own line; and the sub-agent and background-task drawers wait tucked at the edge as a count. On any touch screen, session and project actions are visible without hovering and menu and model-picker rows are finger-sized.
- **Attachments from a phone, tablet, or browser:** The web app can now attach photos and files from the device it is open on. **Upload files** and **Upload photos or images** open the device's own picker (camera, gallery, and files on a phone), a copied picture can be pasted into the message box, and files can be dropped on the chat. **Paste from clipboard** and **Take a screenshot** are no longer offered in the browser, since they act on the server.
- **Scheduled jobs in the chat header:** When an agent in a chat schedules jobs, the chat header shows a status chip with counts, next or due run times, failure indicators, and a six-hour summary after jobs finish. Click the chip to inspect each job's state, schedule, and last result, or jump straight to **Open in Crons** filtered to that job.
- **Fallback marker on the model button:** While a chat's latest turn is answered by a fallback model, the model button beside the message box shows that model with an amber `⚠ · fallback` marker. Your chosen model is unchanged; the marker clears on the next turn or when you pick a model.

### Changed
- **Readable live reasoning:** While a model is thinking, its reasoning now streams into a small framed block in the chat's activity list: the text wraps, the block grows to about an inch and a half and then scrolls so the newest words stay in view, and scrolling up inside it pauses following. Previously a reasoning step was one line that was cut off. When the model moves on, the step goes back to one line; click it to open the same block with the full text.
- **Accurate, calm update-dialog restart notices:** Active runs no longer trigger amber warnings by default. The update dialog now shows at most one notice matching what the update actually restarts (neutral reconnect notice for an Iris-only relaunch, info notice for a local gateway restart when auto-resume is on, amber warning when auto-resume is off, and a separate callout for runs waiting on an approval or answer), and no longer claims a gateway restart for installer updates or without a local gateway configured.
- **Louder fallback notice:** A turn that fell back to another model now gets an amber warning line ("Fell back to … — … couldn't respond (reason)") as soon as the backup answers, with the full reason on hover. The computer-use route line stays quiet.

### Fixed
- **Local model lifecycle & picker stability:** Local models declared in a profile's Hermes `providers:` configuration can now be given start and stop commands and loaded or swapped from the model picker (listed read-only under **Local & custom endpoints**); starts may take up to 10 minutes so large models are not reported as timed out while loading; punctuated local model names are preserved; and the model list no longer jumps during a load.
- **Bridge YAML fallback without PyYAML:** `iris-gateway-bridge` now falls back to Hermes's YAML helper when PyYAML is absent from the gateway Python environment when reading profile configuration.
- **Fallback notice named the wrong model:** On gateways using the session connection, a fallback was recorded with the failed model as its target, so the notice named the failed model as the one used and repeated Hermes's whole notice sentence as the reason. The notice now names the model that answered and shows only the reason.

## [0.3.3] - 2026-12-16

### Added
- **Environment tab, split & maximize workspace rail:** New **Environment** tab with a **Customize Sections** popover and tucked-in Context & Usage drill-down; split the right rail into up to two panes (`Ctrl+\`) with per-pane close controls, or maximize it. Added a message footer (Copy and optional Usage pill), colorized status bar icons, and an optional right-side Account Usage strip in the status bar.
- **Auto-resume after restarts:** Active sessions automatically reopen and re-attach to live runs after Iris updates or gateway restarts, with toast feedback and a Settings toggle.
- **Session-scoped Changes tab:** The right-rail **Changes** tab now defaults to **This session** (tracking files created, edited, patched, moved, or deleted during the open chat, backfilling older transcript pages on demand) with a **Repo** toggle for full repository git status.
- **Sub-agent & computer-use model routing:** Global and per-agent default model and reasoning effort settings for sub-agents, plus computer-use `tool_routes` bridge sync, route configuration UI, and in-chat notices when a tool call uses a routed model.
- **Compact floating Background Tasks drawer:** Sleek floating background tasks drawer with live spinner and micro pull-out chip, alongside unified sub-agent streams and background task details in the **Agents** tab.
- **Sidebar unread badges:** Agent filter pills and Smart Folders (whether open or closed) now show unread session counts.
- **Approval timeout countdown:** Tool approval cards display how long the agent will wait for an answer (e.g. `4:12 left`) when the gateway reports its timeout.
- **Fullscreen media viewer & HTTP 206 streaming:** Click a picture or video in chat to view it fullscreen (`Space` to play/pause a focused video, `Esc` or close button to return without losing your place), and stream inline audio and video over HTTP 206 byte ranges (lifting the 25 MB limit).
- **Chat download confirmation & reveal in folder:** Downloading from chat in the desktop app (an audio or video player's **Download**, or a download link) shows a confirmation toast with **Show in folder** (or an error if it fails), keeping real filenames on downloaded media. Linked files and folders in chat can also be revealed from the right-click menu.
- **Auto-growing resizable composer & inline `@model:` pills:** The chat composer grows automatically as you type, adds a top-edge resize handle, and displays `@model:` mentions as inline pills while composing.
- **MIT License:** Added MIT `LICENSE` and cleaned up unreferenced assets for public release.

### Changed
- **Expired tool approval state:** An approval nobody answered in time turns into an **Approval expired** notice with only **Dismiss** and stops counting toward waiting approvals in the top bar, window title, and sidebar. Clicking an answer on an already-expired request says so instead of vanishing silently.
- **Centered, wider composer layout:** Centered chat and composer layout with up to 60rem composer width (up to 192 more pixels for writing and steering without changing transcript width).
- **Smart Folder unread counts:** An agent chip's unread count no longer includes sessions a Smart Folder keeps out of the regular list; those are counted on the folder instead.
- **Agents pane persistence & plain-language labels:** The floating Agents pane auto-opens and remembers its state, and background tasks, sub-agents, and completion notices use clearer plain-language labels.

### Fixed
- **Tokens-per-second (t/s) accuracy:** Fixed inflated and missing tokens-per-second readings in the status bar across reasoning turns, multi-tool rounds, and non-streamed replies, ignoring stale prior-turn snapshots.
- **Gateway slash-command replies:** Unpersisted Hermes gateway slash-command replies (including failed command turns) now appear in chat without duplicating saved turns or skewing pending-send counts.
- **Compacted transcript history:** Load compacted transcript history cleanly and paginate earlier messages on scroll.
- **Inline video stability & narrow link wrapping:** Inline videos in completed replies keep playing through chat refreshes, oversized files keep their size-limit labels without repeated requests, and long links or inline paths wrap cleanly inside narrow chat bubbles.

## [0.3.2] - 2026-12-13

### Added
- **Sub-agents in the chat:** A sub-agent is now followed where the work happens instead of in the workspace rail. Each one is a pill in its model's colour under the reply that delegated it, a floating agent pane at the middle of the chat's right edge lists them all with a live count and **Compare**, and clicking a pill or a row slides open a full-height stream pane on the right: the assigned task, the sub-agent's reasoning, every tool call (click one for its arguments and output), a live log, and the returned output, with **Steer** and **Stop** pinned at the bottom while it runs. The agent pane glides aside for the stream pane and tucks itself in a narrow window. `@model:` mentions in a sent message are shown as pills in the model's colour. The rail's **Agents** tab is now the list of a session's sub-agents; its rows open the same stream pane.
- **First-class `@model` sub-agent routing:** Route delegated workers to specific models via the `iris_models` delegation provider (automatically enabled on bridge sync when `delegation.backend` is unset), with Gemini lab logo, model tints, and borderless working halos.
- **Background tasks:** the Agents tab of the workspace rail now lists the commands agents left running in the background (dev servers, test runs, builds), for the open chat (**This chat**) or for every agent (**All profiles**). Each task shows its command, agent, state and run time and links to the chat that started it; **Output** shows its recent output in place, **Pause** / **Resume** suspend it where the gateway can, and **Stop** terminates it after a confirmation. Before Iris restarts a gateway that still runs background tasks (from the banner or as part of an update) it lists them and lets you cancel, stop them first, or continue. Requires the Hermes session connection and an up-to-date `iris-gateway-bridge` plugin; other hosts show what is missing.
- **Right-click menus:** Right-click now shows an Iris menu with the actions of what is under the pointer instead of the webview's own menu (Back, Refresh, Save as, Print). Messages offer **Copy message**, **Copy as Markdown**, **Quote in reply** and **Fork from here**; selected text adds **Ask about this in a new session**; code blocks, links, pictures, text fields, the message box, sessions and agent chips each have their own items. `Shift+F10` or the context-menu key opens the menu for the focused item, and places with nothing to offer show no menu. Sessions gain **Copy session link**.
- **Right-click menus in more places:** project headings in the sidebar (**New session here**, **Rename**, **Change folder…**, **Open folder in Files**, **Collapse others**, **Remove project**), the model button under the message box (**Switch model…**, **Set as default for** the agent, favorites), files and folders in the Files tab, the terminal (**Copy**, **Paste**, **Send selection to chat**, **Clear**, **New shell**, **End shell**), the tabs of the workspace rail (**Reload**, **Close tab**), the status bar and sub-agents (**Open stream**, **Steer…**, **Compare…**, **Copy output**, **Stop**; on pills, in the agent pane and in the Agents tab).
- **Code blocks:** **Send to terminal** puts the code on the command line of the Terminal tab (Iris asks first when a shell would run several lines at once), and **Save as file…** saves it under a name you choose.
- **Agent chip order:** Drag an agent chip above the session list to put the agents in the order you want; a line shows where it lands. `Alt+Left` / `Alt+Right` on a focused chip and **Move left** / **Move right** in its right-click menu do the same, and **Reset agent order** returns to the configured order. A chip moves among the chips of its own host, the order is the same in the **All** view and with one host selected, and it is remembered across restarts.
- **Status bar:** right-click to copy the usage figures of the open session, or to hide and show single items of the bar. The choice is remembered.
- **Standalone Preview mode:** Open the Vite dev server in a browser without a running gateway to run Iris against realistic sample data, or pair with a live API proxy.

### Changed
- **Full chat width** now centers the conversation and message box together on large screens. It remains the widest option and shrinks to fit smaller windows and open side panels.
- **Long text and code blocks** stay bounded within half the chat height so a single large block does not swallow the transcript.
- **Workspace rail width** can expand further while keeping at least 288 px of chat visible beside the sidebar.
- **Agent pane:** in a chat where the agent delegated more than once, the pane now lists only the latest run of sub-agents, and its count describes that run, instead of mixing in every earlier one. Finished older runs are under **Earlier in this chat (N)** at the bottom, with a heading per run. The pane grows to fit its rows up to the height of the chat, and a handle on its bottom edge sets the height by dragging or with the arrow keys (double-click or `Enter` to fit again); the height is remembered.
- **Compare view:** restyled as a glass panel. Each column's heading carries its model's colour and logo, a status pill with a coloured dot and the status in words, and chips for time, tool calls and tokens. Every column has its own **Copy**, dimmed while there is nothing to copy. **Full transcript** now reaches the whole run: it opens on the newest 200 rows with **Load earlier** for the rest. Focus stays inside the view, and **Final answer** / **Full transcript** are keyboard tabs.
- **Attachments while a turn runs:** a picture or file attached while the agent works is no longer left behind without a word when you steer. A note offers **Stop & send**, which stops the turn and sends your text and attachments as a normal message, or **Keep for next message**.
- **Tidier top bar and chat header:** the host pills moved to the left of the top bar, under a small **Hosts** label and clear of **Accounts**. The button that opens the workspace rail moved from the top bar to the top right corner of the chat, next to where the rail opens (`Ctrl+Shift+R` as before). The chat header is now one compact row (title, then the agent, host, project and branch pills), which gives the transcript more room; when space is short the pills give way before the title. The message count moved to the status bar (**201 msgs**, hideable from its right-click menu), and the time of last activity stays on the session's row in the sidebar.
- **Context ring in the composer:** the context-window ring moved from the status bar to the message box, beside **Send**. It fills clockwise with the share of the model's context window in use and is green below 50%, amber from 50% and red from 80%. Hover it or `Tab` to it for the percent, the tokens in context against the window size, the tokens remaining and the model; click it (or press `Enter` or `Space`) to keep the details open until `Esc`, a click elsewhere or a second click. An empty gray ring means the usage is not known yet, never zero. The status bar no longer has a context item or a **Hide context window** entry in its right-click menu; a saved choice to hide it is ignored.
- **Sub-agent stream pane:** the pane now follows a running sub-agent, keeping its newest step in view until you scroll up, with **Jump to latest** to catch up again. Tool calls are slim single lines, and older finished steps fold into one line that counts them by tool (**18 completed steps (11 read_file, 7 search_files)**); click it to list them. A long run opens on its newest steps and its real final answer, with **Show earlier steps** for the rest.

### Fixed
- **Older unmatched sub-agents:** finished sub-agent batches that predate the earliest loaded turn (or have no matching turn or timestamp) are no longer pinned onto the latest message, and workers without a `delegationId` stay in individual batches rather than merging unrelated historical runs.
- **`@model:` chips while typing:** the chips above the message box now read mentions by the same rules as the pills in a sent message, so text that will not become a pill is not offered as a chip.
- **Right-click menus:** moving the pointer from an item onto a dimmed one and pressing `Enter` no longer runs the first item. Unavailable items are reachable with the arrow keys and announced with their reason; on a sub-agent, **Steer…** is off until the worker takes steering, and a **Copy output** the clipboard refuses says so instead of failing silently.
- **Steer after the turn ended:** a steer sent just as the turn finished now says the run has ended instead of disappearing.
- **Sub-agent stream pane:** after **Show earlier steps** on a sub-agent that is still running, steps no longer go missing from the middle of the list as newer ones arrive. The spinner is on the step that is actually running, a step is no longer listed twice or closed under you when the transcript catches up with the live view, **Sending…** and **Stopping…** no longer stick after the pane is closed and reopened, a Steer answer no longer replaces a Stop's, and a live log that cannot be read again says so instead of showing old lines as current.
- **`@model:` pills in sent messages:** a pill can now be selected on its own (drag over it or double-click it) and shows the selection highlight like the text around it; copying still gives the `@model:...` text you typed. Screen readers read a pill as part of the sentence, with the model's maker and the provider or route behind it, instead of announcing a graphic. Named routes and models of custom providers are now pills whenever the composer offers them, and a mention in brackets right after another token (`name@model:x(@model:gpt-5.4)`) is no longer missed.
- **Native session list ordering & pagination:** native session lists sort by recent activity and paginate active sessions cleanly.
- **Nested project folder resolution:** prefer a configured nested project `cwd` over the parent `git_repo_root`.
- **Sandbox tab isolation:** keep the Sandbox tab open only in the chat session that uses it.
- **Bridge sync, account switching & cold model catalog:** sync and enable `iris-gateway-bridge` across all named Hermes profiles, restore native account switching via the registered bridge ID, and retry a cold model catalog when a favorite provider is absent.
- **Chat links & Main build version counts:** keep chat links out of the main window (offering the Browser pane instead) and keep Main build version counts consistent across installations.

## [0.3.1] - 2026-12-12

### Fixed
- **Long local sessions no longer truncate recent replies after 200 messages:** `get_session_messages_native` now passes `order=latest` (matching the HTTP API client and `session.transcript`), so opening or reloading any native local session with more than 200 messages always fetches the latest window rather than only the oldest 200 rows.
- **Hide gateway compaction and steer wrappers using `display_content`:** Stored transcript messages and session title generation now prefer Hermes's `display_content` projection when present, so mid-turn context compaction restatements (`[STILL IN PROGRESS — ...]`), steers, and withheld prompts display the user's own words without model-facing wrapper text while preserving attached images.
- **Deep links to older or cross-host sessions:** Deep links now fall back to direct session lookup when the target session is older than the 100 most recently loaded sessions, widen the in-memory host filter only when needed (without overwriting the saved preference), reveal hidden or filtered sessions in the sidebar, and surface a clear banner when a linked session does not exist.
- **Consistent update confirmation from Settings → About:** Clicking **Update** in **Settings → About** now opens the shared confirmation dialog before applying an update, matching the status bar button, and pressing `Esc` closes the dialog without dismissing Settings underneath.
- **Scheduled job timezone preservation & dialog dismissal:** Scheduled jobs now display and preserve their saved `timezone` when edited (with clearing explicitly resetting to the profile default), and the cron edit dialog supports `Esc` dismissal.
- **Fail-closed approvals auth in `iris-gateway-bridge`:** The bridge approvals route now returns HTTP `503` (`auth_unavailable`) if the gateway adapter lacks `_check_auth`, matching the rest of the bridge modules.

### Removed
- Removed unused legacy external account-switcher Rust and frontend modules while preserving unknown fields in existing `config.json` files.

## [0.3.0] - 2026-12-12

### Added
- **Full native Hermes gateway client for local hosts:** Local Hermes hosts now run end-to-end over one shared multiplexed gateway connection (`/api/ws`) and authenticated loopback `native-http` routes via Hermes's persistent ticket channel (`hermes gateway tickets --serve`) — chat lists, stored transcripts, renames, pins, archives, deletes, forks, model catalogs, skills, metrics, scheduled jobs, provider auth, deploy/restart health checks, and live updates all work with zero `:8642` HTTP API traffic required.
  - **Agents carry on by themselves when background work finishes:** When an agent hands work to a background sub-agent or starts a background process and ends its reply, the gateway starts the next reply automatically as soon as that work finishes — appearing live under a gray notice line (for example **Subagent Task Completed: …** or **Background Process Finished: …**) with nothing sent from your side, even while Iris was closed.
  - **Continue Hermes's own chats without forking:** Sessions started in Hermes's terminal or desktop app on this computer accept messages directly without **Fork & Send**; older HTTP-API (`api_server`) chats remain readable and writable with a subtle **Older chat** badge so they stay visually distinct.
  - **Live push updates, fast cold starts, and mid-flight turn rebuild:** Session and cron changes are pushed by the gateway (`sessions.changed`, `cron.changed`) instead of polled, a lightweight metadata cache (`session-cache.json`) paints chat lists quickly on launch while the shared connection opens, and opening a chat whose turn is already running rebuilds its accumulated text and streams live.
  - **Gateway contract drift warnings & `plugin-rpc-v1` bridge support:** **Settings → Hosts & gateways** displays the shared host connection count, surfaces gateway refusals clearly, and shows a **Gateway contract warning** if the installed Hermes contract drifts from the version Iris was built against. Companion `plugin-rpc-v1` methods were added to `iris-gateway-bridge` (`0.9.0`) for gateway-wide approvals, custom title generation, fallback chains, and account pool edits, with clean native fallbacks when the plugin is not yet synced.
- **Questions from the agent:** When an agent asks a question mid-turn, a card above the message box shows its offered answers, a box for your own reply, and **Skip**. The session row, top bar (**1 Question Waiting**), `Ctrl+Shift+A`, and desktop notifications point to it.
- **Browse beside a chat on Windows:** Open a site in the workspace rail's **Browser** tab and keep its sign-ins separate from your everyday browser. Import sign-ins for selected sites, add your own extensions from a folder or ZIP file, and open their pop-ups from the toolbar. Changing extensions keeps sign-in cookies; clearing browsing data signs you out while leaving extensions installed.
- **A workspace rail for project work:** Read artifacts, browse files, run terminal sessions, review git changes, keep project notes, and connect to a remote browser sandbox without leaving the conversation. Sandboxes can also open automatically when an agent starts using configured tools (**Settings → Sandboxes → Edit → Open when an agent uses these tools**).
- **Iris on the web (`iris-web`):** Run the standalone headless web server and install the responsive web app on a phone or tablet, with pull-to-refresh, automatic reconnect after resuming, and in-app server updates.
- **Per-model reasoning effort levels & a calmer model picker:** Every model offers its own reasoning effort levels (from **Off** through **XHigh** to **Max**, omitting levels a model lacks), the **Effort** row applies with one click, hovering any model shows its own levels, the model button shows the active effort (e.g. **Fable 5.2 · High**), new sessions start on the effort level you last chose, and search is one flat list with `Enter` to pick and disconnected providers folded under **Not connected**.
- **Smarter sidebar & session organization:**
  - Use **Smart Folders** across projects, mark chats read or unread, choose the starting agent, and fork a conversation at a saved message.
  - **All** host pill with remembered host selection, horizontally scrollable host pills and agent chips, host-grouped agent chips in the **All** view, project-first session rows, and **Project order** (**Manual** vs **Most recent first**) with steadier hover/keyboard holding.
  - See message timestamps, work started in other clients, active fallback model notices, context usage, and turn token counts, and reload the open transcript from the session menu.
  - **Lists continue in the composer:** `Shift+Enter` continues numbered, bulleted, and task lists (with automatic renumbering and single-step `Ctrl+Z` undo).

### Changed
- **Strict transport isolation between Native gateway mode and HTTP API (older mode):** Each host uses one authoritative transport mode — either **Native gateway connection (recommended)** or **HTTP API — older mode (:8642)** (for remote hosts or older gateways without native ticket support), never mixed on the same host and never silently falling back to `:8642`. **Settings → Hosts & gateways → Edit → Connection mode** lets you switch a local host explicitly.

### Fixed
- **Hardened native gateway reconnect, restart, update, and sleep/wake recovery:** Invalidates stale ticket channels automatically when a restarted local gateway moves to a new loopback port (for both WebSocket reconnects and `native-http` calls), replaces the 30-second refusal lockout on native-capable hosts with a short 2-second coalesce window for fast recovery after `draining`/`update_paused` cycles, auto-reconnects idle windows and clears stale `ETag` caches on disconnect so push events survive gateway restarts, adds dual-clock (`Instant` + `SystemTime`) sleep/wake detection with an immediate bounded liveness probe, and clears session running state reliably on `message.complete` and session errors.
- Keep session titles stable as replies finish, keep the composer caret visible during list edits, and clear answered approval cards promptly.
- Recover runs after a web connection drops, refresh stale web app windows, and avoid unnecessary gateway restart prompts.
- Restore the frosted background on floating menus in production builds, keep internal worker sessions out of the sidebar, and keep agent filters visible as the session list scrolls.
- **The effort shown is the effort sent:** The displayed reasoning effort now comes from the same record Iris sends with every message, including forks and continued sessions.
- **Project drags & filter edge cases:** Project rows can now be dragged or reordered with `Alt+Up` / `Alt+Down` even when filtered to a host or agent, short drags over expanded projects land cleanly, removing or moving a filtered agent clears the filter, and switching hosts keeps a matching agent selected.

## [0.2.0] - 2026-12-09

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

### Added
- **Automated private-terms guard & Git hooks:** Added `scripts/check_private_terms.py` (hashed local denylist in `.git/private_terms.sha256`, never committed) wired into `.githooks/` (`pre-commit`, `commit-msg`, `pre-push`) to mechanically enforce the product-only repository rule.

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
