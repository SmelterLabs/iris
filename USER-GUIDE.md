# Iris user guide

Iris brings chats and scheduled jobs from your Hermes gateways into one window. A **host** is the address of a gateway. An **agent** is the profile you talk to there. A **project** names a folder. A **session** is one conversation. For example, two agents can work in the same folder without sharing a conversation.

This guide follows the current source. If a control is missing, check the Iris version in **Settings → Updates & about**. A tagged download can predate these features, and some need desktop Iris or an optional gateway extension.

[Quickstart](docs/quickstart.md) · [Connect](#first-conversation) · [Sessions](#sessions-and-projects) · [Chat and jobs](#chat-and-scheduled-jobs) · [Models](#models-and-accounts) · [Workspace](#workspace-rail) · [Shortcuts](#shortcut-reference) · [Updates](#versions-and-updates) · [Web](#using-iris-on-the-web)

## First conversation

Want the short version first? See the [1-page Quickstart](docs/quickstart.md). Want to explore the interface before installing? **[Try the live demo](https://smelterlabs.github.io/iris/)** in your browser — it runs on sample data with no install, gateway, or account required.

1. **Install Iris and make sure Hermes is running.** Iris doesn't install Hermes or supply a model subscription. Get the app for Windows, or the beta for Mac (Apple Silicon) or Linux, from [Releases](https://github.com/SmelterLabs/iris/releases); the [Quickstart](docs/quickstart.md#1-install-iris) has the steps for each, including how to confirm the first start. For a hosted workspace, open your operator's private link instead.
2. **Local Hermes on this computer (recommended):** A new installation starts with **Local Gateway** and **Primary** already configured and connects automatically over Hermes's **Native gateway connection** — no gateway key or `:8642` HTTP API setup is required. If you run an older local Hermes without native ticket support, open **Settings** (`Ctrl+,`) → **Gateways** → **Local Gateway** → **Edit** → **Advanced** → **Connection mode** and switch to **HTTP API — older mode (:8642)**, then enter its gateway key.
3. **Remote Hermes gateway:** Open **Settings** (gear or `Ctrl+,`) → **Gateways** → **Add gateway**. Give it a **Name** and the **Gateway address**, without an agent profile suffix. Enter the address the gateway itself answers on: Iris does not follow redirects, for example from `http://` to `https://`. For a remote gateway, choose **Connection mode**: **Native gateway connection (HTTPS) — recommended** (for modern Hermes gateways with `webapp.enabled: true` on port `9120` or an HTTPS reverse proxy; requires `https://`), or **HTTP API — older mode (:8642)** (for gateways running only the `:8642` HTTP API; existing remote hosts default here for compatibility). Only enter addresses you trust.
4. **Enter the credential and test.** Enter the credential required by the selected mode: **Session token** (from `~/.hermes/webapp/session-token` on the remote host) for **Native gateway connection (HTTPS)**, or **Gateway key** for **HTTP API — older mode (:8642)**. Local gateways using the default **Native gateway connection** authenticate through Hermes directly and do not require a key. **Test connection** checks the selected transport mode without saving: in local **Native** mode it probes Hermes's local ticket handshake (never touching `:8642`); in remote **Native (HTTPS)** mode it runs the full HTTPS socket-ticket, `wss:///api/ws` `runtime.describe`, bridge probe, and `/api/status` handshake (reporting served profiles and bridge status, or advising to enable `webapp.enabled: true` / switch to HTTP API on 404/405); in **HTTP API** mode it checks `/health` and the key (**Healthy** means the test checked the key; **Reachable** alone does not). For a new entry choose **Add gateway**; Iris then offers **Use default profile** (one-click root-profile agent) or **Add named profile** (opening **Settings → Agents** with the new gateway preselected and discovered profiles suggested). When editing, use **Set** or **Replace** for a token/key and **Save gateway** for address, mode, or name changes. Credential changes take effect immediately, even if you cancel the rest of the edit. A stored credential belongs to the address it was entered for: when you change the address, enter the credential for the new one in the same form, because **Save gateway** deletes the old one.
5. **Verify your agents.** Open **Settings → Agents**. For the original local gateway, **Primary** already points at its default profile. For another gateway or profile, choose **Add agent**, select the gateway, give the agent a name and color, and enter the **Hermes profile** if needed. Leave it blank for the root profile. Choose **Add agent** to finish. This connects to an existing profile; it doesn't create one in Hermes.
6. **Send your first message.** Close Settings with **Esc**. Choose **Sessions** and **+ New** (`Ctrl+N`). Confirm the agent, folder and model before sending. Try a short message with **Enter**. If you want work done in a particular folder, ask the agent to confirm its working directory before it changes files.

## Manage connections

Select a host at the top to narrow the workspace. **All** restores the cross-host view. If something is missing, check the agent filter and session search too. A host can be reachable while a profile, model or optional service is unavailable.

- **Unreachable**: check that the gateway is running, the network is available and the address and port are right. **Not a Hermes gateway** means a service answered but the expected health check failed.
- **Reachable, token needed** or **Reachable, token rejected**: edit the host and set the correct token. **Clear → Clear token** removes the stored value; it does not revoke the key at the gateway. An environment-managed token must be changed by the operator. Testing an existing host without entering a new token uses the stored one, but only at the saved address.
- **HTTP 301, 302, 303, 307 or 308**: the address redirects to another one. Edit the host and enter the final address.
- **Reachable, with a problem**: read the status details. Hover over the host for reported issues. A degraded host may still handle chats. Use **Retry** on an offline notice or `Ctrl+R` to refresh hosts and sessions. Neither resends a prompt.
- **Only some tools work**: check the profile and whether the [optional bridge](plugins/iris-gateway-bridge/README.md) is available on that gateway. A local folder picker cannot make a folder on your own computer available to a remote agent.

**Bridge plugin status, installation, and updates.** Each gateway card in **Settings → Gateways** shows whether the optional `iris-gateway-bridge` plugin on that gateway is **current**, **behind**, **not installed**, or **unknown** (when the gateway is offline, still connecting, or rejects the key — never reported as current or behind). Iris compares the plugin each profile reports against the version this Iris build carries; a newer plugin is fine, and running without the plugin stays an allowed choice (optional for chat; recommended for full operations such as folder metadata, account pools, gateway-wide approvals, and sub-agent continuation). On the **Main** update channel, a gateway with the same version number but different plugin code also shows as **behind**. On gateways with named profiles, a gateway is marked **behind** when any profile Iris uses there is behind, naming those agents.

When a gateway shows **not installed**:
- For a **local gateway** when bundled bridge files are available (including packaged desktop installers), an **Install bridge** button copies the bundled plugin files into your Hermes home (`~/.hermes/plugins/iris-gateway-bridge/` and any non-disabled named profiles), enables `iris-gateway-bridge` in `config.yaml` without changing unrelated settings or `delegation.backend`, and restarts the local gateway safely (confirming running background tasks and waiting for live chats to finish before restarting).
- For a **remote gateway** (or an installation without bundled files), Iris shows a collapsible **Install instructions** expander with a copyable command that downloads the official release archive (`iris-gateway-bridge.tar.gz`), verifies its `.sha256` checksum, enables the plugin, and restarts Hermes, plus a **Re-check** button.

When a host is behind and runs bridge plugin `0.14.0` or newer (with a restartable gateway — `0.15.0` or newer for custom systemd system or user units), an **Update** button appears beside its status:

1. Click **Update** to open a confirmation dialog naming the host, the version change (`from → to`), that its gateway will restart, and any running chats or background tasks that an immediate restart would interrupt. Nothing changes until you confirm.
2. By default, the gateway waits up to 24 hours until running chats, scheduled jobs, background delegations, and background tasks finish before restarting; interrupting work immediately is a separate, unchecked option (**Interrupt running work and restart right away**). Once started, the waiting update stays visible in the status bar (and on **Settings → Status** on a phone) as well as on the host card, and the gateway finishes the update on its own even if you close Iris or lose the connection. While waiting for running work, **Cancel update** cancels the pending update before any files are swapped, and **Restart now** (after a second confirmation) interrupts and restarts immediately.
3. Iris never sends code to a gateway: the gateway's own plugin downloads and cryptographically verifies the package over HTTPS directly from the official Iris repository, writes only inside the enabled `iris-gateway-bridge` plugin folders owned and served by that gateway (never touching `config.yaml`, profiles without the plugin, or another gateway's profile folder), restarts under its own supervisor, and checks its own health and plugin load after restarting. If the gateway does not come up healthy, the previous plugin copy is automatically restored (waiting for any work that started after the restart to finish whenever the gateway is answering with a loaded plugin, and restarting immediately only if it is down) and the host card explains what happened in plain words.
4. Gateways running a bridge plugin older than `0.14.0` — as well as gateways on `0.14.0` whose service setup could not update itself (such as non-root systemd system units or custom systemd units) — cannot update themselves yet: Iris shows short manual update steps and the reason instead of an **Update** button. A gateway on `0.14.0` or `0.15.0` bound to a single non-loopback network address still shows **Update**, but an HTTP-triggered update rolls back on its old loopback health check. Update each such gateway once manually to `0.15.1` (or newer) to enable in-app updates going forward. From a phone or browser, only a paired device can start, interrupt, or cancel a gateway bridge update.

For a gateway on the same machine, editing its loopback address reveals **Hermes home**, **Gateway restart command**, **Restart timeout (seconds)** and **Connection mode**. Leave these as they are unless you manage the gateway. Use the data folder for the correct Hermes installation. A custom command runs on the machine hosting Iris. The usual wait is five minutes; the allowed setting is 30 to 3,600 seconds.

To change an agent's gateway, profile, default project, name or color, open **Settings → Agents**, choose the agent, and open its **Details** tab (**Save agent**). Pick a palette color or a custom one. Each gateway/profile pair can appear only once. Type the remote profile name if there are no suggestions. Removing an agent from Iris leaves its conversations on Hermes. Removing a gateway clears its unshared stored key and requires moving or removing its agents. Moving the entry does not transfer any transcripts. Do not remove a gateway merely to fix its key.

**How Iris connects to local and remote native gateways.** By default, Iris opens one shared **Native gateway connection** per local host at startup — the same connection Hermes's own apps use — and shares it across every agent on that host for turns, session lists, history, models, skills, scheduled jobs, metrics, health checks, and live updates without using the HTTP API port `:8642`. Remote gateways with Hermes's unified HTTPS webapp listener enabled (`webapp.enabled: true`, default port `9120` or behind an HTTPS reverse proxy) get the exact same native parity when configured with **Connection mode → Native gateway connection (HTTPS)** and their session token (`~/.hermes/webapp/session-token`): live push updates, `Ctrl+K` message search, live sub-agent inspection and steering, mid-turn clarify questions, live context compaction progress, automatic continuation when background work finishes, and full job run history over one shared `wss:///api/ws` connection. (Live voice calls remain local-only for now, and local-only OS controls such as local restart, Hermes home, file-manager reveal, and local terminals remain restricted to gateways on this computer.) Older chats created over the HTTP API still open and accept messages as before, and show a subtle **Older chat** tag so you can tell them apart from native sessions. Both local and remote native gateway cards in **Settings → Gateways** show the shared status (for example **Native connection: connected (1 shared connection for 6 agents)**, **connecting…**, **refused by gateway**, or **unavailable**, with an **HTTPS native** badge on remote native cards). If the installed Hermes gateway contract differs from the version Iris was built against, the card also shows a **Gateway contract warning** naming what changed. Iris never falls back silently to `:8642` on a native gateway and refuses plain `http://` for remote native credentials: if a gateway does not support native connections (or `webapp.enabled: true` is off on a remote host), switch its **Connection mode** to **HTTP API — older mode (:8642)** explicitly (under **Edit → Advanced** for local hosts, or directly under **Edit** for remote hosts). A message sent while the native connection is still starting simply waits for it. **Hermes home**, **Gateway restart command**, and **Restart timeout** sit under **Edit → Advanced** for local gateways only.

Desktop Iris keeps saved gateway keys in the system credential store, including when you connect from a phone or browser. **A standalone `iris-web` server is different:** it stores saved keys in an unencrypted `secrets.json` file (`0600` on Unix), even if Settings mentions the system credential store. Both also support `env:VAR_NAME` references. Use only a trusted private server. Never paste tokens into chat.

## Sessions and projects

Every conversation with an agent is a session. The session sidebar on the left lists the sessions of all your agents on all your hosts, grouped and ordered the way you choose. Projects are names for folders: sessions that work in a project's folder are listed under it.

### The session sidebar

Sidebar search filters the loaded rows. Use `Ctrl+K` to search messages beyond the loaded list on native gateways, or open a saved session link directly.

From top to bottom:

1. **Search sessions** with **+ New** beside it.
2. **Agent chips.** Click an agent to show only its sessions; click it again or **All** to show every agent. When an agent has unread sessions, a subtle green count badge appears on the right side of its chip so you can spot activity on other agents without switching filters (sessions held in a Smart Folder count on the folder instead). Drag a chip to [put the agents in the order you want](#arranging-the-agent-chips).
3. If an agent's host cannot be reached, a banner such as **1 offline (Alpha)**. Its last known sessions stay in the list, and the sessions of the other agents load and update without waiting for it. **Retry** tries again; it shows a spinner and **Retrying…** until the attempt is over.
4. **Pinned.** Pinned sessions are listed here and leave their group below. Shift-click a session to pin or unpin it.
5. **Sessions**, titled **Projects** when grouped by project. Hover the header for **+** (a new session, or the **New project** dialog when grouped by project) and the filter button that opens the view menu.
6. **Smart Folders**, once you have created one.

Internal tool calls and delegated workers never appear as separate conversations, even when bot and cron sessions are shown. Their records are not deleted.

For each agent, the sidebar loads up to 500 active sessions and 100 archived sessions on a native connection (local or remote HTTPS), or one page of up to 100 sessions over the older HTTP API. Archived sessions stay hidden until you turn on **Archived**. Older conversations remain on the gateway.

### Choosing a host and an agent

The host pills in the top bar, after the **Sessions** and **Schedules** tabs and under the small **Hosts** label, decide whose sessions the sidebar shows. They stand apart from **Accounts** and Settings at the right end of the bar; in a narrow window the label goes first and the pills stay. On a phone the host pills and **Accounts** are at the foot of the session drawer instead (see [On a phone](#on-a-phone)). **All**, the first pill, shows every host. Click a host to show only that host: the agent you had selected stays selected if it is on that host, otherwise the host's first agent is selected. Click the selected host again, or **All**, to return to every host. Iris remembers the selected host across restarts and starts on **All** if that host has been removed.

- With **All** selected and several hosts, the agent chips are grouped by host, with the host's name in front of each group. Hover a chip to see its host.
- When the chips or the host pills do not fit, the row scrolls sideways: turn the mouse wheel over it, click the small arrow at an edge, or drag the slim scrollbar that appears on hover. The selected chip is always brought into view.
- If the agent you are filtering by is removed, or moved to another host, the filter is cleared instead of leaving an empty list.
- **Open the sidebar on** (**Settings → Sidebar**) chooses the chip Iris opens on. Without it, Iris opens on **All**. Clicking chips during the day does not change it.

### Arranging the agent chips

Drag an agent chip sideways and drop it before or after another chip. A coloured line shows where it will land, and the row scrolls when you drag near its edge. Press `Esc` to cancel. A plain click still filters and a right-click still opens the chip's menu. Iris remembers the order across restarts.

- **Within a host.** A chip moves among the chips of its own host. With **All** selected and several hosts, that is the chip's host group: the groups stay in the order of the host pills, and a chip cannot be dropped into another host's group. With one host selected, or only one host configured, it is the whole row.
- **One order for every view.** A host's chips are in the same order whether you look at **All** or at that host alone. Moving chips while one host is selected leaves the chips of the other hosts exactly where they were.
- **Without a mouse.** Focus a chip and press `Alt+Left` or `Alt+Right`, or right-click it (`Shift+F10`) and choose **Move left** or **Move right**. On a touch screen a swipe scrolls the row, so use the menu.
- **New and removed agents.** An agent added later appears after the chips you have arranged, in the order of **Settings → Agents**. A removed agent is forgotten.
- **Reset agent order** in a chip's menu returns every chip to the order of **Settings → Agents**.

The order of the chips also decides which agent a host selects first when you click its pill.

### Searching and filtering

Type in **Search sessions…** to replace the list with one flat **Results** list. Search looks at session names, the first-message preview, agent and project names, the git branch, the model and the folder path. It does not look inside messages (click **Search messages for “…”** under the results for that), and it respects the host, the agent chip and the view menu's filters. Press `Esc` in the box or click **×** to clear it.

Press `Ctrl+K` to search everything, on all your hosts. One box opens over the window and finds:

- **Words inside messages**, also in chats too old for the sidebar. Each result shows the line, the chat, who wrote it and how old it is. Opening it goes to that message and marks the words for a moment. In a very long chat this can take a few seconds.
- **Chats** by name, **actions** such as starting a session, and **settings**.

`↓` and `↑` move through the results, `Enter` opens one and `Esc` closes the box. A host whose messages could not be searched is named at the bottom with the reason: it was offline, or its connection or version of Hermes has no message search.

The view menu's **Filters** show **Archived** sessions and **Bot and cron sessions**, both hidden by default. Search text, the agent chip and these two filters are reset when Iris restarts.

### Grouping and ordering

Open the view menu with the filter button in the **Sessions** header. Choices apply at once and the menu stays open. With the keyboard: `Enter` opens it, the arrow keys move, `→` and `←` open and close **Grouping** and **Ordering**, `Esc` closes.

- **Grouping**
  - **Updated** (default): the most recent run of sessions first without a caption, then **Earlier today**, **Yesterday**, **Earlier this week**, **Last week**, **Earlier this month** and one caption per earlier month.
  - **Project:** one row per project with its three most recent sessions, plus every other one that is unread, waiting for your approval or answer, or failed. The session you have open stays listed too. **Show all N sessions** lists the rest and **Show fewer** folds them again. Configured projects appear even before they have a session. With an agent chip selected, projects without a session of that agent go into a collapsed **N other projects** list at the bottom, where you can still start a session. Sessions without a project are under **Unassigned**, always last.
  - **Status:** **Working** (running or waiting for approval), **Failed**, **Unread**, **Done**. Empty groups are left out.
  - **Agent:** one row per agent with the same preview.
  - **None:** one plain list.
- **Ordering:** **Updated**, **Created**, **Status** (waiting for approval, working, failed, unread, read, archived), **Name**, **Project** or **Agent**, plus **Order** (**Newest first** / **Oldest first**, or **A to Z** / **Z to A** for Name, Project and Agent). Ordering applies inside each group. **Project order** (**Settings → Sidebar**) lets you choose **As I arranged them** (preserving drag-and-drop / Move up & Move down order) or **Most recent first**.
- **Compact rows** shows one line per session. Smart Folder rows keep their second line.
- **Reset to defaults** appears when anything differs from the starting view.
- **Collapse all** / **Expand all** and **Refresh all hosts**.

**Settings → Sidebar** has the same grouping, ordering, direction and project order choices.

Click the **Pinned** or **Sessions** header, a project or agent row, or a date or status caption to collapse it. Collapsed groups are remembered separately for each grouping and survive a restart. When a collapsed group holds an unread session, its header shows a small green dot. A collapsed project or agent also shows the amber diamond when a session inside is waiting for you or has failed.

### Arranging projects

With **Grouping** set to **Project**, the view menu's **Project order** decides how project rows are arranged:

- **Manual:** the order you arranged. It never changes on its own. Projects you have not placed yet come after the ones you have.
- **Most recent first:** the project with the most recently updated session is on top. It reads **By name** while ordering by **Name** or **Project**.
- Switching to **Most recent first** keeps your manual order, and switching back restores it exactly. The first time you choose **Manual**, it starts from the order on screen.

To move a project, press on its row, move a little, and drop it where the line shows; a drop anywhere on another project, its sessions included, counts. The list scrolls near its edges and `Esc` cancels. With the keyboard, focus a project row and press `Alt+↑` or `Alt+↓`; a screen reader announces the new position. Moving works with a host or agent selected too, and hidden projects keep their place. While searching there are no project rows to move. Moving a project in **Most recent first** switches to **Manual** and shows **Project order is now Manual** at the bottom of the sidebar.

In **Most recent first**, project rows do not move while the pointer is over the sidebar, while you move through it with the keyboard, or during a drag. The new order is applied when you move away, with a brief slide (none when your system reduces motion). Sessions inside a project still update at once.

### Smart Folders

A Smart Folder collects sessions whose name starts with the same text, across projects and agents, for example recurring checks you want out of a project's preview.

1. Open **Settings → Sidebar → Smart Folders** and choose **Add folder**.
2. Enter a **Folder name** and **Session title starts with**, for example `[Nightly]`. Both are required. Capitalization and surrounding spaces are ignored; brackets are literal, so `[nightly] Links` matches and `Discuss [Nightly] results` does not.
3. Leave **Also show in regular sessions** off to keep matching sessions out of the regular list, its counts, unread dots, the agent chips' unread counts and project order. Turn it on to show them in both places. Choose **Save**.

The folder appears under **Smart Folders** below the regular list. Its count follows your host, agent, archive and bot filters, also while it is closed, and a closed folder says how many of its sessions need approval. When some of its sessions are unread, a green count beside the folder's session count says how many, whether the folder is open or closed. Click the folder name or press `Enter` to open or close it; Iris remembers your choice.

- Each row shows the session's project and agent. Open it to read, reply or approve as usual.
- A pinned session stays in **Pinned** until you unpin it.
- A session can be in several folders. It stays out of the regular list if any matching folder keeps it separate.
- Search still finds every session once.
- A session joins its folder once its name matches, so a new session moves in when it is named.
- **Edit** changes a rule and **Remove** drops it. Sessions and projects are never changed by a rule.

### Status symbols

The symbol in front of a session's name says what it is doing. Its colour belongs to the state, never to the agent. Hover a row to read the state in words.

| Symbol | Meaning |
|---|---|
| Amber diamond, blinking | **Waiting for approval**, or **Waiting for your answer** when the agent asked you a question. The only symbol that blinks. |
| Red X | **Failed** or **Connection lost**. The tooltip says which. |
| Dim blue dashed ring, slowly turning | **Queued.** |
| Blue brain, pulsing | **Thinking.** |
| Blue wrench, cranking | **Using a tool**, for example **Using terminal**. |
| Blue pencil | **Writing** the reply. |
| Green speech bubble, name in bold | **Unread.** |
| No symbol | **Read.** |
| Archive box | **Archived.** |

When more than one applies, the one higher in the table is shown. While a session is thinking, using a tool or writing, a soft band of light moves across its name. With reduced motion switched on in your system, symbols hold still and the band is off; shapes and colours still tell the states apart.

The thinking, tool and writing symbols follow replies this Iris window is receiving. A session busy elsewhere shows **Thinking** until it is done (see [Sessions started in other apps](#sessions-started-in-other-apps)). Approvals for replies Iris is not receiving itself are counted in the top bar and in Smart Folders, but a regular sidebar row shows the amber diamond only for replies this window is receiving. Such a session still stays listed, and its closed project or agent heading shows the diamond.

**Session rows.** The first line has the status symbol, the name and the time since the last activity. The second line (in comfortable density) shows a folder icon with the project, **(inferred)** when the folder was not recorded, the git branch, the agent in its colour, and the model on the right. Under a project or agent header that part is left out. Hover or focus a row to reveal **Session actions** in place of the time.

### Unread sessions

A session turns unread when new messages arrive while you are not looking at it: it finished in the background, finished while Iris was not the focused window, or something was added from another app. Opening it marks it read. A session that is still working is not unread on its own account.

- Unread is kept on this computer only.
- The first time Iris sees a session (first launch, a new host or agent) it counts as read.
- Renaming, pinning or archiving does not make a session unread.
- **Mark as unread** in the session menu flags a session to come back to; on an unread session the item reads **Mark as read**. A session you mark stays unread until you open it, also across restarts. If you mark the session you are in, it stays unread until you open it again after visiting another session. A new session that has not sent its first message cannot be marked.
- Each agent chip at the top of the sidebar shows a compact green unread count (capped at `99+`) while that agent has unread sessions, following the **Archived** and **Bot and cron sessions** filters and staying visible while you are filtered to another agent or searching. Sessions a [Smart Folder](#smart-folders) keeps out of the regular list are not counted on the chip; the folder shows its own unread count instead. Pinned sessions, and sessions in folders set to **Also show in regular sessions**, still count.

### Session actions

Right-click a session, or use **Session actions** at the end of its row:

- **Pin** / **Unpin** (or Shift-click the row).
- **Mark as unread** / **Mark as read**.
- **Rename:** type the name, then `Enter` or click away to save, `Esc` to cancel.
- **Reload transcript** (only for the open session): loads messages saved elsewhere and keeps your draft and reading position. If it fails, choose **Retry** above the conversation.
- **Regenerate title:** asks for a new name from the conversation so far. Not available while **Naming…** shows, or when the agent's gateway lacks the `iris-gateway-bridge` plugin.
- **Fork session:** a copy of the conversation to continue separately. The copy is selected.
- **Copy session link:** copies an `iris://session/…` address that [opens this session in Iris](#opening-a-session-from-a-link).
- **Archive** / **Unarchive.**
- **Delete:** asks first, then removes the session from its agent. This cannot be undone.

A new session that has not sent its first message offers only **Pin**, **Rename** and **Delete**.

### Starting a new session

**+ New**, `Ctrl+N`, the **+** on a project or agent row, and `/new` in a chat open a blank chat at once with the cursor in the message box. There is no dialog. The box is larger and sits in the middle of the chat, as wide as your **Chat width**; with your first message it moves to its normal place at the bottom.

- **Project:** the project whose **+** you clicked. With **+ New** or `Ctrl+N`, the project of the session you have open (a subfolder counts as its project), unless the agent chip selected in the sidebar is a different agent than that session's. Otherwise **Start in project** from **Settings → Chat**, or the agent's default folder, or **No folder**.
- **Agent, for a project:** the project's **Default agent** (**Settings → Projects**); else the one agent whose default project it is; else the agent of the most recent session in the project; else **Start with agent** from **Settings → Chat**. A selected agent chip never decides a project's agent.
- **Agent, without a project:** the selected agent chip, else the saved default agent. `/new` keeps the chat's agent and project.
- **No pile of empty sessions:** asking for a new session while you sit in an untouched one for the same project puts the cursor back in it.

To change the starting choices, go to **Settings → Chat** under **New sessions**. **Start with agent** joins gateway and agent into one list: **Same as the open session**, or each gateway's **First agent** choice and individual agents. **Start in project** picks the default folder. **Open the sidebar on** is a separate preference under **Settings → Sidebar**. Always check the choices beside the message box before the first send.

### Agent, folder and model before the first message

Under the message box, next to the **+** (Attach) button, three buttons show the new session's agent, folder and model. Click one, or press `Tab` from the message box and then `Enter`. In an open list, `↑`/`↓` or `Tab` move, `Enter` picks, `Esc` closes, and the cursor returns to the message box.

- **Agent:** every agent, listed under its host. A folder you did not choose yourself follows the new agent's default folder; a folder you chose stays.
- **Folder:** **Agent default** (or **No folder** when the agent has none), your projects, up to five **Recent folders** from your latest sessions on that host, and **Another folder** with the same folder chooser used everywhere. A folder you browse to is checked first and used only if it exists.
- **Model:** see the model picker. A model you pick is never replaced.

Sending the first message creates the session with what is shown. **After that, the agent and folder are fixed**, shown as plain labels with a small lock on the folder; rest the pointer on one to read why. Start a new session to work elsewhere or with another agent. The model can still be changed.

### Saved requests and ideas

Under the message box of a new chat you find your saved requests and three ideas. **A click only puts the text in the box; nothing is sent until you send it.** Text you typed yourself stays, and the request is added below it; another click swaps the request.

- **Save a request:** in the desktop app, right-click a message you sent (on a phone or tablet, tap **⋮** under it), select **Save request**, then **this project only** or **Every project**. Iris asks each time. Only the text is saved, up to 20,000 characters, without attachments. The **Saved** row appears once there is something in it. In a browser on a computer the message keeps the browser's own menu, so save requests in the desktop app or on a phone; they show up everywhere.
- **Rename, reorder or remove:** open the **⋮** menu on a saved request. A new name changes only the label, not the text. Removing asks first.
- **Ideas:** **Hide** turns them off. To see them again, turn on **Show ideas** under **Settings → Chat**. When no project or folder is selected, the first idea switches from exploring a folder to planning a task or answering a question.

### When Iris opens

Iris opens on a new chat, ready to type. If your active gateway is not ready yet — Hermes is missing on this computer, the local or remote gateway is stopped or unreachable, or no model provider is signed in — a collapsible **Before you chat** checklist appears under the message box with one-click fixes (**Hermes install docs** and **Add a remote gateway instead**, **Start gateway**, **Older Hermes? Switch to HTTP API (:8642)** when native tickets are unsupported, **Open Providers & accounts**, and an optional **Install bridge** step when connected without the plugin). When everything is healthy, nothing appears. When the model picker has no signed-in providers yet, it also offers **Set up a provider** to jump straight to **Settings → Providers & accounts**.

When something waits for you or has failed, [the waiting list](#the-waiting-list) is under the message box in place of the saved requests and ideas; select **+ New** to see those. The chat gets its row in the sidebar once you type something.

### Empty new sessions

Until its first message is sent, a new session exists only in Iris.

- **Leaving an empty new session removes it**, without a prompt: selecting another session, starting another new one, opening Settings or Schedules, or closing Iris.
- Text in the message box, attachments or a pin keep it, also across restarts. Spaces and line breaks do not count, and neither do the agent, folder, model or a name.
- Until the first message a new session shows **0 msgs** in the status bar and has no **Reload transcript**, **Fork** or **Archive**. If the first message cannot be sent, the text returns to the message box and Iris tries to clean up the empty session.
- Empty sessions left by earlier versions (unnamed, no messages, not pinned or archived) are removed once per agent when Iris starts, only after their history was loaded and found empty. If the host cannot be reached they are checked again at the next launch. This examines the loaded session list, not every chat on the gateway; Iris also retries cleanup of empty chats left by failed first sends.

### Sessions started in other apps

- **Work started elsewhere shows up by itself.** When another app or another agent's message starts a reply in a session, the session shows **Thinking** within a few seconds, and the list is read again when it ends, so the session turns unread. Iris checks for running sessions while the window is visible and refreshes the list when a turn ends. Native gateways report live sessions directly without the bridge. The older HTTP API needs the `iris-gateway-bridge` plugin and covers only turns routed through its API server. Press `Ctrl+R` or choose **Refresh all hosts** to refresh manually.
- **Hermes's own chats on this computer** (started in its terminal or desktop app) can be continued from Iris as they are, when Iris reaches that gateway over its session connection (see [Manage connections](#manage-connections)). A reply the gateway starts by itself in the session you have open appears live.
- **Sessions from other surfaces.** A session started in a messaging app, or one of Hermes's own chats on a gateway Iris reaches only over the HTTP API, cannot take new messages from Iris directly. Its message box says where it came from, and the send button reads **Fork & Send**: sending copies the session with its full history into a new session and continues there. The original stays as it was.

### Adding a project

With the sidebar grouped by project, hover the **Projects** header and click **+** to open **New project**. **Settings → Projects → Add project** has the same folder control.

1. **Choose folder.** For a host on this computer your system's folder dialog opens. For a host on another computer Iris opens its own folder browser: click a folder to open it, use the path at the top, the up arrow, **Home** or the drive and root buttons, **Show hidden folders** if needed, then **Select this folder**. With several hosts, **Folder is on** chooses where to look; it is not saved with the project.
2. **Display name.** Filled in from the folder's name; a name you type is kept if you pick another folder.
3. **Add project.** Available once the folder is checked. The project appears in the sidebar at once, selected and scrolled into view.

Under the folder Iris says **Folder found** (with the git branch, **Inside a git repository** or **Not a git repository**), that the folder does not exist, is a file or cannot be opened, that it **is already the project "…"** with a **Go to …** button, or **Not checked** when the host could not be asked (the path is then saved as typed).

- **Drag a folder** from your file manager onto the **Projects** list or onto the open dialog. This works for hosts on this computer only.
- **Enter path manually** is always available under the folder: type the full path and press `Enter` or **Use path**.
- **Folders on a network share (Windows):** choose the share itself or a mapped drive. Iris does not follow a link that leads to another computer, and says so.
- A host on another computer can be browsed only when the `iris-gateway-bridge` plugin is installed there; otherwise Iris says so and shows a path field, and **Check again** retries after you install it.

Iris remembers where you last chose a folder on each gateway. To change a project, open **Settings → Projects** (use **Filter projects** to narrow long lists by name, folder, or default agent), click the project row to open its form, change the name, folder or **Default agent**, then choose **Save**. Changing the folder also updates agents that use it as their default; it does not move files. **Remove project** lets you clear or reassign those agents’ default project. Your folder stays on disk.

### Removing and restoring a project

Right-click any project heading in the sidebar and choose **Remove project**, or **Remove from sidebar** for a heading that is only a folder name. After you confirm, the heading and its sessions leave the project list and stay out, also after a restart and when there is new activity. Nothing is deleted or archived. **Unassigned** cannot be removed.

- **Where the sessions are:** search, **Pinned**, Smart Folders and the other groupings still show them. If one waits for your approval or answer, the pill in the top bar counts it as always; click the pill to open it.
- **Restore:** open **Settings → Projects → Hidden projects** and choose **Restore**. The list appears only while something is hidden. A project you had set up returns under its name and folder; choose its default agent again if it had one.
- **It also comes back** when you add its folder as a project, or send the first message of a new session you start in that folder from Iris.
- **Folders with the same name:** hiding applies to the folders listed under the heading, each on its own host. The confirmation names them when there are several. Another folder of the same name that turns up later gets its own heading.
- **Sessions without a recorded folder** that were listed under a removed project because it was their agent's default project move to **Unassigned**, or to the project you reassign the agent to.

### Project folders, inferred and Unassigned

- Sessions are listed under the project whose folder they work in.
- **(inferred)** means no folder was recorded for the session, so Iris used the agent's default folder; or that the folder you chose is remembered only on this computer because the gateway does not store it. Installing `iris-gateway-bridge` lets the gateway store the folder itself.
- **Unassigned** means no folder was recorded and the agent has no default folder.
- A folder that is not a configured project is listed under its own folder name. Two such folders with the same name share one row.

### Session names

A few seconds after the first message, a model on the agent's gateway writes a short name for the session, in the language you wrote in. Iris never contacts a model provider itself; each name costs a small number of tokens.

- While the name is written, the row and chat header show **Naming…**. Your message is not delayed.
- A session is named once. A late reply never replaces a name you have seen.
- To name it yourself, use **Rename** or type `/title Your title`. Iris also picks up renames the gateway marks as made by a person.
- To ask for another name, wait for **Naming…** to end, then choose **Regenerate title**. If it fails, the old name stays.
- If naming fails or times out, the start of your first message becomes the name on this computer, and stays through refreshes and restarts.
- Older sessions without a name get one when you open them or scroll them into view.
- The message count and last-activity time follow a running reply.
- **Name sessions for me** and **Model that writes the names** are in **Settings → Chat**. When **Name sessions for me** is on, Iris generates a short title from your first message; a name you type yourself is never replaced. Regenerate title and the naming model need the `iris-gateway-bridge` plugin; without it Iris still shows the gateway's own name.

### Opening a session from a link

A link such as `iris://session/<session-id>` opens Iris and jumps straight to that session, whether Iris is closed or already running (the running window comes to the front). A link can also name the agent, host and profile, for example `iris://session/<session-id>?agent=<agent-id>&host=<host-id>`, which helps when two agents have a session with the same id.

- Opening a link widens the visible host filter only when the target session belongs to another host (without overwriting your saved host preference) and clears any conflicting sidebar agent filter or search so the session is visible.
- If the session is outside the loaded list in the sidebar, Iris fetches it directly from the gateway. If it cannot be found on any configured agent, Iris shows an error banner instead of failing silently.
- On Windows, Iris registers itself for `iris://` links each time it starts. Links do not open in the browser version of Iris.

### Resizing and hiding the sidebar

Drag the sidebar's right edge to resize it between 240 and 560 pixels; in a narrow window the limit is lower so the chat keeps room. Double-click the edge to reset. With the edge focused, `←` and `→` resize, `Home` and `End` jump to the narrowest and widest, and `Enter` resets. The button at the left of the top bar, or `Ctrl+B`, hides and shows the sidebar. Width and hidden state are remembered.

In a phone-sized window (narrower than 768 pixels, or shorter than 500, which is a phone on its side) the sidebar slides over the chat instead. Choosing or starting a session, or tapping outside it, closes it. On a touch screen, pull the list down from the top to refresh it, and each row shows its **⋮** actions button and each heading its **+** without pointing at them.

## Chat and scheduled jobs

### Sending a message

Type in the message box at the bottom of the chat (in the middle of a new one) and press `Enter` (or click **Send**, the round arrow button). `Shift+Enter` starts a new line without sending.

- **While it is on its way** your message appears at once with the status **Sending**. If the gateway refuses it, your text and attachments come back into the box with the reason above it.
- **A brand-new session** is created on the gateway with its first message. Until then you can still change its agent and folder beside the message box. Sidebar **+ New**, `Ctrl+N`, `Ctrl+K` New Session, and the phone **+** button all resolve the same target agent (respecting your active agent chip and project defaults), and new chats show the resolved target (`host › agent` when several hosts are configured) beside **Send**. On an HTTP host without gateway confirmation, the folder shows a dashed **Requested (not confirmed)** badge instead of a verified lock icon.
- **Unsent drafts survive reloads:** typed text in an existing chat is saved locally on your device as you type, restored into the message box if the page reloads or a mobile tab is evicted (never sent automatically), and cleared as soon as you send or empty it. Queued **Send when done** messages stay separate from unsent drafts. If a local draft or session-state write fails, Iris shows a dismissible warning banner with **Retry**.
- **Sessions started somewhere else** (for example in a messaging app) cannot be written to directly, except Hermes's own chats on a native connection (local or remote HTTPS). Iris shows a note above the box, the button reads **Fork & Send**, and sending makes a copy of the session with its full history and continues there.
- **The message box** starts at two lines (three in a new chat) and grows upward automatically as you add lines or paste multi-line text, up to a taller ceiling that still leaves room for the header and transcript, then scrolls smoothly inside the box to keep the line you are editing in view. Drag its top edge up or down to set a taller minimum height (content taller than your dragged height still grows automatically, and deleting or sending shrinks back to that height); double-click the top edge or drag it back down to the default height to return to automatic sizing.
- **Drafts stay with their session.** Switch to another session and back, and what you typed and attached is still there.
- **The header** above the chat shows the session's name (in italics while it is being named), a star if pinned, a **Streaming** or **Needs Approval** badge while the agent works (a pulsing dot on a phone), the agent, host, project folder (marked *inferred* when guessed) and git branch. To copy a chat, use **Fork session** in the sidebar or `/fork`. See the status bar for message count and the sidebar for recent activity.

### Message actions: Copy, Usage pill, and Fork from here

A reply starts with the agent's name and the time, with a **Copy** button at its top right. Under your own message are its time and **Copy**. Either button copies the message text and briefly says **Copied**; both stay when timestamps are hidden. Assistant replies with reported token counts also display an optional compact **Usage** pill (for example `Usage 77.4k tok`); click it to open the **Context & Usage** drill-down in the workspace rail, or toggle it with **Token count on replies** in **Settings → Chat**.

To branch from an earlier message, right-click a saved message or reply and choose **Fork from here** to open a separate chat that ends with that bubble.

The original conversation and its draft stay in place. The new chat keeps the agent, project and model choice. It includes earlier history beyond the visible page and completed tool exchanges. If a reply introduced a tool request, the copy stops at the reply text before that request. Iris waits for you to send the next message and never runs the copied tools.

On a native connection (local or remote HTTPS) this works without anything else. With **HTTP API (older mode)**, it requires a compatible **Iris gateway bridge**. Wait for any active turn to finish. If the transcript changed, use **Reload transcript** in the open session’s menu and choose the message again. Iris explains when it cannot copy a precise history, including chats split across multiple stored sessions. To fork the entire chat, use `/fork` or **Fork session** in the sidebar menu.

### Lists continue by themselves

When you press `Shift+Enter` in a list item, the new line starts with the next marker.

- **Numbered and lettered lists:** a line starting with a number (`1. ` or `3) `) or a single letter (`a. ` or `A) `) and a space is followed by the next number or letter with the same case and punctuation. After `z` comes `aa`, then `ab` (and `AA`, `AB` for uppercase); a two-letter marker continues only when it carries on a lettered list directly above, so ordinary words such as `ok. ` or `No) ` never start a list. Items further down at the same indentation, case and punctuation that carried on the sequence move on too, up to the first blank line, other text, or a marker that was not next in sequence.
- **Bulleted lists:** `- `, `* ` or `+ ` is repeated. A task item (`- [ ] ` or `- [x] `) is followed by an unchecked `- [ ] `.
- **Indentation** is kept, so nested lists continue at their own level.
- **Ending a list:** press `Shift+Enter` on an item that is still empty. The marker is removed.
- **In the middle of an item:** the text after the cursor moves to the new item. Selected text is replaced.
- **Code blocks:** between ` ``` ` lines, `Shift+Enter` inserts a plain new line.
- **Undo:** `Ctrl+Z` takes back the new item, including any renumbering, in one step.
- `Enter` still sends; it never adds a list marker.

### Commands and skills with /

Type `/` at the start of the message box to open **Commands & Agent Skills**: Iris's own commands and the skills installed on the session's agent, filtered as you type.

| Command | What it does |
|---|---|
| `/new` | Starts a new session with the same agent and project |
| `/model` | Opens the model picker beside the message box |
| `/fork` | Copies this session into a new one |
| `/stop` | Stops the turn the agent is working on |
| `/title <name>` | Renames the session |

- `Up` / `Down` move, `Tab` or `Enter` chooses the highlighted item (running `/new`, `/model`, `/fork`, or `/stop` immediately, or inserting `/title ` or a skill), and `Esc` closes the list and clears what you typed.
- `/new`, `/model`, `/fork` and `/stop` run as soon as you pick them. `/title` puts `/title ` in the box for you to type the name.
- Picking a skill puts `/skill-name ` in the box; add your request and send it. The agent runs the skill.
- Gateway commands that Iris does not intercept (for example Hermes built-in commands that return usage text, status output, or command errors without running a model turn) show their reply once in the originating chat and stay visible across transcript reloads and session switches.
- The list is not shown while the agent is working, but `/stop` and `Enter` still stop the turn.
- A command typed together with attachments is sent to the agent as text, as is a bare `/title` submitted without choosing a palette item.

### Attachments

The **+** button at the left of the controls under the message box (tooltip **Attach**, `Ctrl+U`) opens a menu:

| Entry | What it does |
|---|---|
| **Upload files** | Opens the system file dialog. Choose one or more files of any kind. |
| **Upload photos or images** | The same dialog, showing images only. |
| **Add folder or files from the project** | Opens a search over the session's project folder. Choose files and folders; the agent is pointed at them by path and nothing is copied. |
| **Paste from clipboard** (`Ctrl+V`) | Attaches copied files or a copied picture. Clipboard text longer than about 3000 characters becomes a text attachment; shorter text goes into the message. |
| **Take a screenshot** (`Ctrl+Shift+S`) | Lists your screens and open windows. Iris hides itself while the picture is taken and comes back with the screenshot attached. |
| **Reference an item with @** | Types `@` for you and opens the list of project files. Pick one to insert a reference such as `@file:src/main.ts`. You can also just type `@`. |
| **Attach a web page** | Asks for the address of a page. The agent's gateway reads the page and gives its text to the agent together with your message. |
| **Recent files** | The files you attached lately, to attach again with one click. |

- **Keyboard:** `Ctrl+U` opens the menu from anywhere in a session. `↑`/`↓`, `Home` and `End` move, `Enter` chooses, `Esc` closes. In the project search, `↑`/`↓` move, `Enter` chooses an item and `Ctrl+Enter` attaches what is chosen. In the `@` list, `↑`/`↓` move, `Tab` or `Enter` inserts, `Esc` closes.
- **Drag and drop:** drop files anywhere on the chat; a frame reads **Drop to attach to this message**. Dropping on the **Projects** heading of the sidebar starts a new project instead.
- **Chips:** each attachment appears above the message box with a thumbnail or icon, its name and size. Click a chip to preview it, or **×** to remove it. **Attaching…** shows while files are being prepared.
- **`@` references after sending:** Iris looks the file up in the session's project folder and tells the agent its full path. In your sent message the reference reads `@src/main.ts`, with the file listed under the message. A name that would itself be a reference, such as `diff.txt`, is shown without the `@`.
- **Limits:** up to 20 attachments per message, of which up to 10 pictures and 5 web pages. Large pictures are made smaller so the message fits what the gateway accepts; if they still do not fit, Iris says so before sending. The same file cannot be attached twice. Pasted text over 8 MB must be attached as a file.
- **Models that cannot see pictures:** when the gateway knows the session's model does not accept pictures, a note above the chips says so. Hermes then describes the pictures to the model in text.
- **`@` references inside an attached file:** text such as `@url:…`, `@file:…` or `@diff` in a file you attach is not carried out by the gateway. Iris sends it with a full-width `＠` and tells the agent that this stands for `@`; your file is not changed.
- **After sending:** pictures appear in your message as thumbnails (click to see them larger) and files as small labels (click a text file to read it again). Pictures sent from another computer or app may show as a label instead of a thumbnail.

| Attachment | Agent on this computer | Agent on another computer |
|---|---|---|
| Pictures | Sent with the message | Sent with the message |
| Text and code files up to 256 KB | Sent with the message | Sent with the message |
| Any other file | The agent opens it where it is | Uploaded to that host first; the chip shows the progress. Needs the Iris bridge plugin there |
| Project files, folders and `@` references | By path | By path. Needs the Iris bridge plugin there; without it these entries are not in the menu |
| Web pages | Read by the gateway | Read by the gateway |

- **Uploads:** while a file uploads its chip shows progress and **Send** waits. A failed upload turns the chip red with the reason; choose **Retry** or remove it.
- **Without the plugin on another computer:** pictures, text files, pasting and screenshots still work; any other file is refused with an explanation. Folders dropped for an agent on another computer are refused too; add them from the project instead.
- **Sessions without a project folder:** the two project entries are shown but disabled, with the reason in their tooltip.
- **Web pages:** only `http` and `https` addresses, without a user name or password. If the gateway cannot read a page, the agent still gets the address and can open it with its own web tools.

Keep the original of anything you want to use later. Iris cleans up unused temporary attachments at startup. Files it created and handed to a local agent by path can expire after 30 days, or be removed earlier (oldest first, after a short grace period) if attachment storage reaches its 1 GiB / 500-file limit; that is not a permanent file library. Removing a chip does not delete your original file.

### Reading the conversation

Only what was written to be read sits in a bubble: short messages sit on the right for you and the left for the agent. Long messages center above the message box when space allows. What the agent did to get there (tool calls, results, reasoning, status notes) is shown between the bubbles as small gray lines.

- **Bubbles** are as wide as their content, up to about four fifths of the chat. A reply with code, a table, a picture or media, and any reply still being written, takes the full allowed width so it does not change width as text arrives.
- **Tool lines** show a spinner while running, `✓` when done or `✕` in red when failed, the tool's name, a short summary and how long it took. Click a line to open a readable view of what that step did; click again to close:
  - **File edits (`patch`) and new files (`write_file`):** show the file name and what this step changed, with removed (`−`) and added (`+`) lines marked by both sign and colour (long new files are cut with a count of lines left out). A failed or refused edit is clearly marked as not made. **Open file** opens the file in **Artifacts**, and when the file is in this chat's list of changes, **See in Changes** jumps straight to it in the **Changes** tab.
  - **Commands, reads, searches and other tools:** commands show the command, exit code and output; file reads and searches show the path or query and results; any other tool falls back to a tidy list of names and values. A small **Show raw data** button reveals the raw arguments and result whenever you need them.
- **Reasoning** is shown in gray italics. While the model is thinking, its reasoning streams into a small framed block under a **Thinking…** line: the text wraps, the block grows to about an inch and a half (more at a larger text size, a little less on a phone) and then scrolls so the newest words stay in view. Scroll up inside it to read back; it stops following until you return to its end. As soon as the model moves on (a tool call, the reply, the end of the turn) the step goes back to one line with the start of its text, so only the step being written is open. Click a reasoning line to open the same block with the full text; click again to close it. You can also close the live block with a click on **Thinking…**; the line then shows the newest words.
- **While the agent works** one status line at the bottom says what it is doing (**Working**, **Queued**, **Waiting for your approval** or **Reconnecting**) and how long the turn has run. Click it to hide or show the lines.
- **Long lists scroll in their own window** of ten rows. While the agent works the window follows the newest line; scroll up inside it to stop following and back to its end to follow again. The mouse wheel carries on into the chat once the list reaches its top or bottom. Lines fade at an edge with more beyond it; failed lines out of view are counted in red (**↑ 1 error above**, **↓ 2 errors below**), and clicking the count scrolls to them. `Tab` to the list and use the arrow keys, `Page Up` and `Page Down`. Very long turns show **Show N earlier lines** to load more.
- **When the turn ends** the lines fold into one summary such as **Worked for 2m 13s · 5 tool calls**, **Stopped after …** or **Failed after …**. Click it to open or fold the lines; your choice sticks. Failed tool calls and the reason a turn failed stay visible even when folded.
- **Settings → Chat → Agent activity** sets what stays on screen after the agent finishes: **Folded** (lines while working, folded after), **Open** (stays open) or **Hidden** (only the summary and errors).
- **Scrolled up?** **↓ Jump to latest** takes you back to the end.
- **Code blocks** show their language and a **Copy** button (it reads **Copied!** for a moment). Code of more than one line has line numbers, which are never copied. A diagram drawn with text characters is centred, with its lines in colour. In chat, long text and code blocks take up at most half the visible conversation. Scroll inside a block to read more or move sideways along long lines. **Copy** stays in view and copies the entire block, including spaces and line breaks.
- **The same after a reload.** A turn looks the same while it streams, after it finishes, after **Reload transcript** and after restarting Iris; durations can differ by a second or so. Iris opens on the newest 200 messages (including compacted history) and loads earlier pages automatically as you scroll to the top or click **Load earlier messages**, keeping your reading position.
- **If messages fail to load** a red note reads **Failed to load messages: …** with a **Retry** button. The open session's actions menu in the sidebar also offers **Reload transcript**.
- **If a chat cannot be shown** a red note in its place says so, with a **Try again** button. Its messages stay on the gateway, and your other chats keep working.
- **Message times** appear at the top of a reply and under your own message: the time today, **Yesterday**, the weekday within the last week, then the date. Hover or `Tab` to a time for the full date with seconds and time zone. Turn them off in **Settings → Appearance → Show message timestamps**. Times are not copied with text.

### Replies: formatting, files and media

- **Formatting:** replies are Markdown: headings, lists, tables, quotes, links and code with syntax colouring. A single line break in a reply is kept as a line break. On desktop, click a web link to open it in your external browser. Right-click a web link for **Open in external browser** and **Copy link**. Web links never replace your chat.
- **Files in replies** open in Artifacts when you click a supported file link, including a local HTML report. On desktop, right-click a file or folder path and choose **Reveal in file manager** to see its containing folder. Explorer and Finder select the item. On Linux the containing folder opens. For a web page (an `.html` file) the same menu offers **Open in Artifacts** and **Open in browser**. A source reference such as `src/components/ExamplePanel.svelte:3677` reveals the file and keeps the line number in your message.
- **Reveal in file manager** works for paths on this computer. Relative paths use the session’s working folder or, if that is missing, its uniquely named project folder. For a remote session or a relative path without a known folder, the menu explains why Reveal is unavailable. If the item has moved or access is denied, Iris shows the error by the message box.
- **Long links and inline code** wrap as you resize the workspace rail. You can click or right-click any line of a link. Selecting and copying a path keeps its original text. Wide code blocks scroll sideways inside the block.
- **Media from the agent:** when an agent includes media (a Hermes `MEDIA:<path>` tag, a Markdown image pointing at a file or an `https://` address, or an image part), Iris shows it in the reply:
  - **Images** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.bmp`, `.avif`, `.svg`, `.ico`) appear where they are mentioned; large ones are scaled down. Click a standalone image for a fullscreen preview. A linked image still opens its link.
  - **Audio** (`.mp3`, `.wav`, `.ogg`, `.oga`, `.opus`, `.m4a`, `.aac`, `.flac`) and **video** (`.mp4`, `.mov`, `.webm`, `.mkv`, `.m4v`, `.ogv`) play inline with their own controls. Refreshing the chat keeps your place in unchanged videos. If a video cannot play, its label explains the problem.
  - **Pictures, audio and video from the web** wait for a click: a button such as **Load image from example.com** names the server, because asking a server for a file tells it that you are reading. What you loaded stays loaded until you close Iris. Files from the agent's computer and from your project show by themselves.
  - **Other files** appear as small labels with name and size. Supported files — including PDFs and CSVs — open in the Artifacts tab. On desktop, permitted local documents without an in-app preview (such as `.docx` or `.xlsx`) open in their own application. Programs and scripts are never opened from the chat.
  - Audio and video stream as you play or seek, including files larger than 25 MB. If playback fails, select **Retry**. For remote playback, update the Iris bridge on the agent’s computer if prompted. Inline images still have a 25 MB limit. Files that usually hold passwords or keys are never shown.
  - For an agent on another computer, media needs the Iris bridge plugin on that host. Without it, or when a file has moved, Iris shows a label saying why instead of a broken image.
  - **Downloading.** In the desktop app, the player's **⋮** menu → **Download** (and any download link in the chat) saves the file to your Downloads folder under its own name. A small note in the bottom-right corner says **Downloaded <name>**, with **Show in folder** to select the file in Explorer or Finder. If the download fails, the note says **Download failed: <name>**. A large file first shows **Downloading <name>…**, and the same note changes when it finishes; if the download stalls with no news, the note leaves after a minute. The note fades after a few seconds; hovering over it keeps it open, and **×** closes it.

**Fullscreen viewing.** Click a picture you sent, a reply image or the picture area of a video once. Iris fits the whole frame on screen. If your browser blocks fullscreen, the viewer fills the window. The video keeps playing or stays paused at the same point. Click the playback controls to use them directly, or press `Space` while the video has focus to play or pause. Press `Esc` or click **×** in the top right to return to your place in the chat.

### Approvals

When an agent needs your consent for a tool, a peach **Approval required** card appears above the message box with the command or change (and a **Copy** button), what it would do and why the agent wants it. Choose among the buttons the gateway offers: **Deny**, **Always Allow**, **Allow Session** or **Approve Once**. The card disappears as soon as the gateway accepts your answer.

- **What each choice covers:** before you click, the card states in plain words what **Allow Session** and **Always Allow** cover for the request on screen (only for the choices offered on that card, and in general terms when the gateway does not specify how wide a rule is):
  - **Deny:** refuses this request. The action does not run and the agent is told not to retry it.
  - **Approve Once:** allows only this single request.
  - **Allow Session:** allows matching requests until this chat ends (or the gateway restarts). For a dangerous terminal command, that covers the matched kind of command (its pattern), not only the exact command on the card. For a script tool (`execute_code` or `browser_exec`), it covers all scripts run by that tool. Some requests are narrower: a per-tool `approvals.tools` rule covers only that exact call and arguments, and a connected-app action covers only the same action, recipients and account.
  - **Always Allow:** saves the same rule to `command_allowlist` in that agent profile's `config.yaml` (such as `~/.hermes/config.yaml`, or `~/.hermes/profiles/<profile>/config.yaml` for a named profile). From then on every matching request runs without asking in every chat with that agent, also after a restart.
- **Taking an Always Allow back:** open that agent profile's `config.yaml` and delete the entry from `command_allowlist` (or remove the list to clear all saved permanent approvals). Hermes checks `command_allowlist` on disk on the next approval check, so the change takes effect immediately without restarting the gateway.
- **One request at a time:** when the agent asks for a second approval while a card is open, the card stays as it is and says **1 more waiting**; the next request appears once the first is settled. An answer only ever counts for the request it was clicked on, and a click in the first moment after a card appears is ignored. Some gateways do not say which request an answer is for; Iris then checks what is waiting and, when it cannot be sure, sends nothing but **Deny**.
- **What is being changed:** when an agent wants to write to a protected file, such as the instructions it works from, the first line says what would happen, for example *Edit AGENTS.md in …/demo-app: 2 lines added, 1 removed*. When the gateway sends only part of a long change, the line says so instead of giving numbers. The gateway's own explanation is in small type below the change. For a command, the card shows the command first and, right under it in color, what the gateway says it would do.
- **What the agent said** quotes the last thing the agent wrote in this turn before it asked, a few lines at a time; click **more lines below** for the rest. If it wrote no reply but its reasoning is shown in the chat, the card quotes that as **What the agent was thinking**. **The agent gave no reason** means it wrote nothing. These are the agent's own words, not a check by Iris: decide by the command or the change itself. When Iris cannot tell which words belong to the request, for example while a sub-agent works, or when the agent wrote nothing after you steered it, it leaves them out.
- **Read before you allow:** when the command or the description is longer than its box, the card says how many lines are below. In place of the allow buttons stands **Show the rest (12 lines)**: click it to open the whole text, or, when it does not fit in the window, to move on to the next part. The allow buttons appear once you have reached the end, as a line above says, and ignore a click in their first moment. **Deny** always works.
- **Reply instead of answering:** while a request waits, the agent cannot read messages. Type your question or correction in the message box and choose:
  - **Deny & send** denies this one request and sends your text. The agent reads both at once and can answer, change its plan or ask again. If other requests wait as well, Iris says how many: the agent reads your message once those are answered too.
  - **Send after I answer** sends your text without answering the request. Its bubble reads **Steer · waiting for your approval** until the agent can read it.
  - `Enter` does the same as **Deny & send** when you began the message with the request on screen. If the request appeared while you were already writing, `Enter` sends nothing and Iris asks you to choose a button.
  - If the message cannot be sent, nothing is denied and your text stays in the box. If the request had already run out, Iris says that your message was sent and nothing was denied.
- **Why you are asked:** when the gateway says which of its rules stopped the command, and which saved approval nearly covered it, that sentence stands in small type under the request. It is only shown in the chat the request belongs to.
- **Hidden characters** in a request, which would not show or would change the order of the text, are spelled out as a code such as `U+202E`, with a note. Look twice at a command that has them. **Copy** copies the command exactly as the agent sent it.
- **Time left:** the agent waits only so long for an answer (five minutes unless your gateway is set otherwise). When the gateway says how long, the card shows the time left on its upper edge (on a phone, at the buttons), such as `4:12 left`; it takes the card's color in the last minute.
- **Expired approvals:** when nobody answers in time, the gateway refuses the action and the agent carries on with the rest of its turn. The card then turns gray and reads **Approval expired** — *Timed out after 5m. The agent continued without running this action.* — with a single **Dismiss** button; the answer buttons are gone. If the agent moves on before the time is up (for example because the request was answered in another app), the card reads **No longer waiting** instead. If you click an answer just as the request runs out and the gateway turns it down, the card says the request already expired or was answered elsewhere and that your choice was not applied. Clicking twice in a row never shows this: the second click of your own answer is ignored quietly. An expired card stays until you dismiss it or the turn ends.
- **Expired approvals stop counting as waiting:** the top-bar pill, the window title, the session's amber diamond and a Smart Folder's "need approval" note drop them.
- **Approvals waiting anywhere** are counted in the top bar (**1 Approval Pending**) and in the window title. With one waiting, click the pill to open its session. With more, the pill opens [the waiting list](#the-waiting-list). `Ctrl+Shift+A` always jumps to the session with the least time left; press it again for the next one, until you have seen them all.
- **Approvals from other places** (another app, a scheduled job, another agent): native gateways report pending requests from live sessions without the bridge (and cron/messaging approvals with it); older HTTP API gateways require the bridge. Iris checks on launch, on `Ctrl+R`, when a turn started elsewhere ends, and whenever you open the waiting list.
- **Alerts:** when a turn Iris is following starts waiting while you are in another session or another window, Iris shows an alert (**Approval needed · agent name**). Click it to go to that session. See [Alerts](#alerts).

### The waiting list

When more than one thing waits for you, the amber count in the top bar opens a list over the chat you are in. You can also open it at any time — even when the count is 0 or 1 — from the **Needs attention** entry (**Nothing needs attention** while nothing waits) in the Sessions sidebar/view menu or `Ctrl+K`. Press **Esc** or click outside to close it. The same list is under the message box when Iris opens.

- **Waiting for you:** approvals and questions from all your hosts, the one with the least time left on top. Every row names `host › agent` (as do approval cards and compact headers when several hosts are configured) so identically named agents on different machines cannot be confused. Each approval shows the full command and, for a turn this window follows, the time left. **Deny** and **Approve Once** answer it there. **Open chat** only opens the chat and answers nothing. **Allow Session** and **Always Allow** are only in the chat, and so are the answers to a question.
- **Failed:** chats whose last reply failed while this window was following it, and scheduled jobs whose last run failed, with the reason. Click one to open the chat, or the job in **Schedules**. A failed job stays listed until it runs well again.
- **Answered somewhere else, or out of time:** the buttons switch off and a line says what happened; the entry leaves the list a few seconds later.
- **When Iris cannot verify everything:** if a profile's approval check fails on refresh, Iris preserves previously known approvals marked **Couldn't verify — Refresh** (with **Approve** and **Deny** disabled) instead of hiding them, and shows a partial-coverage warning in the Waiting List header. HTTP hosts without `iris-gateway-bridge` are noted separately as in-chat approvals only.

### Questions from the agent

On a native connection (local or remote HTTPS) an agent can stop in the middle of a turn to ask you something. A peach card, **The agent has a question**, appears above the message box with the question.

- **Answer** by clicking one of the offered answers, or type your own in the box and press `Enter` (or click **Answer**). When several answers can be picked, click each one and then **Answer**.
- **Skip** lets the agent go on without an answer. It also goes on by itself after the wait shown on the card.
- While a question waits, the session's row shows the blinking amber diamond (**Waiting for your answer**), the top bar counts it (**1 Question Waiting**; click it, or press `Ctrl+Shift+A`, as for an approval), and a session you are not looking at raises a notification (**Question · agent name**).

### Alerts

Iris shows an alert on your computer when something happens in a session you are not looking at:

- **An agent needs you:** an approval or a question is waiting.
- **Long work finished:** the turn ran for two minutes or longer. The alert names the agent and shows the first line of its reply. A short reply raises none.
- **Work failed:** every failure, however short the work was, with the reason. Stopping an agent yourself is not a failure.

Click an alert to open its session. Turn each kind off at the bottom of **Settings → Appearance**; the choice holds for that device only. **Alerts on this device** there says whether alerts can be shown and, when they are blocked, why and what to do. **Send a test alert** shows one at once.

- In the Windows app an alert is a normal Windows notification from Iris. It stays in the notification center until you open or dismiss it, and Do not disturb holds it back. A click opens the session also when the window is minimized or in the tray, and starts Iris if you had closed it. Once a waiting approval or question has been settled, its alert goes away by itself.
- A browser asks whether Iris may show notifications, and allows them only over https or on the computer itself. Browsers on Android cannot show them.
- Alerts are for turns Iris follows while it is open: those you sent from it, and those in sessions you have opened. When Iris began to follow a turn that was already under way, the two minutes count from then.

### Steering and stopping a turn

- **Steer:** while the agent works, type a correction and press `Enter` or click **Steer**. (While it waits for your approval, the buttons are different: see [Approvals](#approvals).) It appears in the conversation as your own bubble, labelled **Steer**, where you sent it.
- **Attachments while a turn runs:** paste a screenshot, drop a file or pick one while the agent works, add a line of text if you like, and press `Enter` or **Steer**. The pictures and files reach the agent in that same turn, after the step it is on, and appear in your **Steer** bubble. A steer with only attachments and no text is fine too.
  - **How the agent gets them:** a steer is delivered to the agent as text. A text file's content goes in the text; any other file, and every picture, is copied to the agent's host and the agent is given its path there. The agent then opens the file, or looks at the picture with its vision tool, before it continues. So the agent sees a picture when it opens it, not as part of your words, and a model without picture support has it described by Hermes's vision tool.
  - A file that is still uploading or could not be attached holds the steer back, with the reason shown. If the gateway does not take the attachments, your text and attachments stay in the box and the note below offers the same choices.
  - Very long text (a large pasted text file) cannot go into a running turn; Iris says so instead of letting it be cut short.
- **A host that cannot take attachments mid-turn:** a gateway reached over the HTTP API needs the Iris bridge plugin (with uploads) for this. Without it, as soon as a picture or file is attached while the agent works, a note above the chips says **Attachments cannot be added to a running turn** and offers two choices:
  - **Stop & send** stops the turn and then sends your text and attachments together as a normal message. The note reads **Stopping the run…** until the turn has ended; **Cancel** there calls off the send (the stop itself has already been asked for). If the turn finishes by itself first, the message is sent just the same. If the turn cannot be stopped, nothing is sent and your text and attachments stay in the box, with the reason shown. If an attachment is still uploading or could not be attached, **Stop & send** says so and leaves the turn running.
  - **Keep for next message** hides the note and leaves the attachments in the box. You can go on steering with text, and the attachments go out with the first message you send after the turn ends.
  - While the note is showing, **Steer** (or `Enter`) still sends your text alone and the attachments stay; with attachments and no text, there is nothing to steer with.
- **Send when done:** to line up your next message instead of redirecting the agent, type it while the agent works and click **Send when done**. It waits above the message box, marked **Next**, and is sent with its attachments as a normal message when the agent has finished, also when you are in another session.
  - **Edit** puts it back in the message box, before anything you typed there since. **Remove** drops it.
  - Each session holds one message. If you click **Send when done** again, the new text is added to it. A command such as `/compress` has to wait on its own.
  - If the work fails, is stopped or interrupted, or a steer did not reach the agent, Iris says so and asks. **Send now** sends the message. If the agent is working again by then, the button reads **Send when done** and lets it wait for that turn.
  - Iris has to stay open for the message to go out. If you close Iris or reload the page, the message is still there when you come back, and Iris asks before sending it. It is kept on the device where you wrote it.
- **Undelivered steer:** if the turn ended before your steer reached the agent, a note shows **Undelivered steer: "…"** with **Restore to composer** to put the text back in the box.
- **Stop:** click **Stop** (or type `/stop`) to cancel the turn. The summary then reads **Stopped after …**.
- **Notes about a failed turn** have a **Dismiss** link; the turn itself stays in the conversation.

### Talking to a chat (voice)

A chat on a gateway that runs on this computer can be talked to. The voice button (the sound-wave icon) beside **Send** starts a call; it appears when the gateway's Hermes has live voice.

- **What you need:** a voice engine set up in Hermes on that host. Iris can use three: **GPT-Live** (a ChatGPT sign-in or an OpenAI API key), **Grok Voice** (a SuperGrok / X Premium+ sign-in or an xAI API key) and **Gemini Live** (a Gemini API key). Hermes chooses which credential a call runs on. When no engine is set up, the button is greyed out and its tooltip gives the reason. The other engine Hermes offers (ElevenLabs) cannot be used from Iris yet.
- **Choosing the engine:** a click on the voice button starts the call on the engine set in **Settings → Agents → \<agent\> → Voice**; if that engine is not ready, the first one that is ready takes the call. The button's tooltip names the engine, the voice model and the credential the call would run on (for example **GPT-Live (GPT Live 1.2) on your OpenAI API key**). To use another engine for one call, right-click the button (or press and hold on a touch screen) and choose it from the list; the next click uses the one from Settings again. An engine that is not set up is greyed out in the list, with the reason Hermes gives.
- **Gemini Live needs a Gemini API key:** no Google plan covers it. Add the key in Hermes on that host (`GEMINI_API_KEY`, `GOOGLE_API_KEY` or `voice.gemini_live.api_key`); Google's key has a free tier. Without a key the Gemini Live row is greyed out and says so. If the key runs out of quota, the call ends and says that.
- **Gemini Live time limits:** Google ends each connection after a set time, about ten minutes on its earlier Live models and about an hour on newer ones. Iris opens the next connection at a quiet moment and the call carries on where it was; you may notice a short pause. If the call cannot be carried over, it ends and the note beside the voice button says it reached the voice service's time limit. Start a new call to go on.
- **The first call** asks for the microphone once. What you see depends on the system:
  - **Windows:** a small prompt from the window itself. Choose **Allow**. If you chose **Block**, the call cannot start and the note beside the voice button says that Iris is not allowed to use the microphone. Choose **Try again** in that note: Iris forgets the earlier answer for its own window and the prompt appears once more. If no prompt appears, Windows itself is keeping the microphone from desktop apps: turn it on under **Settings → Privacy & security → Microphone**, then choose **Try again**.
  - **macOS:** the system's prompt, "Iris uses the microphone for voice calls with the agent." Choose **Allow**. To change the answer later, open **System Settings → Privacy & Security → Microphone**.
  - **Linux:** no prompt. Starting a call is what turns the microphone on, and it is used for the call only. Iris needs the GStreamer plugins for your audio system (PipeWire or PulseAudio) installed; most desktops have them.
  - **Phone or web browser:** the browser asks once for the site. Browsers require an HTTPS address (such as a private address) or `localhost` to open the microphone; an unencrypted home-network HTTP address cannot capture audio. To change a blocked answer later, allow the microphone in the browser's site settings.
- **On Linux, GPT-Live is usually unavailable.** GPT-Live needs WebRTC, which the system webview on most Linux distributions does not have. The engine list then shows **GPT-Live · needs WebRTC** greyed out (hover for the full reason: "GPT-Live needs WebRTC, which this system's webview does not have"), and calls run on Grok Voice or Gemini Live. Iris checks the webview itself, so GPT-Live appears by itself once the system's webview gains WebRTC.
- **Tested so far on Windows.** Voice calls on macOS and Linux are part of the beta: built, but not yet confirmed on real hardware.
- **During a call** the composer shows what the call is doing: **Connecting…**, **Listening**, **Speaking**, **Hermes is working**, **Hermes needs you** or **Muted**, followed by the voice model the call runs on (for example **Listening · GPT Live 1.2**; hover it on a computer for the exact model id), so it can be read on a phone or tablet where tooltips do not show. A long model name is shortened with an ellipsis; when Hermes reports no model, only the state is shown. A line above it shows what was heard from you, or what the voice is saying.
- **Asking for work:** just ask. The voice answers small talk itself. Anything that needs the agent is sent into this chat as your message, in your words, and the agent's reply is read back to you. Only something you said starts, corrects or cancels work: when nothing you said was heard for it, nothing is sent and a note says so. A long reply is read from its start; the rest is in the chat.
- **What the voice said stays in the chat.** The voice's own lines ("Sure, checking that now") and small talk it answered itself appear in the chat as small grey rows, **Voice:** for its words and **You said:** for yours, under the turn they were said in. They are kept in memory only (up to 600 lines across chats) and disappear when Iris closes. A call can read recent messages from the chat, and a request handed to the agent can include recent spoken exchanges as model context separate from the saved prompt. A request you made shows as your message, not as a row, and a reply the voice reads out is not repeated.
- **While the agent works** you can keep talking. A correction is added to the running turn; a new request stops the turn and starts another. The agent is told that a correction was spoken and that the voice already answered you, so it applies the change without replying to it a second time (this needs a current Hermes on the host; with an older one the correction is added as a plain note). Ask "how's it going?" and the voice tells you without interrupting the work. On a long task the voice also speaks up by itself, but only when Hermes has moved on to something new, and it says what that is ("Searching the web for flight prices now.", "Running a command now, three steps in."). While nothing has changed it stays quiet: no repeated "still working" lines. It waits for a quiet moment and leaves at least 20 seconds between such updates.
- **Approvals and questions** are never answered by voice. The voice tells you once that the chat is waiting, and you answer with the buttons in the chat.
- **Mute** stops sending your microphone without ending the call. **End call** hangs up; a turn that is still running carries on in the chat. Saying "stop", "goodbye" or "that's all" on its own also hangs up; these are fixed English phrases, and stop phrases set in Hermes (`voice.stop_phrases`) are not used by Iris yet. Opening another chat ends the call.
- **Cost:** hover over the voice button, before or during a call, to see which engine and credential it runs on. A call on a ChatGPT or SuperGrok / X Premium+ sign-in draws on that plan's allowance. If the plan cannot take the call and an API key is set, Hermes uses the key instead, which is billed per minute, and Iris says so for that call.
- **ChatGPT sign-in or API key:** the API key is the route OpenAI documents for other apps. Calls on a ChatGPT sign-in go the way OpenAI's own Codex app does; OpenAI does not document that route for other apps and may change or close it. Which one Hermes uses is set under **Settings → Agents → \<agent\> → Voice**.
- **Voice settings** live on each agent's **Voice** tab (**Settings → Agents → \<agent\> → Voice**) because each agent is a Hermes profile with its own settings and credentials:
  - **Voice calls:** chooses the default **Engine** — **Automatic** (the first engine that has a credential), one specific engine, or **Chained** (no live engine; other Hermes clients then use speech-to-text and text-to-speech). The line underneath says what the next call in Iris runs on.
  - **Engine tabs:** one button per engine Hermes has (**GPT-Live**, **Grok Voice**, **Gemini Live**, and ElevenLabs where Hermes offers it). A green or amber dot shows whether it is ready, and **Default** marks the engine of the active default. Clicking a tab only shows that engine's settings below it; it does not change the default. Each tab shows whether the engine is ready or the reason it is not, the credential a call would run on, whether a sign-in and an API key are held, its note, and its voice model in a small tag beside **Ready** / **Not ready** (when Hermes reports one). GPT-Live and Grok Voice have **Credential**: **Automatic** (the sign-in first, then the API key when the plan refuses the call or its allowance is used up), **Sign-in** only or **API key** only. Gemini Live needs a Gemini API key; no Google plan covers it. GPT-Live, Grok Voice and Gemini Live each have a single **Voice** picker with **Preview**.
  - **Gemini Live model:** with a Gemini API key, **Model** lists the Live models Google offers that key, so you can use a newer one before Hermes does. **Hermes default** follows Hermes as it is updated; any other choice stays until you change it. Hermes chooses the model of the other engines.
  - **A new voice model** is announced once: when an engine that is ready runs on another model than before, a line such as **GPT Live now uses 1.2** stands above the chat's voice button and on that engine's tab until you choose **Dismiss** or start a call on it. Iris can only tell from the name Hermes reports: Grok Voice is set to xAI's latest model, so a change there stays unnoticed.
  - **Preview:** beside the voice picker, **Preview** plays a short sample (about two seconds) of that voice, on the engine's own sign-in or API key. The button shows **Connecting…** while the sample is set up and **Playing · Stop** while it plays; click it again to stop. A sample stops automatically when it ends, and when you choose another voice, switch tabs or agents, or close Settings. A sample is a few seconds of a real voice session, so it counts toward the plan's allowance or the API key's usage like a very short call, and the microphone is not used. Preview is greyed out for an engine that is not ready (hover for the reason). If a sample cannot play, the reason Hermes or the voice service gave appears under the tab.

  A choice is saved at once in the agent's Hermes profile, so every Hermes client uses it, and applies to the next call. Iris then asks the gateway again and shows what it answered. A sign-in or key is never entered here: **Sign in to …** and **Add … API key** open **Settings → Providers & accounts**, where you choose the same agent. ElevenLabs is listed but cannot be called or previewed from Iris yet. When the agent's gateway has no live voice, the tab says so.

### When the connection drops

Turns run on the gateway, not in Iris. You can switch sessions while an agent works and come back; the turn keeps going and catches up. Iris tries up to five times to recover a dropped run stream. Reconnecting a native host runs separately, and browser clients also check for missed events and report any gap. A turn interrupted by a gateway restart says so. If **Reconnecting** persists after the gateway returns, reopen Iris and check the saved history before trying again.

### Turns started elsewhere

When another app or another agent's message starts a turn in one of your sessions, the sidebar shows that session as working, and the list refreshes when the turn ends. Native gateways report live work directly; older HTTP API gateways need the Iris bridge plugin.

**Replies the gateway starts by itself.** On a native connection (local or remote HTTPS), when a background sub-agent or background process of a session finishes, the gateway starts the agent's next reply without a message from you. In the chat it opens with a gray line saying what finished (for example **Subagent Task Completed: …**; click it to read what the agent was told) instead of a message bubble, streams like any reply, and can be stopped, steered and approved the same way. If you are in another session, its row shows it working and it turns unread when done. This also happens while Iris is closed: the reply is in the session when you come back. On the older HTTP API the result waits for your next message.

**A turn that was already running** when you opened its session (or when Iris started) shows a status line, its approval or question and **Stop**; the conversation above it fills in as its steps finish.

### Context, cache and speed

**Context ring.** A small ring beside **Send** (or **Steer** while a turn runs) shows how much of the model's context window the session uses. It fills clockwise from the top: green below 50%, amber from 50%, red from 80%.

![The context ring beside Send, with its details open](docs/images/context-ring.jpg)

- **Details:** hover the ring, or `Tab` to it, for the percent used, the tokens in context against the window size (for example `76.8k of 400k tokens`), the tokens remaining, the model the window belongs to and the token counts of the last turn. Hover a shortened figure for the exact one. Click the ring, or press `Enter` or `Space` on it, to keep the details open; `Esc`, a click elsewhere or a second click closes them.
- **Not known yet:** an empty gray ring means Iris has no figure, never that the context is empty: a new session before its first reply, an older HTTP API gateway without the Iris bridge plugin, or the first moments after a gateway restart. The details say which.
- **Approximate and unusual figures:** a leading `~` means the gateway estimated the size or the model declares no window. If another model answered the last turn than the one the session is set to (a fallback, or a model you just picked), the details name both, and the figures move to the new model's window after its first turn. A full red ring above 100% means the provider counted more tokens than the reported limit.
- The ring is in every session and does not depend on the status bar being shown.

**Context compaction.** When a chat gets long, Hermes summarizes its earlier part to make room. While it does, an amber **Compacting context** strip on top of the message box counts up. It turns green at 100% when the gateway reports that it is done, and goes away about two seconds later.

- **The percentage is an estimate,** so it has a `~`. Hermes does not say how far it is; Iris goes by how long this agent's last compactions took, and stays below 100% until it is really done. A summary that Hermes prepared in advance is finished within seconds and jumps to 100%.
- If the compaction is given up, the strip goes away without turning green and the turn goes on.
- It appears for gateways on the computer Iris runs on, also on a phone or browser paired with it. Remote gateways do not report compaction, and neither does the `/compress` command: its reply says how it went.

The left end of the status bar describes the open session (turn the bar off in **Settings → Appearance → Status bar**):

- **Prompt cache** — `Cache warm · 4m` (with a warm orange flame icon) counting down while your next message can reuse the provider's cached prompt, then `Cache cold` (with an icy blue snowflake icon). The item is left out while the expiry is not known.
- **Turn tokens** — for example `12.4k in · 830 out` for one turn. Hover or `Tab` to it for the exact figures and any cache reads and writes; `Esc` closes the tooltip.
- **Tokens per second** — an estimate such as `~37 t/s` while a reply streams, then the measured rate, such as `42 t/s`, paired with a yellow lightning bolt icon. Waiting for the first token, tool runs and approval waits are not counted. The tooltip shows the time to first token.
- **Message count** — for example `201 msgs`, the number of messages in the open session. When the session was last active is shown on its row in the sidebar.
- **GPU status** — for example `GPU 13% · 5.6/32 GB`, the current chat host's NVIDIA utilization and video memory usage. A narrow bar shows `13% · 5.6G`. With multiple devices, the indicator shows peak utilization and combined memory. Idle GPUs are dim, and memory pressure turns amber at 85% and red at 95% on any device. Click or press Enter to open a panel above the bar with each connected host's devices, utilization, video memory bar and available temperatures. Under a host's devices, **Loaded models** lists the local models Iris manages that are loaded on that host, each with **Unload** ([Load and swap models on this computer](#load-and-swap-models-on-this-computer)); the list is absent when none is loaded. Close the panel with Escape, Close or a click outside. The indicator is on by default; hide it from the right-click menu or **Settings → Appearance → Status bar GPU status**. Supported readings refresh every three seconds during a turn and every six seconds while idle, only in a focused, visible window. Remote hosts need the current Iris bridge plugin. Devices without supported readings are omitted. If the chat host has no reading and other hosts are connected, `GPU —` opens their details.
- **Account usage** — how much of each signed-in subscription's limit is used, so that you notice before you run out. The **Used** strip appears on the right side of the bar as soon as an account reports it; hide it with the bar's right-click menu or under **Settings → Appearance → Status bar → What it shows**. It has a logo and a percentage per provider, and a refresh button. The percentage is that of the account in use and of its limit closest to being reached (for example the weekly one); it turns amber from 80% and red from 95%, and **limit reached** stands there when every account of the provider has to wait. Click a provider for a box with each of its accounts, their limits, when they reset, and which account is in use; hovering shows the same as text. Providers that do not report limits, API keys among them, are left out. Some report them only with a reply: between replies the last figure stays for up to six hours, also over a restart, and the box says from when it is. If you have a program that knows the usage of more subscriptions, enter its address as **Usage source** under **Settings → Appearance → Status bar**; Iris reads it once before saving and says how many accounts it reports. Its figures and account names are then used beside those of Hermes.

The chat header above the transcript is a single row: the session's title, then its agent, host, project and branch pills, then the workspace rail button at the right end. When the row is too narrow for everything, the pills give way before the title does, the last pill first (branch, then project, then host, then agent), and a pill is always shown whole or not at all. Only when no pill is left is a long title cut short with an ellipsis. Hover the title to read it in full together with the agent, host, project and branch.

![The top bar with the labelled host pills and the single-row chat header with the workspace rail button at its right end](docs/images/top-bar-chat-header-after.jpg)

A figure Iris does not have yet is left off the bar, so a new chat shows few of them; a dash (`—`) is one part of a figure that was not reported, never zero. **Settings → Status** on a phone lists every figure, with the reason for one that is missing. The context ring and the cache item need the Iris bridge plugin on the gateway; turn tokens and speed work with any gateway.

### Scheduled jobs (Schedules)

Click **Schedules** in the top bar (`Ctrl+2`) to see the scheduled jobs of every connected agent on one screen, **Scheduled Jobs (All Hosts)**. The gateways run the jobs; Iris lists and edits them.

- **Find jobs:** type in **Search jobs…** (matches name, prompt, agent, schedule and id), or narrow by **All hosts**, **All agents** and **All states** (**Active** or **Paused**; finished jobs are only under **All states**). Click **↻ Refresh** to read the jobs again; the list does not update by itself.
- **Each job** shows its state (**Last run failed**, **Paused**, **Finished** for a job that used up its runs, **Running** while a run is in progress, or the gateway's state), name, agent, host, schedule, the start of its prompt, the pause reason if any, **Next** and **Last** run times, and its model. Jobs whose last run failed come first.
- **The schedule** is in plain words, such as **Weekdays at 9:00 AM**; hold the pointer over it for the code. A schedule Iris cannot put into words for certain is shown as written. The time is that of the job's timezone, or of its gateway when it has none.
- **The last result** is under the times: the first line of the agent's answer, or in red the reason of a failure. **Open run** opens the chat of that run. **Run history unavailable** means that the job is on a gateway reached over the older HTTP API, which does not list past runs; how the last run ended still shows. A run that only ran a script leaves no chat. When the gateway does not say how a run ended, Iris says so.
- **Actions on a job:** **▶ Run Now** runs it once now; **Pause** and **Resume**. A finished job has none of these, because the gateway no longer runs it. The **⋯** button has **Edit** and **Delete**. Delete asks first, naming the job and its agent; a deleted job cannot be restored.
- **New job:** click **+ New Job** and fill in **Target Agent**, **Name**, **When**, **Timezone (optional)** (for example `America/New_York`; the grey hint shows this computer's own time zone and is not filled in for you) and **Prompt**, then **Create Job**. Name, schedule and prompt are required.
  - **When** is **Every day**, **Weekdays** or **Weekly** at a time you pick, **Every few hours** (on the hour, counted from midnight), or **Custom**. **Custom** takes cron code, such as `0 9 1 * *` for 9:00 on the first of each month, or an interval, such as `every 30m`.
  - **Next** shows when the job would run first. It is left out when the gateway is on another computer and no timezone is given, because Iris does not know that gateway's clock.
- **Editing:** the agent cannot be changed. The timezone field opens with the job's saved timezone (if any); leave it as is to keep it, type a new IANA timezone to change it, or clear it to fall back to the agent's default timezone. A schedule without a setting of its own opens under **Custom**. Click **Save Changes**, or **Cancel** (or press `Esc` / click outside the dialog) to leave it.
- **Models:** a job's model is not chosen in Iris. A job without its own model runs on its agent's default model and fallback models.
- If some agents cannot be reached, a note names them and the other agents' jobs still show.

#### Jobs a chat created

When an agent in a chat schedules jobs (for example, research batches to run overnight in their own sessions), the chat header shows a small chip at its right end, such as **🕐 2 scheduled · next 1:40 AM**, so you can tell the chat is waiting on a timer and has not stalled.

- **What it counts:** only the jobs this chat created that are still scheduled or running. **running** appears only while the gateway reports a run in progress, never just because a run time has come. **due** instead of **next** means the run time has passed and the gateway has not started it yet. The chip turns red and adds **· 1 failed** when the last run of one of the jobs failed. Once nothing is left scheduled or running, the chip turns quiet for six hours to say what happened, such as **✓ 2 ended · ran 3:10 AM** (red with **✕** if a run failed), and then goes away. Paused jobs alone do not show the chip. On a phone the chip shows only the counts.
- **Click it** for the list: each job's state (**Running**, **Scheduled**, **Paused**, or **Finished** for a job that finished in the last six hours), name, schedule, **Next** run, **Last** run with its result (**ok**, or **error:** and the gateway's message), and the pause reason. `Esc` or a click elsewhere closes it.
- **Open in Schedules** switches to the Schedules view showing only that job, where you can run, pause, edit or delete it. **Show all jobs** returns to the full list.
- **When it updates:** when you open the chat, when you come back to the Iris window, when a turn ends, right after the agent creates or changes a job, and (for gateways on this computer) when the gateway reports a job change. It also checks once just after the next run time, then about once a minute while a job is running or past due; otherwise it does not poll.
- Jobs created outside a chat (in Schedules, on the command line, from a messaging app) do not appear on any chat. On a gateway reached over the older HTTP API, paused jobs are not listed.

## Models and accounts

Hermes on each host owns your model providers, logins, API keys and fallback models. Iris shows what each gateway reports, lets you choose models, and sends your choices to the gateway. Iris never stores a provider credential.

### Fast mode

Choose a supported model and press **Fast** beside the model button. While the button is highlighted, Iris requests priority processing for this chat. Press it again for normal speed. Fast can cost more or consume plan limits faster. Availability and actual speed depend on the provider and account. Changing reasoning effort keeps your choice; switching models does not turn Fast on for the new model. This does not change the agent default.

### Choosing a model for a session

The model button sits in the row under the message box, next to the **+** (Attach), agent and folder buttons. It shows the model's logo and name, followed by the reasoning effort in use (for example **Fable 5.2 · High**). Click it, or type `/model` in the message box, to open the model picker above the message box.

- **Pick a model:** click it. The picker closes and your next message uses that model.
- **Reasoning effort:** the **Effort** row at the bottom of the picker shows the levels of the model you are on, from **Off** through **Min**, **Low**, **Med**, **High** and **XHigh** to **Max**. Each model has its own set: one may stop at **High**, another may add **XHigh** and **Max**, some cannot be turned **Off**, and a model that only switches reasoning shows **Off** and **On**. Click a level and it applies at once; the picker closes and the button shows the new level.
- **Model and effort in one click:** point at any model (or move to it with the arrow keys) and its own levels appear on its row. Click one to switch to that model at that level. Clicking the model's name instead keeps the level you are on; if the new model does not have that level, the nearest lower one is used, and the outlined level on the row shows which.
- **The level is remembered** for that session, with the model: across refreshes, restarts of Iris and forks. A session Iris never set a level for shows none; it runs on whatever the agent is configured to use.
- **Your usual level carries over.** The level you last clicked is the one new sessions start on, so you set it once instead of in every new chat. A model you pick for a session that has no level yet gets it too. Only a level you clicked counts; one that was lowered to fit a model does not change it.
- **When Iris does not know a model's levels,** it offers the whole range. A level the model does not have runs at the nearest lower one, or the weakest enabled level if none is lower.
- **A new session:** until you send the first message, the first row is **Agent default**, the model the agent is set to start on. The button then shows that model's name (it reads **Model** until the name is known). A new session that has a model set starts on the level you last chose (**Med** until you have chosen one), or the nearest level that model has, and the button shows it before you send anything; one left on **Agent default** has no level until you pick one, which also sets the session to that model.
- **The choice sticks.** Iris remembers the model you picked and sends it with every message of that session, so it holds across refreshes, gateway restarts, account switches, restarts of Iris and forks. The sidebar, the button and the status bar show the model your next message will use. A session you never picked a model for uses the agent's default. The choice belongs to this Iris installation, not every computer that connects to the gateway.
- **If the provider of your chosen model is no longer signed in,** the message fails with the gateway's error instead of quietly going to another model.
- **While a turn is running,** the button shows the model that is answering it.

### Using the model picker

Every place where you choose a model uses this same picker: the model button in the chat, the global defaults in **Settings → Models**, each agent's overrides in **Settings → Agents → \<agent\> → Models**, and the naming model in **Settings → Chat**.

- **Favorites** come first: click **☆** on any model's row to keep it at the top of every picker; click **★** to remove it. The star shows when you point at a row. A favorite your gateway no longer offers stays listed, crossed out and marked **unavailable**, until you unstar it.
- **All models:** the providers your gateway is signed in to, each with its logo, name and model count; **default** marks the gateway's default provider and **custom** a custom endpoint. Click a provider to show its models. The provider of the model you are on is open when the picker opens, unless that model is one of your favorites. Providers the gateway is not signed in to are folded under **Not connected** at the end.
- **The current model** has a check mark.
- **Search:** just type. Every word must match the readable name (`fable 5.2`), the model's id (`claude-fable-5-2`), the lab (`anthropic`) or the provider. The matches are one list, favorites first, each with the provider that offers it. `Enter` picks the first match.
- **Reload:** **↻** in the search box reloads the model list of the agent the picker is about (in Settings it is named under the search box). If the gateway cannot be reached, the picker shows the reason and **Try again**; favorites and the first row stay usable.
- **Keyboard:** the search box has the focus when the picker opens. `↓` and `↑` move through the rows and down to the **Effort** row, `→` and `←` move along the effort levels of the row you are on, `Tab` also reaches the stars, `Enter` picks, and `Esc` closes only the picker (a Settings page underneath stays open). After a pick or `Esc` the cursor goes back to the message box, or to the button you opened the picker from.
- **The picker closes** after a pick, on `Esc`, or when you click outside it.

### How models are named

Everywhere Iris shows a model (the sidebar, the model button, the picker, Settings, the chat) you see its logo in full colour and a readable name, for example the Claude logo and **Fable 5.2** instead of `claude-fable-5-2`.

- **Which logo:** the product's own where it has one (Claude for Claude models, Gemini for Gemini models, Grok for Grok models), otherwise the logo of the lab that made it. A model keeps its own logo when you reach it through a router or a cloud provider. Logos that are officially black, such as OpenAI's and Grok's, are white in Dusk and black in Morning.
- **The exact id is one hover away:** rest the pointer on a model name to see its id, and its provider where that is known. Iris still sends that id to your gateway; only what you read changes.
- **What the name drops and keeps:** routing prefixes (`anthropic/`, `openrouter/…`, cloud region prefixes) and date stamps are dropped. Versions are written with a dot (`5-2` becomes **5.2**). Variants stay as words: **Mini**, **Pro**, **Flash**, **Preview**, **Thinking**, and **1M** for a one-million-token context variant.
- **Two models never read the same in one list:** when they would (a dated and an undated build, or one model through two providers), the detail that tells them apart is added in lighter text: the date, or the provider.
- **Provider rows** in the picker and in **Settings → Providers & accounts** carry a logo too: the same as their models for a provider that serves one lab, the service's own for a reseller.
- **Unknown makers** get a neutral stack icon and a tidied version of the id. Iris never guesses a logo.
- **Screen readers** hear the lab's name before the model name.

### Favorite models

**Settings → Models → Favorite models** lists the models you starred, in the order every picker shows them. Use **↑** and **↓** to reorder and **Remove** to unstar. A favorite the default agent's gateway no longer offers is marked **no longer available**; another agent may still offer it. Stars you add in a picker appear here at once.

### Default model and fallback models

Global defaults for every agent live in **Settings → Models**. Per-agent overrides live inside **Settings → Agents**, where clicking an agent opens its **Models**, **Voice**, and **Details** tabs.

**Settings → Models** applies to every agent that does not set its own value:

- **Default model:** the model new sessions start on. **Each agent's own default**, the first row of the picker, clears it, and each gateway's configured model is used. If no gateway offers the saved model it is marked **No longer offered**, kept, and skipped.
- **Fallback models:** the models tried in order when the current model cannot answer. It starts as one empty picker labelled **Fallback**. **+ Add fallback** adds another row (**Fallback 2**, **Fallback 3**, up to ten). **Remove** deletes a row. Reorder by dragging the **⠿** handle, with **↑** and **↓**, or with the arrow keys while the handle has the focus. The picker does not let you add the default model or the same model twice. A change here updates connected, writable agents that follow **Models**.
- **Sub-agent model:** the default model and reasoning effort for delegated sub-agents across all agents. Starts on **Same as agent** with **Effort: Inherit**. Pick any model (and optionally pin its effort or keep **Inherit** in the picker's Effort bar), or leave **Same as agent** and set an effort-only override with the compact **Effort** selector (**Inherit**, **Off**, **Minimal**, **Low**, **Medium**, **High**, **XHigh**, **Max**). An agent whose gateway is set to something else is listed under this row as **Different**, with the model and effort it really uses; **Match** makes that agent follow the global setting. **Match** appears only for writable profiles without a custom endpoint. Agents whose gateway could not be checked are named too.
- **Computer use model** (shown only when [a connected gateway supports it](#computer-use-model)): an optional temporary model (with reasoning effort) that takes over during multi-step browser and desktop tool loops, then restores the conversation's primary model cleanly afterward. Starts on **Off — use default model**. When enabled, choose **When to switch** — **After 2nd computer-use step (Recommended)** (keeps quick single lookups on the warm primary model) or **Immediately on 1st step** — and whether to include **Built-in browser & computer-use tools** (on by default).

**Per-agent models** live under **Settings → Agents → \<agent\> → Models** (the **Agents** list shows each agent's effective model, how many settings differ, and any problem). Every model setting uses the same three states:

- **Following Models:** uses whatever **Settings → Models** says (greyed preview until you choose an override).
- **Changed for \<agent\> · Reset:** has its own value for this agent. **Reset** clears the override and goes back to following **Models**.
- **Set on the gateway:** someone changed it in Hermes itself. Choose **Use Iris's** (sync the value Iris manages) or **Keep it** (record the gateway's setting in Iris without changing the gateway).

Details of each per-agent row:

- **Default model:** a choice the gateway no longer offers is marked **Not offered**, kept and skipped, and the row says which model new sessions use instead. Changing a default never changes a fallback list.
- **Fallback models:** shows the list Hermes is using for this agent (following **Models**, overridden for this agent, set directly on the gateway, or read-only when the gateway cannot be edited from Iris). **Clear fallbacks** turns off fallbacks for this agent only. A gateway list longer than ten models shows up to 32 distinct valid entries and must be edited on the gateway.
- **Sub-agents:** syncs with the agent profile's `delegation.provider`, `delegation.model`, and `delegation.reasoning_effort` through the `iris-gateway-bridge` plugin, supporting all four inherit/pin combinations and showing a quiet note when `model_map` or `profile_routes` named routes override the default.
- <a id="computer-use-model"></a>**Computer use:** syncs with the `computer_use` entry in the agent profile's `tool_routes` through the `iris-gateway-bridge` plugin (shown once a connected gateway reports `tool_routes` support, which no released Hermes version includes yet).
- **Advanced** (closed by default on the agent's **Models** tab) holds **How sub-agents pick a model** (for example **By @model in chat** / `iris_models`, or Hermes's default) and **Computer use tools** (built-in toolset toggle, discovered MCP server chips, and optional additional or exit/release tool names).
- **Before anything is cleared,** Iris asks once (**Clear fallback models?**), naming each agent and the models it would lose. **Cancel** leaves both Iris and the gateways unchanged.
- **If a gateway update fails,** the page says **Saved in Iris. Could not update …** and offers a retry button that checks the gateway again and asks again before clearing.
- **Agents that are gone:** settings for an agent you removed are kept at the foot of **Settings → Agents** under **No longer available**, apply again if the agent returns, and can be deleted with **Remove**.
- **Offline gateways:** the page opens with your saved values, notes that the model list is unavailable with **Try again**, never marks anything as missing, and reloads once the gateway answers again.

**Which model a new session starts on:** the agent's own default, otherwise the default for all agents, otherwise the model the host is configured to use. A saved model the host does not offer is skipped. The model button of a new session shows the result as soon as the agent's model list has loaded, and follows when you choose another agent beside the message box. You can still pick another model, or **Agent default**, before the first message; what you pick is never replaced. A change on this page applies to the next new session without a restart; existing sessions keep their model.

### What a fallback does

The switching is done by the agent's host (Hermes) in the middle of a turn: when the model in use is rate limited, out of quota, overloaded or no longer available, the host moves to the next model in the list and continues the same turn, without running any tool a second time. Models it cannot use are skipped, and it never goes back to one it already tried. When the list is used up, the turn ends with an error. The next turn starts on the session's own model again, unless that model is still waiting out a rate limit, in which case the host keeps using the fallback until the limit resets.

- **The list is stored on the host,** so it also applies to turns started outside Iris and to the agent's scheduled jobs that name no model.
- **Reading and changing the list from Iris needs the optional `iris-gateway-bridge` plugin** on that host. Without it the card says the host keeps its own fallback configuration; default models still work.
- **You are always told.** A turn that fell back to another model gets an amber warning line under it as soon as the backup starts answering, for example "⚠ **Fell back to** Opus 5.5 — Local 27B couldn't respond (request timeout: Connection error)". Hover it for the full reason. When no model could answer, the line reads "⚠ **No model could answer this turn.** Tried, in order: …". A turn that temporarily switched for a configured tool route (such as computer use) keeps a separate quiet grey line, for example `↪ Used <Model> (Medium) for computer use`, and never shows fallback wording. These lines are not hidden when you collapse a turn's activity, and they stay until Iris restarts.
- **The model button shows who is answering.** While the latest turn of a chat is answered by a fallback, the model button beside the message box shows that model with an amber marker, for example **⚠ Opus 5.5 · fallback**. Hover it to see which model couldn't respond. Your chosen model is not changed: open the picker and it is still the one marked. The marker goes away when you send the next message (the host tries your chosen model again) or pick a model. If the next turn falls back too, the marker comes back.

### Provider sign-in and accounts

Open **Settings → Providers & accounts**. Pick a gateway from the tabs at the top (and, on a gateway with multiple agent profiles, choose the profile beside the tabs). Providers are organized into **Signed in**, **Local and custom**, and **Not signed in**. Keys and tokens are never shown.

- **Refresh** asks the gateway to check every provider, account, and endpoint again, which can take up to a minute. Nothing here is checked in the background.
- Open **Sign in**, **Sign in again**, **API key**, **Add API key**, or **Fix sign-in** on a provider. Iris offers what that gateway supports:
  1. **One-time code:** **Get a sign-in code**, then **Open sign-in page** (or **Copy code**) and enter the code in your browser. The row updates when the sign-in is approved. **Cancel** stops a waiting sign-in. If you leave the page, the sign-in continues on the gateway and shows up at the next refresh. Signing in this way updates that gateway's current sign-in; to add an additional pooled account, run the `hermes auth add` command shown below it.
  2. **API key:** paste the key and choose **Send to gateway**. The gateway writes it to its Hermes environment file under the variable shown; Iris does not keep it. If the provider is already signed in, the button changes to **Replace stored key** (or **Keep current key**) so you confirm first.
  3. **Command to run on the gateway:** some sign-ins only work in a terminal on the gateway, for example subscription logins or adding a second pooled account (`hermes auth add <provider>`). Iris shows the exact command with **Copy**; run it on that gateway (over SSH for a remote gateway), then choose **Re-check**.
- Methods 1 and 2 need the optional `iris-gateway-bridge` plugin. Without it the page shows status, a **Copy setup note** banner, and terminal commands only, and cannot tell **Expired** or **Error** from **Not signed in**.
- An offline gateway shows its error and **Try again**; switching to another gateway tab keeps working independently.

### Local and custom endpoints

In **Settings → Providers & accounts**, under **Local and custom**, each endpoint appears once with its status (**Loaded** or **Offline**), model list, **Load** / **Unload** controls (when local commands are configured), **Local commands**, **Edit**, and **Delete**. Choose **Add endpoint** and either pick a local runtime preset (**Ollama**, **LM Studio**, **llama.cpp**, or **vLLM**) to fill its default loopback URL and run discovery automatically, or enter a name and OpenAI-compatible base URL (for example, `http://127.0.0.1:8080/v1`) and choose **Test / Discover**. A bare URL uses the `/v1` API path. The gateway checks the endpoint's models list from its own machine. Select a discovered model ID or type one into **Model ID**, then choose **Save endpoint**. You can save an endpoint while its model server is offline.

Models you already declared in the profile's Hermes configuration under `providers:` with a loopback address (for example `http://127.0.0.1:8001/v1`) also appear here, marked **From Hermes config**. Iris cannot edit or delete them; change them in the Hermes configuration. You can still give them **Local commands** so the model picker can load and swap them.

Use **Edit** to change an existing entry or **Delete** and confirm to remove it. Changes are saved on that Hermes profile and refresh Iris's model list. Existing sessions and saved defaults still refer to their chosen provider and model, so choose a new model if you remove or rename their endpoint.

When you open a model picker, custom models have an availability dot, green for **Ready** when the endpoint reports the exact model ID, grey for **Stopped** when it does not. The dot has a descriptive tooltip and accessible name. If the bridge cannot report status, the dot reads **Status unavailable**. Discovery and availability checks are unauthenticated model-list requests and may report no models when an endpoint requires authorization.

Endpoint management requires a current iris-gateway-bridge on the selected profile. The form accepts HTTP(S) URLs without embedded credentials, queries or fragments. A model ID cannot add a variable reference such as `${LOCAL_MODEL}`, and neither can the models under **Settings → Agents**: write it in the Hermes configuration on the host. Iris then shows it as written and keeps it when you edit that setting. Provider credentials and other configuration fields are kept on the gateway. To change a credentialed endpoint's URL, use Hermes configuration on the host.

#### Load and swap models on this computer

In the desktop app, a saved loopback endpoint on a local gateway has a **Local commands** button. Give Iris an absolute path to a trusted executable for **Start**, **Stop**, or both (an `.exe` on Windows). Enter each command's arguments as you would on a command line — for example `--model "path/to/model.gguf" --port 8080` (JSON arrays of strings such as `["--model", "demo/model"]` are also accepted). **GPU exclusivity group** defaults to `default` so models sharing one GPU will not run at the same time; use different group names if servers can coexist, and optionally enter a TCP port used by another GPU application. Choose **Save local commands**. These settings are stored on this computer alongside the Iris configuration. Use **Remove local commands** to clear them.

In chat, select a managed model. If it is already verified as ready, Iris applies the normal model choice. Otherwise, review **Load & Switch** or **Swap**, which names the current chat model, any running model in the GPU group, and the requested model. If another app is listening on the configured port, **Cancel** is focused by default and **Load Anyway** explicitly accepts the warning. A ready model with a stop command also offers **Unload**, with its own confirmation.

You can also unload without opening a model picker. Click the **GPU** item in the status bar: under the computer's devices, **Loaded models** lists each managed model that is loaded right now, with **Unload** beside it. The confirmation is the same one the picker shows. While the model stops the panel shows **Unloading…**; then the model leaves the list and the video memory reading above it drops. The list appears only when a managed model is loaded. A loaded model that has no stop command is listed with **No stop command** and no button, and memory used by other programs is shown only as usage. Iris cannot tell which card a model sits on, so on a computer with several GPUs the models are listed once for the computer, below its cards.

If a chat is in the middle of a turn on the model, the confirmation says so, for example **1 chat is using this model right now. Unloading will interrupt its turn.** Choosing **Unload** stops the model anyway and that turn ends with an error; **Cancel** leaves everything as it is. Loading or swapping is different: it still waits until no chat is mid-turn on a model in the same GPU group.

Before a load or swap, Iris checks that no chat is mid-turn on a model of the same GPU group, verifies the current endpoint and model, and checks the GPU group again after confirmation. During a swap it shows **Unloading…** followed by **Starting…**. It waits for the old server's port to close and for the new server to report the exact single model ID before changing the chat's selection. A failed command or unverifiable server leaves the selection as it was and refreshes availability. A change of chat while loading prevents the completed operation from changing the newly opened chat's model.

Local command configuration is available only in the trusted native desktop app for loopback hosts and endpoints. A listening endpoint with an unverified or multiple-model response cannot be managed. `localhost` probes use IPv4 loopback. Keep separate GPU groups for servers that can coexist, and review stale command settings when changing or deleting a profile's endpoint.

### Provider accounts

Hermes can hold several accounts for one provider and moves to the next one when an account hits a rate limit. Iris lets you choose which account is tried first, without restarting the gateway. This needs the `iris-gateway-bridge` plugin on the gateway.

- **Accounts menu in the top bar:** appears when the selected session's agent profile has a provider with more than one account. The button reads **Accounts**; hover it to see the account each provider is using. Click it to see each provider's accounts and their status, then click an account to use it first. On a native connection, the list can load without the bridge, but switching accounts requires the Iris bridge. **Try limited accounts again** clears a rate-limit or quota mark; **Refresh** reloads the list.
- **Settings → Providers & accounts:** signed-in providers with pooled accounts list them directly beneath the provider in choice order (**First choice**, **Second choice**, and so on). A login set up on the gateway itself, outside Hermes's account list, shows a read-only note because it cannot be renamed or switched from Iris. **Signed out on this gateway** means Hermes can no longer use that saved login; the account itself may be fine, and signing in again on the gateway brings it back. Drag **⋮⋮** (or use `↑` / `↓` on the drag handle or on a phone) to set the order they are tried in, **Rename** an account (`Enter` saves, `Esc` cancels), choose **Use now** to put one first (the first one is marked **In use**), and choose **Try limited accounts again** when an account is rate limited or exhausted. To add another account, run the `hermes auth add <provider>` command shown under **Sign in again** on the gateway.

## Workspace rail

The workspace rail is a panel on the right of the chat for the things you work on beside a conversation. It has seven tabs:

| Tab | What it is |
|---|---|
| **Environment** | The session at a glance: folder, usage, changed files and running tasks |
| **Artifacts** | A reader for the files a session produces or mentions |
| **Files** | The file tree of your session's folder |
| **Agents** | Inspect a worker or compare sub-agents above the background task list |
| **Terminal** | A shell on your computer |
| **Sandbox** | A browser or desktop you run yourself, shown beside the chat. The tab appears once you have set one up |
| **Changes** | What a session changed in git, plus your notes for the project |

### Opening, resizing and closing the rail

- **Open or close it:** click the panel button at the top right corner of the chat, at the right end of the chat header, or press `Ctrl+Shift+R`. The button stays in that corner whether the rail is open or closed; **Schedules** has it at the right end of its own header, and the view with no session open has it in the same corner. With one pane open, **×** closes the rail; while split, each pane's **×** closes only that pane. The chat makes room for the rail and takes the space back when it closes.
- **Switch tabs:** click a tab, or focus the tab strip and use `←` / `→`, `Home` and `End`. Outside phone layout, when a pane is narrower than 568 pixels (its default width is narrower than that), only the open tab shows its name, and only while all the tabs still fit beside it. Point at an icon to see its name.
- **Resize:** drag the rail's left edge toward the sidebar. At full width, the rail leaves 480 pixels of chat beside the sidebar, or from the window's left edge if the sidebar is hidden. The rail is never narrower than 320 pixels. Double-click the edge to return to the default 420 pixels. With the edge focused, `←` widens, `→` narrows, `Home` and `End` jump to the narrowest and widest sizes, `Enter` restores the default, and `Esc` cancels a drag in progress.
- **Normal and Wide:** the button left of the **×** switches to **Wide**, which is half the window. Click it again for **Normal**.
- **Tablets and small windows:** when the sidebar, the chat and the rail do not all fit (narrower than about 1120 pixels with a sidebar of the default width), opening the rail closes the sidebar, so an approval stays readable. The sidebar button or `Ctrl+B` then slides the sidebar over the chat until you pick a session or click beside it. Close the rail and the sidebar is back in its place.
- **Phone-sized windows:** narrower than 768 pixels, or shorter than 500, the rail covers the chat instead of sitting beside it, and it cannot be resized. Swipe sideways across the tab strip to see all named tabs. Split and maximize are unavailable. Close it to get back to the chat.
- **Remembered:** whether the rail is open, its width and its tab are restored at the next launch. The **Sandbox** tab is the exception: Iris never starts with it open. If it was the tab you used last, the rail starts closed and the panel button opens the Sandbox in the session you are in.
- **The Sandbox tab belongs to the chat session:** the rail's open state and tab are the same for every session, except for **Sandbox**. It is open only in the sessions you opened it in (or where Iris opened it for an agent). Switch to another session and the rail is as it would be without the Sandbox: on its other tab if you had the rail open on one before you went to the Sandbox, otherwise closed. Switch back and the Sandbox is there again, on the same sandbox. See [Using the Sandbox tab](#using-the-sandbox-tab).
- **Closed means off:** while the rail is closed, nothing in it is loaded or running. Closing it ends its shells and unloads the sandbox. A sandbox is also unloaded while you look at a session that does not have the Sandbox tab open.
- **Session-based tabs** (Artifacts, Files, Agents, Changes, and the Terminal's start folder) follow the chat session you have open. With Schedules on screen, they behave as if no session is open.

### Sub-agents and @model routing

Follow delegated work from the pills under a reply, the floating work pane, or **Agents** in the workspace rail. All three open worker details in **Agents**. Worker inspection and control require a native connection.

- **Sub-agent pills in the chat:** each sub-agent appears under the reply that delegated it as a slim rounded pill in its model's colour, showing the model's logo and name followed by its task (`Fable 5.2 · Audit theme colors for contrast`), so two workers on the same model can be told apart at a glance (a worker with no known task shows the model name alone). A sub-agent that has been asked for but has not started yet shows **Waiting to start…** and a timer, with no ring of light. While it runs, a ring of light orbits its logo and the pill shows what it is doing in plain language (such as **Reading transport.ts**, **Searching files**, or **Running tests**) where there is room and a running timer; when it returns, the orbit stops and the pill shows a green dot and how long it took (a red dot with **Failed** or **Needs approval**, or an amber dot with **Stopped**, when it did not finish). Hover a pill to read the full task and status. Titles and status lines are shown as plain text, without the prompt's own labels, markdown marks, or raw tool code.
- **Work pane over the chat:** one pane for what runs beside this chat: its sub-agents and its background tasks. When either starts, a compact rounded glass pane slides out from the middle of the chat's right edge, over the transcript and independent of the workspace rail. With both, it is headed **Work in this chat** and lists **Agents** first and **Background tasks** under them; with one of the two, it is just that list.
- **Sub-agents in the pane:** the header shows the sub-agents' logos (a ring of light orbits the ones still working), a count such as **2 agents working**, **1 working · 1 returned** or **2 agents returned** (a sub-agent still waiting to start counts as working, and ones that failed or were stopped are counted apart, as in **1 returned · 1 failed · 1 stopped**), and a **Compare** button when there are two or more. Under it, each sub-agent is a compact row: logo, its task on the first line with the elapsed time, and under it the model name together with what it is doing now or how it ended and in how many steps (**Fable 5.2 · Returned · 2 steps**). When a sub-agent has no known task, the model name sits on the first line and the status or activity alone below.
- **Latest run first, earlier runs tucked below:** in a chat where the agent has delegated more than once, the pane lists only the latest run: the sub-agents started from the most recent reply that delegated. The header's logos and count describe that run alone, so **4 agents working** means four are working now. An older run that still has a sub-agent working stays listed with it, so nothing in progress is hidden. Finished older runs are behind one line under them, **Earlier in this chat (N)**, where N is the number of sub-agents in them. Click it to open the group: each run has its own small heading, such as **Run 2 · 1 returned · 1 failed**, the most recent first, and its rows work like any other (click to open the stream, right-click for the menu). Click the line again to close the group. Opening an earlier sub-agent from its pill in the chat opens the group for you, so its marked row is in view. The count on the tucked pane includes any sub-agent still working, in whichever run.
- **Background tasks in the pane:** commands this chat's agent left running in the background, even with the rail closed. Their heading is **Background tasks** followed by the quiet status count (such as **· 1 running**, **· 1 running · 1 paused**, or **· 3 finished**). Each compact single-line row shows a small spinning ring while running (or a pause, check, stop, or red × mark once ended), a plain-language title (an explicit leading `# ...` comment label if the command includes one, or an automatic description such as **Dev server (port 5173)** or **Running tests**; hover to see the raw command, status, and latest output), and the elapsed timer. Active tasks sit at the top; when active tasks are running alongside completed ones, finished tasks fold neatly into a collapsible **▸ N finished** footer row that expands inline on click. Select any row to open **Agents** and follow that task’s output below the worker list or stream.
- **Background tasks and running sub-agents in the session list.** A session with a background task still running (or paused) shows a small blue `>_` mark beside its age in the left Sessions pane, and a session with active sub-agents shows a small orbiting-ring icon with the running count beside it (and alongside `>_` when both are active), even after the parent turn has finished. Hover either mark to open a compact floating glass tooltip naming the active count—and for sub-agents, a per-model breakdown with model-tint dots (such as **4 subagents running**, **3 × Gemini 4 Neon**, **1 × Opus 5.6**). Both marks stay steady when hovering the row swaps the relative age to `⋮`, and disappear once the background task or sub-agents finish (and stop animating under reduced motion).
- **Making room.** Use the small chevron buttons at the right end of the pane's header to collapse its lists (`⌄` / `⌃`) or tuck the whole pane into the right edge (`›`). While tucked, a slim pull-out pill lip stays on the edge with a small spinner and the number of sub-agents and tasks still going, or a quiet `‹` chevron when nothing is. Click it to bring the pane back; clicking a sub-agent's pill in the chat does too. The pane stays open after the work finishes. Iris remembers that you tucked it, including after a restart, until the agent starts a new run of sub-agents or a new background task. More sub-agents joining the same run leave it tucked. Background tasks alone never cover the messages: when the window is small, the chat is wide or a panel is open, they start as the small count at the edge. Click the count to open the list and **›** to put it back. On a phone the pane is a number beside the chat's title instead; tap it to open and close the pane.
- **Height of the pane:** the pane is as tall as its rows, and scrolls only when the rows would not fit between the top and the bottom of the chat. To set the height yourself, drag the short bar on the pane's bottom edge (it appears when the pointer is over the pane); the pane stays centred, so both edges move. With the keyboard, `Tab` to the bar (**Resize the work pane**, or **agent pane** or **background tasks pane** when it has only that list) and press `Down` or `Up` to make the pane taller or shorter, `Home` for the shortest and `End` for the tallest the chat allows. The height you set is kept for every chat and after a restart, between about two rows and the height of the chat. Double-click the bar, or press `Enter` on it, to go back to fitting the rows.
- Select a pill or a worker in the pane to open **Agents** and see that worker above the background tasks. Select another pill or floating row to switch workers. Use **← Roster**, press `Esc` inside the stream, or select the same pill or floating row again to return to the list. Leaving **Agents** or changing chats ends the inspection.
- **What the stream pane shows:** it reads like a small chat with that one sub-agent.
  - **Header:** the model's logo (the ring orbits while it works), the sub-agent's task on the first line (falling back to the model's name when no task is known), and under it the model's name together with **Working**, **Returned**, **Failed**, **Stopped** or **Needs approval** and the elapsed time.
  - **Assigned task:** the task the agent gave it, as a bubble at the top. A long task is cut to a few lines; **Show the whole task** opens it.
  - **Needs approval:** a sub-agent that reached a command needing your approval cannot ask for it from the background, so it ends there. The pane says so under the task: *This sub-agent reached a command that needs approval, and a background sub-agent cannot ask for one. Ask the parent chat to run that step itself.* Ask the agent in the main chat to run that step, where the approval card can reach you.
  - **Reasoning:** what the sub-agent is thinking now, or its last reasoning once it is done.
  - **Tool calls:** the steps in order, each one light line with the tool, what it was called on and how long it took. A running step has a spinner, a finished one has a check, one that failed has a red **!**, and one whose result was never recorded (for example because the sub-agent was stopped in the middle of it) has a **–**. Click a step to open the same readable step view used in the main chat (diffs for file edits and new files with **Open file** and **See in Changes** when in the chat's changes, plain command/read/search output, tidy key-value fallback, and a **Show raw data** toggle), and click it again to fold it. Only the step in progress and the last three finished ones are listed; the older ones are folded into one line that counts them by tool, such as **18 completed steps (11 read_file, 7 search_files)**. Click that line to list them all. A step you have opened stays listed while newer steps fold around it. While the sub-agent runs, a last row, **live log**, opens its own output as it is written; if the log cannot be read again, the row says so above the last lines it read.
  - **Long runs:** the pane reads the newest part of a long run first, so the latest steps and the real final answer are what you see. **Show earlier steps** above the list reads the part before it.
  - **Returned output and multi-turn replies:** the sub-agent's answer, formatted like a reply in the chat. While it is still running you see a status pill with what it is doing instead. When you steer a running sub-agent or reply to a finished one, each **Steer** or **Follow-up** message and its reasoning, tool calls and reply stay in chronological order in the stream.
  - **Following along:** while a sub-agent runs, the pane keeps its newest step in view. Scroll up to read something and it stays where you put it; scroll back to the end, or click **Jump to latest**, and it follows again. When the answer arrives it is shown from its first line. A sub-agent that had already finished opens at the top.
- **Steering, replying and stopping:** while a sub-agent runs, the bottom of the stream pane has a **Steer** field and a **Stop** button. Type a correction and press `Enter` or **Steer**; the sub-agent reads it on its next step, and the pane tells you whether the gateway took it. **Stop** ends that sub-agent only. The field is disabled until the sub-agent has started and can take steering, and while a **Stop** is on its way. Once a sub-agent finishes (**Returned**, **Failed**, or **Stopped**), the same box switches to **Reply to \<model\>…** with a **Reply** button (and right-clicking a finished sub-agent's pill or row offers **Reply…** to open the stream and focus it). Sending a reply continues that sub-agent on its existing conversation and streams its follow-up steps live; if you were mid-typing a steer when it finished, your text stays in the box ready to send as a reply. Replying to finished sub-agents requires the native session connection with `iris-gateway-bridge` `0.16.0` or newer and a Hermes version with sub-agent continuation support. Closing the pane and opening it again never leaves the buttons stuck on **Sending…** or **Stopping…**.
- The pane keeps its compact rows when you select an item. In **Agents**, the stream and background tasks scroll independently. An empty section leaves more room for the other. Opening a task keeps the selected worker in view, and switching workers keeps the task open. Refreshing tasks keeps the current output open. If a gateway temporarily stops reporting a task, **Stale** marks the last known state. Task controls become available again when the gateway confirms the task.
- **When something is not available:** over the legacy HTTP API the stream pane shows what Iris saw happen, with a note, and no Steer, Stop or live log. Without the `iris-gateway-bridge` plugin, sub-agents from before a gateway restart may have no stored steps or output to show. If the gateway restarts while the pane is open, the pane keeps what it had, says it could not read, and catches up by itself when the gateway is back; **Retry** asks at once.
- **Agents tab in the rail:** lists every sub-agent of the open session (live and completed, including after restarts when the `iris-gateway-bridge` plugin is installed) as the same compact rows, with **Refresh** and **Compare**.
- **Background tasks:** below the sub-agents, the Agents tab lists the commands agents left running in the background (a dev server, a test run, a build). **This chat** shows the tasks started from the open session; **All profiles** shows those of every agent, each with its agent and a link that opens the chat that started it. A row shows a plain-language title (hover for the full command), its state, how long it has run and its latest line of output. Select the row or **Output** to see the full command and recent output in place. Completion notices in the chat also name the specific background tasks that finished so they are easy to distinguish from servers still running. It follows a running task until you scroll up (**Jump to latest** returns to the end) and **Refresh** reads it again. **Pause** and **Resume** appear where the gateway can suspend the process; **Stop** terminates the process and everything it started, after Iris asks for confirmation. Finished tasks stay under **Show finished** for as long as the gateway keeps them (about half an hour). Selecting one from the floating list expands this group. A task that finishes while you watch stays open until you close its output. While Agents is visible, Iris checks every five seconds during a turn so new commands appear even if the list started empty. Checks continue while a task is running or paused or a gateway is connecting. Background tasks need a host on the Hermes session connection with a current `iris-gateway-bridge` plugin; on other hosts the section says what is missing, and under **All profiles** the agents that cannot be asked are named below the list.
- **Compare sub-agents:** when a session has two or more, click **Compare** beside the pills, in the work pane (also while a stream is open) or in the Agents tab to read their final answers or full transcripts side by side (`Esc` closes). It opens with a column for every sub-agent of the current run, running or finished; up to four are in view, fewer in a narrow window, and you scroll sideways to the others. A run that has only one is shown beside the most recent earlier sub-agent. A sub-agent that finishes keeps its place, and one that joins the run while the view is open is added at the end. To compare an earlier run, right-click one of its rows or pills and choose **Compare…**, which puts that sub-agent first. While a sub-agent works, its column shows what it is doing now, its latest thought, its last steps and its latest message; its answer takes their place when it is done. The heading counts both groups, as in **10 in this run · 22 earlier**. **Add worker** adds a column for a sub-agent not yet shown and **✕** removes a column, down to two. Each column's picker lists this run first and the others under **Earlier in this chat**, every sub-agent on one short line (model, status, duration and the start of its task; the full task is the tooltip): open it with a click or `Enter`, move with the arrow keys, `Home` and `End`, choose with `Enter`, and close it with `Esc` or a click elsewhere. Choosing a sub-agent that another column shows swaps the two. Final answers are formatted as in the chat: headings, lists, tables and code.
  - **Look:** the view is a glass panel over a dimmed, blurred chat, and follows the **Menu transparency** setting like every other floating surface. Each column's heading is washed in its model's colour, with a thin bar of that colour along the top, the model's logo (a ring of light orbits it while that sub-agent works) and the model's name.
  - **Status pill:** beside the name, a pill says how the sub-agent stands, in words and with a coloured dot: green **Returned**, red **Failed** or **Needs approval**, amber **Stopped**, the Iris violet with a pulsing dot for **Working**, and no colour for **Queued**. The same logo and dot are in front of each entry of the column's picker. The words are always there, so the colour is never the only sign.
  - **Figures:** under the picker, small chips give the time taken, the number of tool calls (when there were any) and the tokens read and written (**12.4k in · 3.1k out**, when the gateway reported them).
  - **Copy:** each column has its own **Copy**, which copies that sub-agent's answer as written (its last reply, or its summary when no reply is stored), whichever view is showing. The button is dimmed, with the tooltip **Nothing to copy yet**, while the sub-agent has written nothing; placeholder text such as **Still working…** is never copied. It reads **Copied** for a moment afterwards, or **Copy failed** when the clipboard is not available.
  - **Full transcript:** each column opens on the newest 200 rows of its sub-agent's transcript. When there is more, **Load earlier** at the top of the column reads the 200 rows before them and keeps your place; the button goes away once the start is reached, and a failed read says **Could not load earlier messages. Try again.**
  - **Keyboard:** focus moves into the view when it opens, stays inside it (`Tab` and `Shift+Tab` wrap round) and returns to what opened it when it closes. **Final answer** and **Full transcript** are tabs: with the focus on one, `Left`, `Right`, `Home` and `End` switch between them. Each column's text can take the focus, so the arrow keys and `Page Up` / `Page Down` scroll it.
- **Per-worker `@model` routing:** Installing or syncing `iris-gateway-bridge` leaves each profile's `delegation.backend` untouched. To enable **By `@model` in chat (`iris_models`)**, pick it under **Settings → Agents → \<agent\> → Models → Advanced → How sub-agents pick a model** or click **Enable `@model` routing** when using an `@model` mention in chat; you can switch back to `default` or another backend there at any time. Type `@` in the composer to pick any configured model and insert an `@model:<provider>/<model>` chip so the agent delegates that worker to that exact model, failing closed if a model is unknown or unauthenticated.
- **Model mentions in drafts and sent messages** — Pick a model from the `@` list to insert a pill at the cursor. Keep typing after it, or use Backspace immediately beside it to remove the whole mention. In the composer and after sending, each recognised `@model:` mention appears as a rounded pill in that model's colour, with its logo and readable name (for example **Opus 5.5** for `@model:anthropic/claude-opus-5-5`). Every mention the composer's `@` list offers becomes a pill: a model of any connected provider, a custom one included, and a named route, which is shown under its own name with the logo of the model it runs. So does a model Iris recognises by itself. Hover a pill to see the identifier as you typed it. A pill is selected as a whole, by dragging over it, double-clicking it or selecting the message around it, and copying always gives the original `@model:...` text. A screen reader reads a pill as part of the sentence: the maker and name of the model, and the provider or route behind it. A mention of something the agent does not offer, a mistyped one, or one that runs straight into a bracket (`@model:name(…)`) stays as the plain text you wrote. The chips above the message box while you type follow the same rules as the pills after you send: text that would not become a pill (two mentions run together, a mention run into a bracket, a malformed identifier) is not offered as a chip either.

### Environment tab, split panes and maximize

The workspace rail's first tab is **Environment**, summarizing the active session in one view:

- **Environment:** gateway connection status, active project folder, and one-click **Instructions** (`AGENTS.md`, `CLAUDE.md`) and **Memory** (`MEMORY.md`, `USER.md`) buttons that open directly in **Artifacts**.
- **Pinned in** *project***:** the documents you [pinned](#artifacts) to this chat's project, newest first, with the agent and the day. Click one to open it. **×** unpins it; the file itself is never deleted. If a file was moved, renamed or deleted, the entry says **File not found** and stays until you remove it. **Refresh** checks again.
- **Connectors & MCP, Skills Used, Changed in this chat, Outputs and Background Tasks:** live counts, diff stats (`+added / -deleted`), and one-click links into Artifacts, Changes or Agents. **Changed in this chat** lists the same files and figures as **This session** in the [Changes tab](#changes); the whole project is there under **Repo**. Use **Customize sections (`⋮`)** at the top right of the tab to show or hide individual sections.
- **Context & Usage drill-down:** click the **Context & Usage** row (or **Context & Usage details** in the composer's context ring popover, or a reply's **Usage** pill) to inspect the full stats grid, export the whole chat, every saved message from the first one on, as JSON (**Export session**), or expand **Raw messages** (collapsed by default so it costs nothing until opened).
- **Split panes (`Ctrl+\`) & Maximize:** click **Split right pane** (`Ctrl+\`) in the rail header to show up to two independent panes side by side (for example **Environment** alongside **Artifacts**; opening files from Environment targets pane 2 automatically). While split, each pane has its own **×** button (**Close left pane** / **Close right pane**) — and **Close pane** in its active tab's right-click menu — to close that pane and keep the other open; `Ctrl+\` or the Split button also closes the split. To close the entire workspace rail while split, use the rail toggle button beside the chat header, `Ctrl+Shift+R`, or **Close workspace rail** in a tab's right-click menu. Click **Maximize** to expand the right rail over the center chat column while keeping the left session sidebar visible, and click **Restore** to return to your saved width.

### Artifacts

**Opening a file.** Click a file in a reply, or use **Open in Artifacts** in the [Files](#files) tab. In a reply, Iris recognises:

- a link to a file, such as `[the guide](docs/sessions.md)`, or a link to a full path;
- a file path written as code, such as `src/main.ts`, `src/main.ts:12` (the line number is ignored) or a full path;
- a file name alone, such as `config.json`. Iris looks for it in the session's working folder, visible subfolders, and normal dot-folders (such as `.claude/` or `.github/`, while still skipping `.git`, build folders, and secret folders like `.ssh`). When one match sits shallower than deeper copies, clicking opens it directly; if several tie at the same depth, Iris asks which one to open;
- a file chip (a reply's `MEDIA:` line) for a format listed below. Other chips still open in the file's own app.

Iris checks file names and paths against the session's working folder before styling them, so only openable files appear as purple pills with an icon. Example names, deleted files, secret files, commands, settings and other values written as code stay gray pills and have nothing to open.

The file opens in the Artifacts tab, opening the rail if it was closed. A path that is not a full path is looked up in the session's working folder. Links to web addresses are unaffected.

| Format | How it is shown |
|---|---|
| Markdown (`.md`, `.markdown`) | Rendered, with tables, highlighted code blocks and Mermaid diagrams. Pictures beside the document are shown, and a link to another file opens it as another artifact. |
| Web page (`.html`, `.htm`) | The page itself, with a **Preview / Source** switch. The page may run its own scripts but is isolated from Iris: it cannot read anything in the app, open windows or navigate away. Pages up to 25 MB are shown, so a report or album with its pictures inside it opens here. **Source** leaves out the embedded pictures and fonts of a page over 2 MB and says how large each one is; **Copy** still copies the whole page. Files the page refers to by a relative address (its own images, styles or scripts) are not loaded. |
| Images (`.svg`, `.png`, `.jpg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.ico`) | On a checkered backdrop, so transparent areas show. **Fit** scales the picture to the pane; **100%** shows it at real size with scrolling. |
| PDF (`.pdf`) | In the built-in PDF viewer, with its own page, zoom and search controls. |
| Code, data and diffs (`.ts`, `.js`, `.rs`, `.py`, `.go`, `.json`, `.toml`, `.yaml`, `.css`, `.sql`, `.sh`, `.diff`, `.patch` and many more) | Read-only, with line numbers, language colours, a language badge and **Copy**. A file with an extension Iris does not know is shown as plain text if it is text. Very large files are shown without colours. |

**The shelf.** Every file you open in a session gets a pill at the top of the tab. Click a pill to switch to it, or its **×** to close it. Each session has its own shelf, which holds up to 12 files (the oldest makes room) and is kept until you quit Iris.

**Comments.** Tell the agent what to change by pointing at it.

1. Select words in a Markdown, text or code file and click **Add comment**. In a change opened from the [Changes](#changes) tab, click a line instead, or move between the line numbers with the arrow keys and press `Enter`.
2. Write your comment and click **Save** (`Ctrl+Enter`). It stays under the words or the line, with **Edit** and **Remove**.
3. **Add to message**, at the bottom right, moves all comments on that file into the message box, as a numbered list with the words you marked. You can still change the text there. Nothing is sent until you send it.

Iris reads the file again before it adds your comments. If the file has changed, it shows the new version and says so; a comment whose words are gone moves to the top. Check them and click **Add to message** again. Comments wait with their file, also when you close it or the rail, until you quit Iris. Web pages, pictures and PDFs take no comments.

**Pin.** Click **Pin** above a file to keep it for the whole project. It is then listed in **Environment**, in every chat of that project, also after a restart. A pin is a link, so it always opens the file as it is now. Click **Pinned** to take it back. A change (diff) cannot be pinned, and a chat without a project or folder has no **Pin**. If you give the project another folder in Settings, its pins move along.

**Reload** reads the file again, so you see what an agent changed since you opened it. Clicking the file in the chat again does the same. **Copy** copies the file's text.

**Opening or saving a file outside Iris.** The buttons at the end of the tab's header take the file out of Iris. They are also offered when a file is too large to preview or has no viewer.

- **Open in browser** opens a web page in your default browser. There it is an ordinary page, no longer isolated the way it is in the tab, so use it for pages you trust.
- **Reveal in folder** shows the file in the file manager.
- **Download** saves a copy. It takes the place of the other two when the file is on another computer or you use Iris in a browser or on a phone.

**When a file cannot be shown, the tab says why:**

- **File not found:** it was moved, renamed or deleted.
- **This path cannot be opened:** for example, the path is relative and the session has no working folder to look in.
- **File too large to preview:** text files are read up to 2 MB; web pages, images and PDFs up to 25 MB. Open or download the file instead.
- **No preview for this kind of file:** archives, programs, office documents, audio, video and other binary files.
- **This file is not opened here:** Iris does not open files that usually hold passwords or keys. That covers `.env` files, anything inside `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker` or `.git`, saved sign-in files such as `.netrc` and `.npmrc`, private key files such as `id_rsa` or `*.pem`, the settings and sign-ins in a Hermes folder such as `config.yaml` and `auth.json`, and the files in which Iris keeps its own keys. Open such a file in another program. Files on a network share (`\\server\share\…`) are not opened either, nor are links that lead to one. Files on a mapped network drive open as usual.

**Agents on another computer.** The file is read on the computer the agent runs on. That needs the optional `iris-gateway-bridge` plugin, version 0.6.0 or later, on that host's gateway. Without it the tab shows **This host cannot show files yet**. Web pages over 2 MB and **Download** need version 0.11.0 or later; with an older one the tab says to update it. After installing or updating the plugin and restarting that gateway, click **Try again**.

### Files

The file tree of the folder your session works in. It starts at the session's working folder, or at its project's folder when the session has none. Switching sessions switches the tree. A session with no folder at all shows a note instead.

**Browsing.**

- Click a folder to open or close it. Iris reads a folder only when you open it, so a large project opens as quickly as a small one.
- The path bar shows where the tree starts. Click a folder in it to start the tree there instead; **…** stands for the folders above. The house button takes you back to the session's folder.
- **Refresh** (the circular arrow) reads the open folders again, which is how you see files an agent just created. The tree is also read again each time you come back to the tab.
- Keyboard: `↑` / `↓` move, `Home` / `End` jump, `→` / `←` open and close a folder, `Enter` or `Space` opens, and `Shift+F10` or the menu key shows the row's menu.

**Hidden items.** `.git`, `node_modules`, `target` and `__pycache__` are hidden, as are files your system marks as hidden. Click the eye button to show them, greyed. Other dot files, such as `.gitignore`, are always listed.

**Finding a file.** Type part of a name in **Filter files by name**. Iris searches the whole folder, including folders you have not opened, and lists up to 200 matches with the folder each is in. Several words narrow the search (`models test` finds `src/lib/agentModels.test.ts`). Dependency and build folders are not searched, nor are folders that usually hold keys, such as `.ssh`. Press `Esc` or click the **×** to return to the tree as you left it. Clicking a folder in the results shows only that folder.

**Git status.** In a git repository, a dot at the end of a row marks a change: amber for modified, green for added (new and staged), violet for untracked (new, not yet added). A folder carries the dot of what is inside it. Point at a dot to read its meaning. Use **Refresh** after an agent has worked. Outside a repository, or without git, there are no dots.

**Row actions.** Point at a row for its buttons, or right-click for the [full menu](#right-click-menus):

- **Open in Artifacts:** shows the file in the Artifacts tab. Clicking a file does this for formats Iris has a viewer for. A file of an unknown kind is only selected by a click; this button tries it as plain text.
- **Open in browser** (menu, web pages only) opens the page in your default browser instead.
- **Attach to chat:** adds the file or folder to the message you are writing, as if you had picked it with the paperclip. Nothing is sent until you send it.
- **Copy relative path** (row button) copies the path below the tree's top folder. **Copy path**, the full path, is in the menu.
- **Reveal in file manager** (menu) opens the folder, or the folder a file is in. For a folder, the menu also offers **Show only this folder**.

**Open in the file manager** (the arrow button at the top) opens the folder in Explorer, Finder or your Linux file manager. It works in the desktop app for folders on this computer. Otherwise the button is greyed and says why. On a Mac, a folder that macOS could take for a program is selected in Finder instead of opened.

**Agents on another computer.** The files are listed on that computer, which needs the `iris-gateway-bridge` plugin, version 0.8.0 or later. Without it the tab shows **This host cannot list files yet**. Install or update the plugin, restart that gateway, and click **Try again**.

**Not listed.** Folders that usually hold passwords or keys (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`) and folders on a network share. On Windows, a link to a share is listed by name and does not open. A folder with more than 2,000 items shows the first 2,000 and says so.

### Changes

**Changed files.** The upper part uses a **This session** / **Repo** toggle in the header so unrelated files in a busy repository do not crowd out the conversation's own edits:

- **This session** (default) lists only the files created, edited, patched, moved or deleted during the currently open conversation (including live edits as a turn runs). Iris scans up to 20 pages (4,000 messages) of history and notes when the list may be incomplete. When a file is also modified in the session's git repository, it shows its git letter and **+N −M** line counts; clicking it opens its unified diff in the Artifacts tab. Files touched in a non-git folder, outside the repository root, or without a difference from the last commit stay listed with a quiet badge (**W** created, **E** edited, **R** moved, **D** deleted) and a **file**, **committed**, **no current change** or **deleted** tag. **committed** means the commit is confirmed by git's own output in this conversation; an undone edit, and a commit Iris cannot confirm (made elsewhere, or without saying which files it took), read **no current change**; clicking a readable file opens it directly in the Artifacts tab. When the current session has not changed any files yet, the empty state notes whether the repository has uncommitted files from outside this session and offers a one-click **switch to Repo** link.
- **Repo** shows up to 2,000 uncommitted and untracked files that differ from the last commit in the session's git repository, staged or not (clearly labelled **Repository**). A session working in a sub-folder still lists the whole repository.

The summary strip shows the branch, the file count for the active scope, and the **+added −deleted** totals for the files shown in that scope.

Each git-tracked row shows a letter for the kind of change, the path with its folder dimmed, and **+N −M** lines (or **binary**):

| Letter | Meaning |
|---|---|
| **M** | Modified |
| **A** | Added |
| **D** | Deleted |
| **R** | Renamed |
| **C** | Copied |
| **?** | New and not yet added to git |
| **!** | In conflict |

**Seeing a diff or file.** Click a git-changed row to open its diff in the Artifacts tab as "*name* (diff)", with the line numbers of the old and the new version and removed and added lines in different colours. Click a line to [comment on it](#artifacts). Click the file again later to see the current diff. In **This session**, clicking a file without a git change opens its workspace preview in the Artifacts tab (deleted files show a brief notice instead). To see a changed web page itself instead of its diff, right-click it and choose **Open in Artifacts** or **Open in browser**.

**When the list is updated:** when you open the tab, as file-mutating tools finish during a run, when a turn of the session finishes, and when you click **Refresh**. Iris does not poll in the background, so click **Refresh** after you change files or commit yourself.

**The tab only looks.** It never stages, commits, discards or changes anything in the repository. The Files and Changes tabs also run no program that a project's own git settings name, so opening a project you do not know is safe in this respect. That has four effects:

- **Filters** set up in the project itself (git-crypt does this, for example) are left out: such a file can show as modified after it was only saved again, and its diff compares the stored form with the file on disk. Filters from your own git settings, such as Git LFS, work as usual.
- **Submodules** are listed when anything inside them changed. To see which files, open a session in the submodule's folder.
- **Partial clones:** contents that were never downloaded are not fetched, so line counts or a diff can be missing.
- **Repositories that lead to another computer (Windows):** if the git files, a submodule or a junction of a project lead to a network share, the tab shows **Not a git repository**. Links that git only lists, and ignored folders further down, do not matter.

**When there is no list, the tab says why:** **This session** shows **No files changed in this session** (and still lists session edits in non-git folders). **Repo** reports **No changes**, **Not a git repository**, **No project folder**, **Git is not installed** (install git, then click **Refresh**), **Changes are not available for this host**, **Host not reachable**, or **Could not read the changes**. That last one includes the reason, for example a repository folder owned by another user, or a project whose settings name another folder as its working folder.

No diff is shown for a file that usually holds passwords or keys, for a file that was renamed from one, or for a diff larger than 2 MB. Such a file is still listed by name.

**Agents on another computer.** The list comes from that host, which needs the `iris-gateway-bridge` plugin, version 0.7.0 or later, and git installed there. Install or update the plugin, restart that gateway, and click **Refresh**.

**Scratchpad.** The lower part is a note for the session's project: to-dos, prompts you reuse, commands. Plain text or Markdown.

- **One note per project.** Every session of a project shows the same note. A session in **Unassigned** has none.
- **Saved automatically.** Shortly after you stop typing, the header shows **Saving…** and then **Saved**. Leaving the box, closing the rail or quitting Iris also saves.
- **Kept outside your project.** Notes are stored with your Iris settings, in a `notes` folder next to `config.json`, one `.md` file per project. They never appear in git and are never sent to an agent or gateway, including for sessions on another computer. When you use Iris in a browser, notes are kept on the computer running the Iris web server.
- **If a note cannot be saved,** your text stays in the box with **Try again**. If a note cannot be read, the tab says so and offers **Try again** instead of an empty box, so your note is never overwritten. A note holds up to 1 MB.

### Terminal

A real terminal on your computer. It is part of the desktop app only; browsers omit the **Terminal** tab from the rail tab strip (showing a desktop-only note only if explicitly requested).

- **Where a shell starts:** the working folder of the session open in the chat (or its repository folder). With no session open, or for a session that has no folder, it starts in your home folder. Point at a sub-tab to see its folder and program.
- **Which shell:** on Windows, PowerShell 7 if installed, otherwise Windows PowerShell. On macOS and Linux, your login shell.
- **More than one:** the first time you open the tab, one shell starts. **+** opens another in the folder of the session open at that moment. Click a sub-tab to switch, or use `←` / `→` on the sub-tab strip. Shells keep running while you look at another sub-tab or rail tab. Up to 16 shells can run at once.
- **Closing:** the **×** on a sub-tab, or `Delete` on a focused sub-tab, ends its shell immediately, with anything running in it. Closing the rail or quitting Iris ends every shell. Nothing is restored at the next launch; if the rail was left on the Terminal tab, one fresh shell starts.
- **When a shell ends on its own** (for example after `exit`), its sub-tab stays open, marked **(ended)**, with the exit code on the last line. If every sub-tab is closed, **New shell** starts one.
- **Clear** empties the screen and scrollback of the shown terminal.
- **Send selection to chat:** select text with the mouse, then click **Send selection to chat**. The text is added to the end of your message as a code block, and the cursor moves to the message box. Nothing is sent. The button is off until text is selected and a session is open.
- **Copy and paste:** `Ctrl+C` copies when text is selected and interrupts the program when nothing is. `Ctrl+Shift+C` always copies. `Ctrl+V` pastes.
- **Shortcuts:** while you type in a terminal, keys go to the shell, so Iris shortcuts do not fire. `Ctrl+Shift+R` still closes the rail, and that ends its shells.
- **Sessions on another computer:** the tab says the agent runs elsewhere. Shells open on your computer, in your home folder. Opening a shell on the remote host over SSH is not available.
- **If a shell does not start,** the sub-tab says why (for example, the session's folder no longer exists on this computer) and offers **Try again**.

### Sandbox

The **Sandbox** tab shows a browser or remote desktop that you run yourself, on this computer or a server. Because it is yours and keeps running, sign-ins and two-step logins stay inside it, not in Iris. Anything you can open at a web address works: a noVNC desktop, a Kasm workspace, a browser in Docker, or another self-hosted remote browser. Iris stores a name, the address, an optional description, where it is shown, and optional tool names. It never stores a password.

#### Start a sandbox on this computer (optional)

This needs [Docker](https://docs.docker.com/get-started/get-docker/) installed and running.

1. Run this in a terminal:

   ```
   docker run -d --name=iris-browser -e PUID=1000 -e PGID=1000 -e TZ=Etc/UTC -p 127.0.0.1:6901:3000 -p 127.0.0.1:6902:3001 -v iris-browser-config:/config --shm-size="1gb" --restart unless-stopped lscr.io/linuxserver/chromium:latest
   ```

   The first start takes a minute or two while the image downloads.
2. Open `http://localhost:6901` in your normal browser. You should see Chromium inside the page. That is your sandbox address.

What the options do:

- `-v iris-browser-config:/config` keeps the browser profile in a Docker volume, so sign-ins survive restarts and updates.
- `-p 127.0.0.1:6901:3000` makes it reachable at `http://localhost:6901` from this computer only. `-p 127.0.0.1:6902:3001` does the same for `https://localhost:6902`.
- `--restart unless-stopped` starts it again after a reboot. `docker stop iris-browser` stops it, `docker start iris-browser` restarts it, and `docker rm -f iris-browser` removes it (the volume stays until you remove it too).
- This browser has **no password of its own**. Keep the `127.0.0.1:` part unless you have put your own sign-in in front of it.
- If the picture stays blank, use `https://localhost:6902`. It has a self-signed certificate, so Iris opens it in its own window.

#### Use a sandbox on a server

Run your remote browser as its own documentation describes, behind HTTPS with a sign-in (for example, a reverse proxy with a certificate and a password). Before adding it, check that:

- you can open it in a normal browser from the computer Iris runs on, at an `https://` address;
- its certificate is trusted by your computer (a self-signed one works only in its own window);
- it allows being shown inside another app, if you want it inside the rail. The connection test reads the `X-Frame-Options` and `Content-Security-Policy: frame-ancestors` headers and tells you.

#### Connect it in Iris

1. Open the rail (`Ctrl+Shift+R`) and click **Set up a sandbox** on the card in **Environment**, or in **Artifacts** while nothing is open there. The **Sandbox** tab opens with a three-step setup, and stays in the rail once you have saved a sandbox. To hide the card, use **Customize sections (`⋮`)** in Environment. In **Settings → Sandboxes**, the first setup is called **Connect your first sandbox**. Once you have one, use **Add sandbox** to add another.
2. Pick a starting card: **Self-hosted VPS / noVNC** (`https://sandbox.example.com/vnc.html`), **Kasm Workspaces** (`https://kasm.example.com/`), **Local Docker Browser** (`http://localhost:6901`) or **Custom URL**. Replace the example host name with yours. **Don't have one yet?** shows the Docker command with **Copy**.
3. Check the name and address, click **Test connection**, then **Save sandbox**. If you save without testing, Iris tests first.

Only `http://` and `https://` addresses are accepted, up to 2,048 characters, with no user name or password in them. If the test says the sandbox is not reachable, nothing is saved until you fix the address or click **Save anyway**.

#### Inside the rail or in its own window

| The test finds | Where Iris shows it |
|---|---|
| Nothing that forbids it | Inside the rail |
| `X-Frame-Options: DENY` or `SAMEORIGIN` | Its own window |
| `Content-Security-Policy` with `frame-ancestors 'none'`, `'self'`, or a list without Iris | Its own window |
| A certificate your computer does not trust | Its own window |
| A plain `http://` address (not `localhost`) while you use Iris over `https://` in a browser | Its own window |

A sandbox set to its own window shows an explanation, **Open in dedicated window** and **Try showing it in the rail**. If a sandbox that used to work in the rail starts refusing, the tab offers **Open in dedicated window** and **Always use its own window**. You can also change **Where it is shown** when you add or edit a sandbox.

#### Using the Sandbox tab

The bar at the top has, left to right:

- the sandbox name, or a list when you have several;
- reachability (**Reachable**, **Not reachable**, **Checking…**), checked when the tab opens and about every 30 seconds while it is on screen;
- **Reload**;
- **Wide** / **Normal rail width**;
- **Open in dedicated window** (one window per sandbox; clicking again brings it forward);
- **Open in external browser**;
- **Disconnect** / **Connect** (for sandboxes shown in the rail);
- **Manage sandboxes in Settings**.

The footer shows the address and **Keep connected when I switch tabs**. It is on by default, so the sandbox stays loaded while you look at another tab. Switch it off to disconnect when you leave the tab and reconnect when you return; the choice lasts until you quit Iris. Closing the rail always unloads the sandbox. A sandbox with an address Iris cannot use shows **Open Settings**.

The Sandbox tab is open per chat session:

- **Opened where you use it:** clicking **Sandbox** opens it for the session on screen only. So does opening the rail with the panel button or `Ctrl+Shift+R` when the Sandbox was the tab you used last.
- **Other sessions do not show it:** when you switch to a session that does not have it open, the sandbox is unloaded. The rail is closed there, unless you had it open on another tab (Files, for example) before you clicked **Sandbox**: that tab is shared by all sessions, so it is what the other session shows. New sessions start without the Sandbox.
- **It comes back:** switching back to a session that has it open shows the Sandbox tab again with the sandbox you had selected there. The sandbox is loaded again at that moment; because it runs where it is hosted, its pages and sign-ins are as you left them. Each session remembers its own selected sandbox.
- **Another tab in the same session:** looking at Files or another tab in that session keeps the sandbox loaded behind it, as **Keep connected when I switch tabs** says. Come back to that session later and click **Sandbox** to see it again.
- **Yours or the agent's:** a Sandbox tab that you opened stays until you close it. One that [an agent's tool opened](#open-the-sandbox-when-an-agent-starts-using-it) closes by itself when the agent is done. To keep such a tab, click **Sandbox** at the top of the rail, or choose a sandbox in its list: from then on it is yours.
- **A live view, whoever is using it:** the tab shows the sandbox itself, not only what this chat's agent does there. When several agents or jobs share a sandbox, you see whichever is using it now.
- **Closing ends it:** closing the rail in a session closes the Sandbox for that session and unloads it. Other sessions that have the Sandbox in front keep it.
- **Not kept across restarts:** after you quit and reopen Iris, no session has the Sandbox open. Click **Sandbox** again where you need it.
- **Dedicated windows are separate:** a sandbox opened in its own window stays open whichever session you look at.

#### Open the sandbox when an agent starts using it

1. **Settings → Sandboxes → Edit** on the sandbox.
2. In **Open when an agent uses these tools (optional)**, enter tool names separated by commas. Part of a name is enough: `remote_browser` covers every tool with `remote_browser` in its name. Case and punctuation do not matter.
3. In **Close when an agent uses these tools (optional)**, enter the tool the agent calls when it is done with the sandbox, `remote_release` for example, in the same way.
4. Click **Save changes**.

When the agent in the chat you are looking at starts one of those tools, the rail opens on the **Sandbox** tab with that sandbox selected and connected. This happens once per reply: if you close the rail, it stays closed until the agent's next reply uses the sandbox again. Chats you are not looking at never open it, and it opens for that chat only: other chats keep the rail as it was. A sandbox set to its own window shows its **Open in dedicated window** button; Iris never opens a window by itself. Leave the first field empty to open the sandbox only yourself.

The tab that opened for an agent closes again, also in a chat you are not looking at:

- **When the agent gives the sandbox back:** one of the tools in the second field has succeeded. If the tool fails, the tab stays. If the agent uses the sandbox again in the same reply, the tab opens again, unless you had closed it yourself. A tool that matches both fields only closes.
- **When the agent forgets to:** a later reply in that chat has ended without using the sandbox. The tab stays at the end of the reply that used it, because the agent may be waiting for you to sign in or look at something there. With the second field empty, this is the only rule.

The rail then returns to what the other chats show: closed, or open on another tab. If you were looking at another tab, only the sandbox behind it is unloaded.

**If an agent never gives the sandbox back, another job can start using it, and you see that job's work in this chat until a later reply closes the tab.** The same goes when Iris cannot tell that the sandbox was given back: a gateway that runs several tools in one call names only the first of them, and when the connection was lost during a reply, Iris waits for the next one.

#### Managing sandboxes (Settings → Sandboxes)

- **Add sandbox** opens the three-step setup.
- **Test connection** runs the test again. If the result differs from the saved choice, Iris saves the new one and says so.
- **Rename** changes only the name. **Edit** changes name, address, description, tool names and where it is shown; the address is tested again before saving.
- **Remove** asks first and removes only the entry in Iris. The sandbox keeps running where it is hosted, and an open sandbox window stays open until you close it.

Sandboxes are saved in the `sandboxes` list of your config file:

```json
"sandboxes": [
  {
    "id": "workstation-sandbox",
    "name": "Workstation Sandbox",
    "url": "https://sandbox.example.com/",
    "description": "Persistent browser with saved logins",
    "displayMode": "embedded",
    "agentTools": ["remote_browser"],
    "releaseTools": ["remote_release"]
  }
]
```

`displayMode` is `embedded` (inside the rail) or `window` (its own window).

#### If something does not work

- **Not reachable:** open the address in your normal browser on the same computer. If it fails there too, the sandbox is stopped or the address or port is wrong. For the Docker example, `docker ps` should list `iris-browser`.
- **It opens in its own window and you want it in the rail:** read the test's sentence; it names the header or certificate responsible. Change that on the server, then use **Test connection** in **Settings → Sandboxes**.
- **Blank area or error page:** click **Reload**. If it persists, use **Open in external browser** to see what the sandbox reports. A sandbox that passes the test can still refuse to appear inside an app; switch it to its own window.
- **Certificate warning in the sandbox window:** the sandbox's certificate is not trusted. Continue only if it is your own sandbox.
- **Using Iris in a browser:** **Open in dedicated window** opens a browser window. Allow pop-ups for Iris if nothing appears.

## Reading and navigation

Settings lists its pages under four headings — **Iris** (**Appearance**, **Chat**, **Sidebar**, **Notifications**), **Agents** (**Agents**, **Projects**), **Models** (**Models**, **Providers & accounts**), and **Connections** (**Gateways**, **Phone & web** in the desktop app, **Sandboxes**) — with **Shortcuts** and **Updates & about** at the foot of the list. Type in **Search settings** at the top to find a page, any setting (including options inside **Advanced** blocks), or a keyboard shortcut. `↓` and `↑` move through the results, and `Enter` or a click opens the page, expands **Advanced** when needed, and marks the setting for a moment. `Esc` clears the search.

Switches and choice buttons take effect immediately; forms with **Save** or **Add** buttons require that action. Pages that store per-device choices (**Appearance** and **Notifications**) note under their title that their settings apply only on this device. Use Up and Down in the Settings navigation to move between sections. **Esc** steps back from an agent's page to **Agents**, or closes the current popup or Settings.

- **Appearance** (per device):
  - **Theme** offers **System**, **Dusk** (dark) and **Morning** (light) as visual previews. **System** follows the light or dark setting of your computer or phone and switches with it. Iris uses Dusk until you choose.
  - **Menu transparency** offers **Glass**, **More solid** and **Solid**. System contrast and transparency preferences can force solid surfaces.
  - **Chat width** changes the transcript and the message box together: the box is as wide as a long reply, and their edges line up. In a new chat the box takes the full width. Try **Narrow** for short lines, **Wide** for tables and code or **Full** for the widest view. Both shrink to fit when you narrow the window or open a panel.
  - **Chat text size**, **Sidebar text size** and **App text size** are independent and kept per device. **App text size** scales the top bar, status bar, workspace rail, Settings, dialogs and menus (while code views, terminal output and HTML previews keep their own sizing rules), and is applied before the first paint on startup. Use the smaller, larger or reset buttons, or hold `Ctrl` and turn the wheel over the region. Sizes run from 70% to 200% in ten-point steps. Keyboard zoom targets the region you last pointed at or focused.
  - **Status bar** has one **Show the status bar** switch plus **What it shows**, listing all 9 status bar parts (prompt cache, turn tokens, tokens per second, message count, GPU use, account usage, commits behind, Hermes version, and Iris version) in sync with the bar's right-click menu. If figures disappear in a small window, give the strip more room; a phone-sized window shows **Settings → Status** instead.
- **Chat**:
  - **Agent activity** controls tool calls, reasoning and progress: **Folded** (folds activity when work ends), **Open** (stays open), or **Hidden** (only the summary and errors). Manually opened or closed summaries retain your choice.
  - **Message times** puts the send time under your message and the finish time at the top of a reply (hover or focus for the full date). **Token count on replies** shows the clickable Usage pill on assistant replies.
  - **New sessions**, **Session names**, and **After a restart** (**Continue interrupted sessions**) also live here.
- **Sidebar** holds **Grouping**, **Ordering**, **Order**, **Project order**, **Session list density** (two-line **Comfortable** or one-line **Compact** rows), **Open the sidebar on**, and **Smart Folders**.
- **Notifications** (per device) holds the alert permission check, **Send test alert**, and the three alert switches.

### Right-click menus

Right-click shows the actions of what is under the pointer, in an Iris menu. `Shift+F10` or the context-menu key opens the same menu for the focused item; the arrow keys, `Home`, `End` and `Enter` operate it, and `Esc` closes it. Where nothing applies, no menu appears.

| Right-click on | Menu |
|---|---|
| A message | **Copy message**, **Copy as Markdown** (agent replies), **Quote in reply**, **Save request** ([messages you sent](#saved-requests-and-ideas)), **Fork from here** ([when available](#message-actions-copy-usage-pill-and-fork-from-here)) |
| Selected text in the conversation | **Copy**, **Quote in reply**, **Ask about this in a new session** (a new session with the same agent, its message starting with the quote) |
| A code block | **Copy code**, **Send to terminal** (puts the code on the command line of the Terminal tab), **Save as file…**, then the message's items |
| A file or folder path in a reply | **Reveal in file manager**, followed by the message actions. A web page also has **Open in Artifacts** and **Open in browser**. For a file name without its folder, open the file first: the Artifacts tab has the same actions |
| A web link | **Open in external browser**, **Copy link** |
| A picture in the conversation | **Open preview**, **Copy image**, **Copy image address** |
| An attached file in the conversation | **Open preview**, or **Open** for a file in a reply. A web page has **Open in Artifacts** and **Open in browser** |
| The message box | **Cut**, **Copy**, **Paste** (copied files and pictures become attachments), **Paste as plain text**, **Select all**, **Upload files**, **Take a screenshot** |
| Any other text field (search, Settings) | **Cut**, **Copy**, **Paste**, **Select all** |
| The model button under the message box | **Switch model…**, **Set as default for** the agent, **Add to favorites** or **Remove from favorites** |
| A session in the sidebar | [Session actions](#session-actions) |
| A project heading in the sidebar | **New session here**, **Rename**, **Change folder…** (opens the project in Settings), **Open folder in Files**, **Move up** / **Move down** (on touch/phone), **Collapse others**, **Remove project**. A heading that is only a folder name has **New session here**, **Collapse others** and **Remove from sidebar** |
| An agent chip above the session list | **New session with** the agent, **Show only** the agent (or **Show all agents**), **Move left**, **Move right**, **Reset agent order**, **Set default model…**, **Agent settings…** |
| A file or folder in the Files tab | **Open in Artifacts** (files), **Open in browser** (web pages), **Attach to chat**, **Copy path**, **Copy relative path**, **Show only this folder** (folders), **Reveal in file manager** |
| A web page listed in Changes or Environment | **Open in Artifacts**, **Open in browser** |
| The terminal | **Copy**, **Paste**, **Send selection to chat**, **Clear**, **New shell**, **End shell** |
| A shell's tab in the Terminal tab | **New shell**, **End shell** |
| A tab at the top of the workspace rail | **Reload** (Files, Sandbox, Changes, Agents), **Open in dedicated window** (Sandbox), **Close pane** (when split), and **Close tab** for a tab left open behind the one in view or **Close workspace rail** for the one in view |
| The status bar | **Copy usage figures**, and **Hide** or **Show** for each item of the bar |
| A sub-agent pill in the conversation, or a worker in the work pane or the Agents tab | **Open stream**, **Steer…**, **Reply…** (finished workers), **Compare…**, **Copy output**, **Stop** |
| Selected text anywhere else | **Copy** |

An item that cannot be used right now is dimmed; hover it for the reason. The arrow keys stop on a dimmed item too, and a screen reader announces it as unavailable together with the reason; choosing it does nothing. An item that removes or ends something (**Delete**, **Remove project**, **Remove from sidebar**, **End shell**, **Stop**) is last, in red. **Delete**, **Remove project**, **Remove from sidebar** and **End shell** on a running shell ask before they act; **Stop** acts at once, like the **Stop** button of the worker.

- **Remove project** and **Remove from sidebar** take the heading and its sessions out of the project list. The folder and the sessions are kept. See [Removing and restoring a project](#removing-and-restoring-a-project).
- **Close tab** ends what that tab was running (a shell, a page) and frees its memory; the tab starts afresh the next time you open it.
- **Hide** takes one item off the status bar on this computer until you show it again; every item, the message count included, is shown until you hide it. Iris's **Update available** and **Plugin behind** notices cannot be hidden (the **Hermes version** readout can). **Copy usage figures** copies every figure of the open session, hidden or not, and the context window figure shown by the ring beside **Send**.
- **Open stream** opens the worker's stream in **Agents**. **Steer…** opens it with the cursor in its steer field, **Reply…** opens a finished worker to continue its conversation, and **Stop** opens it and stops the worker. **Steer…** and **Stop** appear while the worker runs and need a host with the session connection. **Steer…** is dimmed until the worker takes steering, as its steer field is. **Compare…** is offered only when the session has two or more sub-agents; it opens the comparison on the run of the worker you clicked, with that worker first. If **Copy output** cannot reach the clipboard, a short note says so where the menu was. A dimmed item takes the highlight when the pointer moves onto it, so `Enter` there does nothing rather than running the item the pointer was on before.
- **Send to terminal** leaves one line on the command line for you to run with Enter. Most shells run each line of a longer block as it arrives, so Iris asks before it sends several lines to such a shell. Control characters, which a terminal acts on instead of showing, are left out of what is sent or pasted.
- **Open in browser** opens an `.html` or `.htm` file in your default browser. It is part of the desktop app and works for files on this computer; for a file on another one the item is dimmed. In the browser it is an ordinary page, no longer isolated the way it is in Artifacts, so use it for pages you trust.
- **Save as file…** asks where to save in the desktop app and downloads the file in the browser client. The Sandbox tab shows a web page and keeps the page's own menu.

### Shortcut reference

Open **Settings → Shortcuts** for platform-specific labels. Use Command in place of Ctrl on macOS. Browser or operating-system shortcuts can take precedence, particularly for new windows, closing windows and reloads; use the onscreen controls instead.

| Keys | Action |
| --- | --- |
| `Ctrl+1` / `Ctrl+2` | Sessions / Schedules |
| `Ctrl+K` / `Ctrl+N` / `Ctrl+R` | Search chats, messages, settings and actions / start a session / refresh hosts and sessions |
| `Ctrl+B` / `Ctrl+Shift+R` / `Ctrl+\` | Toggle the sidebar / workspace rail / split or unsplit the workspace rail |
| `Ctrl+,` / `Ctrl+Shift+W` | Settings / cycle chat widths |
| `Ctrl+=` or `Ctrl++`, `Ctrl+-`, `Ctrl+0` | Larger, smaller, reset to 100% |
| `Ctrl+Shift+A` | Jump to the next session waiting for approval |
| `Alt+Up` / `Alt+Down` | Move a focused project group when manual order is available and search is clear |
| `Alt+Left` / `Alt+Right` | Move a focused agent chip among the chips of its host |
| `Enter` / `Shift+Enter` | Send or steer / add a line or continue a list |
| `Ctrl+U` / `Ctrl+Shift+S` | Attach menu / screenshot in a supported open chat |
| `Ctrl+V` / `@` / `/` | Paste content / mention a project path / open the command palette at the start of a message |
| `Up` / `Down`, `Tab` or `Enter` | Navigate suggestions and accept a command or mention. Enter can run a completed built-in command. |
| `Esc` | Cancel renaming or dragging, close a chooser, or dismiss suggestions. A slash command clears; a file mention keeps the typed text. |

## Versions and updates

Use **Settings → Updates & about** to see the Iris build, update channel (**Stable** or **Main (newest changes, less tested)**), and configuration location. **Open containing folder** is a desktop action. **Copy diagnostics** copies a plain-text summary (Iris version, platform, connection mode counts, and recent lines from `iris.log`) without gateway addresses, keys, or local file paths so it is safe to paste into a bug report. The Hermes version belongs to the connected gateway. In **Updates & about** and the status bar, `v0.3.1+28` means the build is 28 commits past `v0.3.1`. Iris omits the count on the release itself or when it can’t verify that release tag in the build’s history.

**Old Browser tab data.** Versions up to 0.4.1 could show a web page beside the chat on Windows. If you used that tab, its sign-ins, site data and extensions are still on this computer, and **Updates & about** shows the folder and its size. **Delete data…** asks first, then removes them. Your usual browser is not affected. Without such data the entry does not appear.

Choose **Stable** for tagged releases (default), or **Main** to follow the latest source. **Check** looks for an update; changing channels alone isn't an install. On Windows, an installed Iris downloads and runs the new installer. On Mac and Linux, **Update available** opens the release page: download the new version and install it over the old one; your settings stay. After that a Mac asks you to confirm the first start again, and can ask once more for the keychain and the microphone. A Main rebuild needs build tools and a copy of Iris that you built and run from its source checkout; a copy installed with the downloaded installer isn't tied to a source folder.

Select **Update available** on the status bar or **Update** in **Settings → Updates & about** to open the update dialog. Review the versions, the steps and the notice about active runs before confirming, or select **Check** to refresh the result. A web update affects the shared server, not just your tab, and only a paired browser can start one: update a server that runs with `--no-pairing` on the server itself.

**Updating other gateways together with Iris.** When other connected gateways will be behind after this Iris update (checked against the target release on **Stable** or target commit on **Main**), the update dialog lists each updatable gateway unchecked by default (opt-in) — for example **Also update Studio Server** — along with a **Select all / Clear all** toggle, so updating Iris never restarts remote gateways without explicit opt-in. One click on **Update** starts Iris's update (with the gateway on this computer keeping its existing sync-and-restart path) and hands off a verified update to each ticked remote gateway before Iris closes or restarts. Each remote gateway waits until none of its agents is working before updating itself, so no work there is interrupted; a gateway that is too old to update itself gets one concise line pointing to its manual steps instead of a tick box. When Iris comes back, the quiet status bar indicator (and **Settings → Status** on a phone) reports how each gateway went — **updated**, **waiting**, or **failed and restored** — and a failure on one gateway never affects Iris or the others. Once every gateway is updated, that notice clears by itself ten minutes later, or at once with **Dismiss** in **Gateways**; a waiting or failed gateway keeps it. You can still update any offline, unticked, or failed gateway individually using its **Update** button in **Settings → Gateways**.

When any connected gateway runs an older copy of the `iris-gateway-bridge` plugin than this Iris build carries, a quiet **Plugin behind · \<gateway\>** button appears in the status bar beside **Update available** (and on **Settings → Status** on a phone); click it to open the update dialog. Iris checks for its own update right then, so you can update Iris from there, and the dialog names the gateways that are behind. **Open Gateways** in the dialog leads to **Settings → Gateways**, where you can review and start a gateway's update (or follow the manual steps for plugins older than `0.14.0`). Nothing appears when all connected gateways are current, offline, or running without the plugin.

**Hermes status and updates.** The plain-text **Hermes v…** item on the right side of the status bar shows the open chat's gateway (or the local gateway when no chat is open) and, when it is behind `stable` and/or `main`, appends the behind count(s) as quiet text (for example `Hermes v1.1.2 · 14 behind main` or `Hermes v1.1.2 · 2 stable, 14 main`). Click **Hermes v…** to open a popover listing every configured gateway (the displayed gateway first, followed by all other hosts) with its running Hermes version and status against both **Stable** and **Main**, plus a link to **Settings → Gateways** (which offers the update command only when a gateway is behind on its own tracked channel, and shows neutral status text when only the other channel is behind; Iris does not install Hermes updates). On a phone, each gateway's **Stable** and **Main** status appears inside the **Gateways** card on **Settings → Status**. Each Hermes checks passively for itself, keeping separate per-channel caches for a day. Dual-channel (`stable` + `main`) reporting uses bridge plugin `0.19.0` or later on both native and HTTP gateways; gateways without it degrade cleanly to single-channel reporting. Right-click the status bar to hide **Hermes version**.

What happens to running chats depends on what the update restarts. The dialog shows at most one notice about them:

- **Only Iris relaunches** (an installer, or a rebuild that leaves the gateway alone): runs keep going on the gateway. Iris re-attaches to them when it opens again, so only the display pauses. The notice is a plain line.
- **The local Hermes gateway restarts** (the update changes `iris-gateway-bridge`, including **Sync & Restart Gateway**): Hermes waits for live chats to finish (up to 30 minutes) unless you confirm **Restart now**, which interrupts running turns. With **Continue interrupted sessions** on, Iris continues interrupted turns once the gateway is back; with it off, the dialog shows an amber warning with **Open Settings** (**Settings → Chat**). If the local gateway restart fails during an update, Iris surfaces the error instead of ignoring it.
- **A run waiting on your approval or answer** is never continued on its own: you answer it again after the restart.
- Background tasks an agent started (a dev server, a test run) may stop or keep running detached from the restarted gateway. Iris lists them before the restart, as described below, and afterwards hands recorded tasks back to the agent (see [Continue interrupted sessions](#resume-active-sessions-after-restarts)).

**Reload UI** refreshes a development window. **Restart Iris** starts an available build; **Rebuild & Restart** builds from source first. **Sync & Restart Gateway** copies the local bridge and restarts the local gateway. With `iris-web`, only a paired browser can restart it. **Restart Gateway** is not a way to fix an incorrect key. If agents on that gateway still have background tasks running, Iris lists them before a restart (also before an update that restarts the gateway) and lets you cancel, stop them first, or continue without stopping them; a restart can end such a task or leave it running where its output can no longer be read. Hermes restarts only between replies: if a chat on that gateway is still mid-reply, the banner says **Waiting for N live chats to finish before restarting** and nothing is stopped yet. The restart runs by itself as soon as they finish; **Restart now** (after a confirmation) interrupts them and restarts at once. Iris gives up after 30 minutes of waiting and says so. A host with a custom restart command offers only the wait. If the gateway is still starting, Iris keeps checking. Don't issue another restart. If a build fails, read the error and check the checkout and build prerequisites before retrying.

### Continue interrupted sessions

<a id="resume-active-sessions-after-restarts"></a>**Continue interrupted sessions** in **Settings → Chat** (under **After a restart**) is **On** by default so updates and local gateway restarts do not leave your active chats stranded:

- **During an Iris update or app restart:** Iris remembers the chat you had open and reopens it automatically when it comes back (without overriding an `iris://` session link you clicked). Any turns still running on your gateways are re-attached automatically so live streaming, tool activity, and status indicators resume without you having to click or send another message.
- **During a local gateway restart (including Sync & Restart Gateway):** Once the gateway is healthy again, Iris checks every session that was active before the restart, clears any stuck interrupted turn state, skips turns that already finished, and sends a single automatic continuation turn preserving each session's model and reasoning effort so work picks up where it left off.
- **Background tasks are handed back:** a gateway restart can stop background tasks an agent left running (a dev server, a file watcher, a long test run) or leave a process detached without readable output. With a native connection and `iris-gateway-bridge`, Iris records up to 8 background tasks per chat (plus a count of any omitted) just before the restart, and afterwards tells the agent which ones were recorded so it can restart what is still needed and leave one-time jobs (a build, an install, a migration) alone; Iris does not guarantee every process restarts. This happens inside the one continuation message an interrupted chat gets; a chat whose reply had already finished gets one short message with just the list. A command that looks like it contains a password or key is not repeated to the agent word for word.
- **Chats waiting for you are never auto-sent:** If a chat was waiting for your tool approval or answer to a question before the restart, Iris skips automatic continuation, re-attaches it so its prompt reappears, and lets you decide.
- **Status feedback:** When sessions are resumed, re-attached, or left paused waiting on your input, Iris shows a quiet, dismissible banner at the top of the workspace summarizing what happened (with a quick link to open any waiting chat). With the setting off, or for a chat waiting on you, nothing is sent; the banner names each chat whose recorded background tasks were stopped (showing a hint or hover tooltip of the task names, excluding withheld commands) with a one-click button to jump straight to each chat without dismissing the banner, so you can ask for them in each affected chat and dismiss the banner when done. Turn **Continue interrupted sessions** **Off** in **Settings → Chat** if you prefer not to auto-continue interrupted turns after a gateway restart. All of this covers restarts started from Iris (an update, a rebuild, **Restart Gateway**, **Sync & Restart Gateway**); a gateway that crashes or is restarted from the command line is not covered.

## Using Iris on the web

Iris also runs in a web browser, on a phone, a tablet or another computer. There are two ways to get there:

- **Your own Iris.** If Iris runs on your computer, turn on **Phone & web** and pair your devices: see [Use your own Iris from a phone or tablet](#use-your-own-iris-from-a-phone-or-tablet). Nothing else is needed.
- **A server someone runs for you.** Open the private address supplied by its operator. The server runs the workspace, not your phone. Its configuration decides which agents and sessions you see. Desktop credentials do not carry over. If you operate the service, see [server setup](TECHNICAL-GUIDE.md#web-server).

Either way the browser shows the same Iris, with [a few differences](#whats-different-in-the-browser).

**For an operator's server, use a trusted, access-controlled connection.** Such a server asks each new browser for a six-digit code the operator gives you, unless the operator turned device pairing off. If Iris says that it does not know the name in its address, the operator has to allow that name ([server setup](TECHNICAL-GUIDE.md#web-server)). When `iris-web` runs behind a trusted local reverse proxy, start it with `--trust-proxy` so pairing lockouts and burst limits track each client's forwarded address instead of treating every connection as loopback (off by default). Without pairing, people who can reach the server can use its agents and change its settings; with it, every paired browser can. The server may store gateway keys in an unencrypted file. Never expose it directly to the public internet or a shared network.

### Use your own Iris from a phone or tablet

If Iris runs on your computer, you can open it from the browser of a phone, a tablet or another computer. It is the same Iris: the same sessions, unread marks and settings.

**Turn it on.** On the computer, open **Settings → Phone & web** and switch it on. The first time, your computer's firewall may ask whether Iris may accept connections; allow it for private networks. **Pair a device** appears right below the switch, followed by **How will you connect?**, **Paired devices**, **Options**, and **Advanced** (where **Port** lives if you ever need to change the port).

**Choose how you connect.** Under the switch, **How will you connect?** looks at what your computer has and offers what works:

- **Private address (recommended).** If Tailscale is on the computer and signed in, **Set up private address** gives Iris an `https` address that only your own devices can open, at home or away, and that a phone can install Iris from. If Tailscale is signed out, or your account does not hand out secure addresses yet, Iris says so and what to do. See [Set up a private address](#set-up-a-private-address).
- **Home network.** Otherwise Iris shows your computer's address on your home network. It works in the browser of a phone or tablet on the same Wi-Fi. It cannot be installed as an app, and it does not work away from home.

**Pair a device.** Only devices you pair can open Iris. Choose **Pair a device**, then either:

- point the device's camera at the code on the screen and open the link it shows, or
- open the address in the device's browser and type the six digits.

A code works once and for five minutes. **Show a new code** replaces it. After five wrong tries a code stops working; after several wrong codes the device is asked to wait before trying again.

**That's it.** The first time a newly paired device opens Iris, it opens straight into your most recently active ordinary chat (skipping archived, sub-agent and scheduled-job chats, while still letting a link or notification that names a chat win; with no chats yet, or if a gateway is still connecting past a brief wait, it shows the new-chat screen). Later openings on that device open on a new chat as usual, and pairing never changes what your computer shows. The device stays signed in, and it keeps its own layout (see [What's different in the browser](#whats-different-in-the-browser)). You do not pair it again unless you remove it, it stays away for more than about a year, or, on the home network, your computer's address or Iris's port changes. If you clear the browser's data, pair it again. Add Iris to the device's home screen to open it like an app (see below).

**Iris keeps running for your devices.** A phone can reach Iris only while this computer is on, you are signed in to it, and Iris is running. So while **Phone & web** is on:

- **Closing the window does not quit Iris.** It keeps running, with an Iris icon in the tray (next to the clock on Windows, in the menu bar on a Mac). The first time, Iris tells you so. Click the icon to open Iris again, or start Iris as usual.
- **To quit,** right-click the Iris icon and choose **Quit Iris**. The same menu can turn Phone & web off.
- **Start Iris when I sign in to this computer** (off unless you turn it on) starts Iris quietly in the tray after the computer restarts, without opening its window.

When Phone & web is off, none of this applies: closing the window quits Iris as it always did, and Iris does not start by itself.

**Your devices.** The same Settings section lists every paired device with when it was paired and last used. **Rename** gives one a name you recognise. **Remove** signs a device out at once, even if Iris is open on it; **Remove all devices** does that for every device. Turning the switch off stops all access and keeps the list, so nobody has to pair again when you turn it back on. Something a device had just asked for gets two seconds to finish; after that it is cut off.

**Keep in mind**

- Iris on the computer has to be running. With a private address the device can be anywhere; on the home-network address it has to be on the same Wi-Fi.
- The home-network address is not encrypted, so use it only on a network you trust, such as your home Wi-Fi. A private address is encrypted.
- Never forward a port on your router to Iris or give it a public address.
- A paired device can do what you can do in Iris: run agents, change settings and read your project files. Pair only devices that are yours, and remove one you lose.
- If the page says the device is not paired, it was removed, the browser's data was cleared, or, on the home network, Iris has a new port: pair it again from the computer.
- Pairing belongs to one browser at one address. What a device sends to sign in is of no use to another program or person that gets hold of it.

### Set up a private address

A private address is a web address for your Iris that only your own devices can open, wherever they are. It starts with `https`, which is what lets a phone install Iris as an app and keeps the connection private.

Iris gets it from [Tailscale](https://tailscale.com), a free app that links your own devices into a private network. Nothing is opened to the internet.

1. **On the computer:** install Tailscale from tailscale.com/download and sign in. A free personal account is enough.
2. **On the phone or tablet:** install the Tailscale app and sign in with the same account.
3. **Once, in Tailscale's settings on the web** (login.tailscale.com, **DNS**): turn on **MagicDNS** and **HTTPS Certificates**.
4. **In Iris:** open **Settings → Phone & web**, choose **Check again**, then **Set up private address**. Iris shows the address and puts it in the pairing code.
5. Pair the phone as usual. Then add Iris to its home screen.

**Remove private address** takes it away again. Turning Phone & web off takes it away too, and turning it on brings the same address back; your devices stay paired. If Tailscale does not allow that, Iris tells you that the address still leads to its port.

**While a private address is in use, Iris answers only through it.** It stops answering on your home network, where the connection is not encrypted. A device that paired at the home-network address pairs once more at the private one.

Your home network stays closed while Iris cannot find the private address, for example because Tailscale is signed out or still starting; Settings says so. To use the home network again, choose **Remove private address**, or **Use my home network instead** when the address cannot be found. If you took the address away in Tailscale yourself, Iris notices when you open this Settings section and tells you that it answers on your home network again.

**If Tailscale wants an administrator.** Tailscale lets only an administrator of the computer change what it shares in some setups (on Windows, once you have shared a file or folder with it; on Linux, until your user is made its operator). Iris then shows the exact command with a **Copy command** button. Open a terminal as administrator, run it once, and choose **Check again**.

**If Iris cannot set it up for you** for another reason (Settings says why), do step 4 by hand. Open a terminal as an administrator and run this, with the port number shown under **Port** in Iris in place of `8760`:

```
tailscale serve --bg --https=443 http://127.0.0.1:8760
```

If you already share something else with Tailscale, use another number after `--https=`, for example `--https=8760`. Back in Iris, choose **Check again**: Iris recognises the address. To remove it, run the same line with `off` in place of the `http://…` part.

> **Never open Iris to the internet.** Do not forward a port on your router to Iris, do not use `tailscale funnel`, and do not put Iris behind any service that gives it a public address. Iris is built for your own devices only. A private address, or your home network, is all it needs.

### Install it on a phone or tablet

Installed, Iris opens from its own icon and fills the screen, without the browser's address bar and toolbar. In a browser tab, Iris offers this itself in a bar at the top: tap **Install** where the browser allows a page to do it, or follow the steps it names for your browser. **Not now** hides the bar on that device.

It needs the secure Iris site: an address that starts with `https`, such as a [private address](#set-up-a-private-address).

| Browser | How |
|---|---|
| Chrome on Android | **Install** in Iris's bar, or the browser menu → **Install and create shortcut** → **Install**. |
| Samsung Internet | **Install** in Iris's bar, or the arrow in the address bar → **Add**. Google Play Protect then says it has not seen this app before: choose **Scan app**, wait a few seconds, then **Install**. Choosing **Don't install app**, or leaving the question unanswered, ends with "Couldn't install web app". If that happens, install with Chrome instead. |
| Safari on iPhone or iPad | **Share** → **Add to Home Screen**. |

A device is paired per browser. If you pair in one browser and install from another, pair that browser too. You still need a network connection. Reopen the site after a server update. Pull down from the top of the session list to refresh. If your device suspends the app, or its connection is too slow to keep up, Iris reads what it missed by itself. A reply that is still being written can pause for a moment while it does. If the gateway no longer has a part, a line in the reply says so until the reply is finished. Check the conversation before sending again.

### On a phone

In a phone-sized window Iris is one column, with controls sized for a thumb.

- **Top bar:** the sidebar button, **Sessions** and **Schedules**, **+** for a new session, and Settings. A session waiting for you shows as a count beside the tabs; tap it to go there, or to see the list when there are several.
- **Sessions:** tap the sidebar button to open the session drawer. The host pills and **Accounts** are at its foot. **Search messages, settings and actions** near the top is what `Ctrl+K` opens on a computer.
- **Menus:** what a right-click offers on a computer opens with a long press: on a session, a project heading, an agent chip, a code block's top bar or the model button. Sessions, project headings and messages also have a **⋮** button. A choice that is not available says why under its name.
- **Moving a project:** open the **⋮** menu of its heading and choose **Move up** or **Move down**.
- **Chat title:** tap it to read the whole title with the agent, host, project, folder and branch. Tap again to close. The small pulsing dot beside it means that the agent is working, or needs your approval when it is amber.
- **Messages:** **⋮** beside **Copy** holds **Quote in reply**, **Copy as Markdown**, **Save request** and **Fork from here**. Select some words first to quote only those, or to ask about them in a new session. Tap the time of a message for its full date.
- **Chat:** replies and the message box take the full width. A wide table or code block scrolls sideways inside the message.
- **Message box:** in a chat it is one line that names the folder and the model. Tap it, or the arrow, to write: the agent, folder and model buttons come back above **Send**; the agent and folder names shorten so that the model stays in view. Tap the chat to make it one line again. It stays open while it holds a message and while an agent works.
- **While an agent works:** **Stop** is the red square at the right end of the message box, always in the same place. Once you type or attach something, **When done** (**Send when done**) and **Steer** appear beside it. At a large chat text size these buttons stop growing where they would no longer fit.
- **What the agent did:** tap a line to see its details. A long tool name is shortened so that you still see what it did and how long it took.
- **Background tasks:** their number stands beside the chat's title. Tap it to open the list and again to close it.
- **Approvals:** **Deny** and **Approve Once** stand side by side in large buttons, with **Always Allow** and **Allow Session** below them. While part of the request is unread, **Show the rest** stands in their place. When you write a reply, **After I answer** (**Send after I answer**) and **Deny & send** stand above the other buttons.
- **Photos and files:** tap **+**, then **Upload photos or images** to take a picture or choose one, or **Upload files** for anything else.
- **Workspace rail:** opens over the whole chat, with the name of every tab; swipe the row of tabs sideways for the rest. Tap **×** to return. In **Files**, the **⋮** at the end of a row opens its actions.
- **Settings:** opens on the list of pages. Tap a page to open it and the arrow at its top left to return to the list. Pages about a mouse or the status bar leave out what a phone does not have. In **Accounts**, **↑** and **↓** change which account is used first.
- **Status:** a phone has no status bar. **Settings → Status** shows the same and more: every gateway and whether it is online (with its bridge plugin status), the figures of the open chat, the GPUs (**Details** lists each one and the loaded models), account usage, and the versions. When an Iris update or a gateway bridge plugin update is ready, a dot on the gear in the top bar says so; **Update available** stands on **Settings → Status** and beside **Status** in the list, and **Plugin behind** stands on **Settings → Status** and beside **Gateways** in the list (**Plugin updating** or **Update failed** beside **Gateways** while an update runs or after one failed).
- **Schedules:** the host, agent and state filters are behind **Filters**, which shows how many are in use.
- **Dialogs** end above the keyboard and scroll inside themselves; the main buttons of longer forms stay in view.
- **On its side:** a phone held sideways keeps the same single column. The message box is one line there also while an agent works, with **Stop** at its end, and the approval buttons are in one row. When an approval or a waiting message leaves too little height, the area scrolls: **Stop** stays in view and you swipe down for the rest.

### What's different in the browser

Chats, approvals, jobs and project views use the server's resources. File paths on your device aren't paths on the server.

| Feature | In the web app |
|---|---|
| **Terminal** tab | Omitted from the rail tab strip so browser/phone users keep full tab-strip width (shows a desktop-only note only if explicitly requested). |
| Sandbox opened in its own window | Opens in a new browser window instead. |
| Attaching a file or picture from your device | Works: **+** → **Upload files** or **Upload photos or images** opens your device's own picker (on a phone: camera, gallery and files), and you can paste a copied picture into the message box or drop files on the chat. Each file is sent to the server first, up to 256 MB, within a staged upload quota of 1 GiB and 500 files (expired files are pruned automatically before rejecting new uploads). Sensitive credential files (such as SSH keys, `.env` files, or auth token stores) are refused. An agent on a different computer from the server receives pictures and small text files directly; other files need the bridge plugin on that agent's gateway, and the chip says so when it is missing. **Paste from clipboard** and **Take a screenshot** are not in the menu, because they would read the server's clipboard and screen. |
| Burst limits | Rapid bursts of uploads or AI actions (sending turns, starting voice sessions, naming sessions, or running scheduled jobs) are rate- and concurrency-limited per paired device (or per client address without pairing) and return a wait-and-retry message when exceeded. |
| Opening a folder or file in your file manager, opening the config folder | Not available. |
| Right-click menus | Sessions, project headings, agent chips, the model button, files, rail tabs, the status bar and sub-agents have the Iris menu. Text, links, pictures and text fields keep your browser's own menu. |
| `iris://session/...` links | Open the desktop app, not the web app. |
| Desktop rebuild | Not available. A server update in About can still interrupt all connected users. |
| Updating Iris, when the browser is connected to Iris on your own computer | Done on the computer. The browser says so if you try. |
| **Settings → Phone & web** (the switch, pairing, the device list, the private address, starting with the computer, port under Advanced) | On the computer only. A paired device cannot pair or remove devices or turn access on or off. |
| A host's **restart command** and **Hermes folder** | Shown, but can be changed only on the computer Iris runs on: in the desktop app, or, for an `iris-web` server, by its operator in the config file. Everything else about hosts, agents and projects can be changed from the browser. |

**"This computer" means the computer Iris runs on.** Folder choosers, local file previews and **Sync & Restart Gateway** act on that computer (your own, with Phone & web; the server, with `iris-web`), not on the device in your hand.

**Everyone shares one Iris.** All browsers connected to the same Iris share its settings, unread markers and live replies. Refresh if a change from another device is missing.

**Each device keeps its own layout.** How a screen is arranged belongs to that device: whether the sidebar and the workspace rail are open and how wide they are, the rail's tab, the text sizes, compact rows, the chat width, the status bar and what it shows, the theme, and menu transparency. Opening the rail or enlarging the text on your phone changes nothing on your computer. A browser remembers its layout itself, so clearing that browser's site data puts it back to the computer's layout. Everything about your work stays the same everywhere and follows you while the devices are open: Smart Folders, grouping and sorting, the order of projects and agents, collapsed groups, favorite models, new-session defaults, saved requests, the host filter, message times and usage, and the update channel.
