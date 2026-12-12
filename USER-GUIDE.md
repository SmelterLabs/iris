# Iris — User Guide

Iris is a fast, lightweight native desktop app for working with your **Hermes Agent** profiles across one or more machines — without running a heavy Electron client.

## What Iris Does

- **One instant window for all your agents and servers:** Switch between agents on your local computer and remote servers in milliseconds over Hermes's `:8642` gateway API.
- **A session sidebar you can organize your way:** Group and order conversations across all your projects and agents, pin the ones you return to, and resize or hide the pane. See [Session Sidebar](#session-sidebar).
- **A workspace rail beside the chat:** A resizable panel on the right with tabs for documents, files, a terminal, a browser and session changes. The **Artifacts** tab reads Markdown, web pages, images, PDF files, code and diffs beside the chat, the **Files** tab browses your session's project folder, the **Terminal** tab runs real shells in that folder, the **Sandbox** tab shows your own remote browser sandbox and the **Changes** tab lists what a session changed and keeps your notes for the project. See [Workspace Rail](#workspace-rail).
- **Full `/skill` autocomplete:** Type `/` in any chat to see and run that agent's installed skills, plus quick session actions (`/new`, `/model`, `/fork`, `/stop`, `/title`).
- **Every model & subscription:** Pick any model from any provider your Hermes gateway reports (subscription providers and local models) per session, and star the ones you use most.
- **Approvals, steering, and crons:** Approve tool calls inline, steer or stop a running turn mid-stream, and pause/resume/run scheduled jobs across all connected hosts.
- **Survives gateway restarts:** Because Iris talks over stateless HTTP/SSE, switching provider accounts or restarting a headless gateway never requires restarting Iris.

## Quick Start (Development)

1. Ensure at least one headless Hermes gateway is running on `:8642`.
2. Install dependencies and launch Iris:
   ```powershell
   pnpm install
   pnpm run tauri dev
   ```
3. *(Optional, recommended for multi-project session grouping)* Install the bundled `plugins/iris-gateway-bridge` plugin into your Hermes home so sessions expose their project folder (`cwd`) and git branch over `:8642` and persist `cwd` on `POST /api/sessions`, and so Iris can browse folders on a host that is another computer. See [plugins/iris-gateway-bridge/README.md](plugins/iris-gateway-bridge/README.md).

## Configuration

Iris stores your hosts, agents, project roots, and UI preferences in `%APPDATA%\iris\Iris\config\config.json` (Windows) / XDG config (Linux/macOS). Gateway API bearer tokens are stored in your OS credential manager (Windows Credential Manager, macOS Keychain, or Linux Secret Service) under service `dev.iris.desktop` — never in plain-text config files.

The full path of the config file on your computer is shown in **Settings → About**, with a button that opens its folder. You do not need to edit it by hand: hosts, access tokens, agents and projects are managed in **Settings**, and every change takes effect at once, without restarting Iris.

## Settings

Click the gear button at the right end of the top bar, or press `Ctrl+,` (`Cmd+,` on macOS), to open Settings. Settings fills the window below the top bar, with the sections on the left. Press `Esc`, click **Close**, or click the gear again to return to exactly where you were: the open session and your place in its transcript are kept, and a running agent keeps streaming while Settings is open.

Most changes apply immediately. When a form has a **Save** button, use it to apply your edits.

- **Appearance**
  - **Chat width:** how wide the transcript and the message box are. They always share one width.
    - **Narrow:** a short line length that is easy to read.
    - **Comfortable:** the standard width (default).
    - **Wide:** more room for tables, code and tool output.
    - **Full:** from one edge of the chat area to the other.

    The width is measured inside the chat area, not the window. Narrow, Comfortable and Wide are upper limits for a centered column. When the chat area is smaller than the limit (a small window or a wide sidebar), the chat uses the width that is there, so in a small chat area all four choices look the same. Press `Ctrl+Shift+W` anywhere in Iris to step through the four widths without opening Settings.
  - **Chat text size** and **Sidebar text size:** how large the text is in the chat (transcript, message box and the session header above them) and in the session sidebar. The two are separate, each from 70% to 200% in steps of 10%, and each has **Reset** to go back to 100%. See **Text Size** below for changing them with the mouse wheel or the keyboard.
  - **Activity detail:** how much of the agent's work (tool calls, reasoning, status updates) the transcript lists. See **Reading a turn** under **Chat Workspace** below.
    - **Compact:** the work is listed while the agent is working and folds into one summary line when the turn ends (default).
    - **Expanded:** the work is listed while the agent is working and stays open afterwards.
    - **Hidden:** only the summary line and errors are shown, also while the agent is working.

    A summary line you open or close yourself stays the way you left it, whatever this setting says.
  - **Show message timestamps:** Show or Hide the small time beside each message in the chat (shown by default). See **Message times** under **Chat Workspace** below.
  - **Session list density:** Comfortable shows two lines for each session, Compact shows one. Compact also makes the status bar slightly shorter.
  - **Menu transparency:** how see-through popup menus, the model picker, the command list of the message box and dialogs are. **Glass** (the default) is frosted glass: what is behind a menu shows only as soft, blurred colour, never as readable text. **More solid** lets just a hint through. **Solid** is fully opaque with no blur, which is also the lightest on the graphics card. If your system is set to reduce transparency effects or to increase contrast, menus and dialogs are always solid, whatever is chosen here. While a dialog is open, the rest of the window is dimmed and slightly blurred.
  - **Status bar:** Show or Hide the line along the bottom of the window (shown by default). See **Status Bar** below.
- **Sidebar** includes the grouping, sorting and project order controls from the sidebar view menu. It also lets you create and edit [Smart Folders](#smart-folders).
- **Agents:** the default model and the fallback models, for all agents and for each agent. See **Agents: Default Model and Fallback Models** below.
- **Sandboxes:** your own remote browsers, shown in the Sandbox tab of the workspace rail: add, edit, rename, remove and test them. See [Sandbox Tab: Your Own Browser or Desktop](#sandbox-tab-your-own-browser-or-desktop).
- **Browser:** where the Browser tab of the workspace rail keeps its data, **Import sign-ins**, which copies sign-ins for sites you choose from your own browser, and **Clear browsing data**, which signs you out of every site there. See [Browser](#browser).
- **New session defaults:** what a new session starts with, and your favorite models (described below).
- **Models & providers:** which model providers each host is signed in to, and how to sign in. See **Settings: Models & Providers** below.
- **Accounts:** the optional account switcher. See **Settings: Accounts** below.
- **Keyboard shortcuts:** every shortcut, grouped by area, with a search box.
- **About:** the Iris app version, build commit and date, **Updates** (choose between the **Stable** release channel by default or the **Main** branch, check for updates, and update on demand), and the location of your config file with **Open containing folder**. When an update is available for your chosen channel, an **Update available** button appears in the bottom-right status bar; clicking it shows what version is available, whether your local Hermes gateway will also need a restart, and what happens next before applying the update. The status bar also keeps the **Iris** app version and connected **Hermes** gateway version clearly separated.
- **Hosts & gateways** and **Agents & projects:** add, edit and remove hosts, access tokens, agents and projects. Both are described below. These are records rather than single switches, so each form has its own **Add** or **Save** button; the change is written and applied the moment you press it.

### Hosts & Gateways

**Settings → Hosts & gateways** lists every host with its live status (online or offline, response time and gateway version), whether an access token is set, and how many agents use it. The status refreshes while the section is open.

- **Add or edit a host:** give it a name and the gateway address, for example `http://127.0.0.1:8642`. Iris warns when an address on another computer uses plain `http`, because the token and your chats would travel unencrypted; you can still save it. For a gateway on this computer you can also set the Hermes home folder, the command Iris runs to restart the gateway, and how long a restart may take (30 to 3600 seconds, default 300).
- **Access token:** Iris only shows whether a token is **Set** or **Not set**. Type the gateway's API key and choose **Set** (or **Replace**); **Clear** deletes it after you confirm. The token goes straight to your system credential store, the field is emptied as soon as you submit it, and the token is never shown again. A host that reads its token from an environment variable shows the variable's name and cannot be changed here.
- **Test connection:** checks the address and token you have typed, before you save. The result says which case applies: the address is unreachable, something answers that is not a Hermes gateway, the gateway is reachable but rejected the token, it is reachable and needs a token, it is reachable but reports a problem, or it is healthy. When you edit an existing host and leave the token field empty, the stored token is used.
- **Remove a host:** removing a host also deletes its stored token. If agents use the host, Iris asks you to either move them to another host or remove them too; it never leaves an agent pointing at a host that is gone.

### Agents & Projects

**Settings → Agents & projects** manages the agents Iris shows and the project folders sessions are grouped under.

- **Agents:** an agent is one Hermes profile on one host. Set its name, color (one of the theme colors, or **Custom** for any color), host, optional profile (leave empty for the host's main profile), and optional default project. For a gateway on this computer, Iris suggests the profiles it finds in the Hermes home; for any host you can type the profile name. Two agents cannot use the same host and profile. Removing an agent only removes it from Iris: its sessions stay on the gateway and return if you add the agent again.
- **Projects:** a project is a name for a folder. Choose the folder with **Choose folder** (see [Adding a Project](#adding-a-project)); the name is filled in from the folder's own name and can be changed. **Default agent** is the agent new sessions in this project start on; leave it on **Automatic** to let Iris work it out (see [Starting a New Session](#starting-a-new-session)). Renaming a project keeps its place in a custom sidebar order, and changing its folder updates agents that had it as their default project. Removing an agent sets the projects that named it back to **Automatic**. When you remove a project that is an agent's default project, choose whether those agents get no default or another project instead.

### Adding a Project

With the sidebar grouped by project, hover the **Projects** header and click **+** to open the **New project** dialog. (**Settings → Agents & projects → Add project** offers the same folder control.)

1. **Choose folder.**
   - *The folder is on this computer* (the host's gateway address is `127.0.0.1` or `localhost`): your system's own folder dialog opens. It starts in the folder you last picked from. Cancelling it changes nothing.
   - *The folder is on another computer:* the system dialog cannot look there, so Iris opens its own folder browser for that host. Click a folder to open it, use the path at the top or the up arrow to go back, **Home** and the drive or root buttons to jump, **Show hidden folders** if you need one, and **Select this folder** when the folder you want is the one shown. Only folders are listed, never files.
   - With more than one host, **Folder is on** chooses which host to look on. It only decides where Iris looks; the project itself is saved as a folder path.
2. **Display name.** Filled in with the folder's name. Change it if you like; a name you typed is kept when you pick another folder.
3. **Add project.** The button is available once the folder has been checked. The project appears in the sidebar at once, selected and scrolled into view, and is saved in your configuration. No restart is needed.

What Iris tells you under the folder:

- **Folder found**, with **Git repository, branch …** when the folder is a git work tree (or **Inside a git repository** for a folder below one), or **Not a git repository**.
- **This folder does not exist**, **This is a file, not a folder**, or that access is denied. The project cannot be added until you choose another folder.
- **This folder is already the project "…"**, with a **Go to …** button that closes the dialog and shows that project instead of adding it twice. If the project is currently hidden by an active agent filter, the notice mentions which filter is hiding it.
- **Not checked** when Iris could not ask the host about the folder. The path is then saved exactly as you typed it.

**Dragging a folder in.** Drag a folder from your file manager onto the Projects list, or onto the open dialog, to choose it. This works for hosts on this computer only, because a dragged folder is on this computer.

**Enter path manually.** Under the folder there is always a collapsed **Enter path manually**. Type the full path (for example `/workspace/demo-app` or `C:\workspace\demo-app`) and press `Enter` or **Use path**. It is checked the same way as a chosen folder.

**Hosts on another computer need the gateway plugin to be browsed.** The folder browser asks the host's gateway, which can only answer when the optional `iris-gateway-bridge` plugin is installed there (see [plugins/iris-gateway-bridge/README.md](plugins/iris-gateway-bridge/README.md)). When it is not installed, or is an older version, Iris says so and shows a path field instead: type the folder's full path as it is on that computer. **Check again** retries after you install or update the plugin.

The same **Choose folder** control is used wherever Iris needs a folder: an agent's default folder (**Another folder…**), another folder for a new session (the folder control beside the composer), the Hermes home of a host, and the account switcher folder.

### Project Folders, Inferred Badges & `Unassigned`

- **Starting a session in a project folder:** Hover any project group in the sidebar and click **+** to open a new session that already has that project's folder. In any new session you can pick another project or folder with the folder control beside the composer until you send the first message (see **Starting a New Session** below).
- **Per-agent default folder (`defaultProject`):** Each agent can have a default project (**Settings → Agents & projects**), stored as the `defaultProject` folder path in `config.json`. When no project folder is selected or in view, Iris falls back to that agent's `defaultProject`.
- **Gateways without `iris-gateway-bridge`:** Stock Hermes `:8642` does not echo or store `cwd` on `POST /api/sessions`. Iris remembers the folder you chose for each created session locally (in `session-folders.json` beside `config.json`) across refreshes and restarts, showing it with the dashed **inferred** tag until the gateway records a real folder. Installing `plugins/iris-gateway-bridge` is recommended so Hermes persists `cwd` directly in its own session store across devices.
- **Inferred project badges:** Older or chat-only sessions may have no working folder recorded in Hermes. If that agent has a `defaultProject` configured, Iris groups the session under that project and marks it with a dashed **inferred** tag so you can tell it was not explicitly recorded.
- **Unassigned:** **Unassigned** means no working folder was recorded for the session and the session's agent has no `defaultProject` configured.

### Starting a New Session

**+ New** at the top of the sidebar and `Ctrl+N` open a blank chat at once, with the cursor in the composer. There is no dialog to fill in first: type and send.

- **What it starts with:**
  - **Project:** the project whose **+** you clicked. With **+ New** or `Ctrl+N`, the project of the session you have open (a session in a subfolder of a project counts as that project); with nothing open, including while you are in Crons or Settings, the **Default project** from **Settings → New session defaults**. Otherwise the agent's default folder, or **No folder**.
  - **Agent, for a project:** the first of these that names an agent: the project's **Default agent** (**Settings → Agents & projects**, in the project's form); the agent whose default project is this project (skipped when several agents share it); the agent of the most recent session in the project; the **Default agent** under **Settings → New session defaults** (or the first agent on the **Default host**). An agent chip selected in the sidebar never changes which agent a project uses.
  - **Agent, without a project:** the agent chip selected in the sidebar, else the saved default agent. `/new` in a chat keeps that chat's agent and project.
  - **If nothing names an agent,** the session opens on the agent of the session you have open, otherwise the first agent, and you pick the right one beside the composer.
- **No pile of empty sessions:** asking for a new session while you are in one for the same project that you have not typed in simply puts the cursor back in it, keeping the agent, folder and model you chose for it.
- **From a project or agent group:** the **+** on a project group, an agent group, or `/new` inside a chat opens the same blank chat with that project or agent already filled in.
- **Agent, folder and model sit in one row under the composer**, next to the **+** (Attach) button. Each is a button showing the current choice; click it (or press `Tab` from the composer, then `Enter`) to change it.
  - **Agent:** lists every agent under its host. Choosing another agent moves the session there. A folder you did not choose yourself follows the new agent's default folder; a folder you chose stays.
  - **Project folder:** shows the project or folder name, or **No folder**. The chooser lists **Agent default** (or **No folder** when the agent has no default folder), your configured projects, **Recent folders** (folders of your latest sessions on that host that are not a project), and **Another folder** with the same **Choose folder** control as everywhere else: the system folder dialog for a host on this computer, the folder browser for a host on another computer, and **Enter path manually**. A folder you browse to is checked first and is only used when it exists.
  - **Model:** the button shows the model’s logo and name, even when you use the agent’s default. It reads **Model** until the name is known. Open the picker in a new session to see whether **Agent default** is selected in the first row.
- **Keyboard:** `Tab` from the composer reaches the **+** (Attach) button, then agent, folder and model. In an open chooser `↑`/`↓` or `Tab` move between rows, `Enter` picks the focused row, and `Esc` closes the chooser. After a pick the cursor returns to the composer.
- **Until the first message, everything can be changed.** Sending the first message creates the session on the gateway with the agent, folder and model shown.
- **After the first message, agent and folder are fixed.** A gateway keeps a session with the agent it was created on and has no way to move it to another folder, so both are then shown as plain labels with a small lock on the folder. Rest the pointer on one to read why. To work in another folder or with another agent, start a new session. The model can still be changed at any time.
- **Title:** a new session is titled from its first message. To name it yourself, type `/title Your title` in the composer or rename it in the sidebar, before or after the first message.

### New Session Defaults

**Settings → New session defaults** chooses what a new session starts with when you press `Ctrl+N` or click **+ New**. Changes are saved as you make them.

- **Default host:** new sessions start on this host. If you do not also pick a default agent, the first agent on that host is used.
- **Default agent:** the agent of a session that is not started from a project, and of a project for which Iris finds no agent of its own. Choosing a host narrows this list to that host's agents.
- **Default project:** the project folder new sessions start in. It applies when the session is not started from a project and no session with a project is open. **Automatic** uses the agent's `defaultProject`.
- **Agent shown at startup:** the agent whose chip is selected in the sidebar when Iris opens, so the session list starts filtered to that agent. **All agents**, the default, opens on every agent as before. This is a fixed choice, not a memory of the last chip you clicked: you can switch to another agent or to **All** at any time, and the next start opens on the chosen agent again. If the host you last had selected in the header does not have this agent, Iris opens on **All** hosts so the agent's chip is on screen. If the agent is later removed, Iris opens on all agents and this setting shows **No longer available** until you pick another agent or clear it.
- **Default model:** this setting has moved to **Settings → Agents**, where it can be set for all agents and for each agent (see **Agents: Default Model and Fallback Models** below). A default model you had saved here is carried over as the default for all agents.

- **Auto-name sessions:** on by default. Iris gives each new session a short name written by a model from your first message (see [Session Names](#session-names)). When it is off, a session shows the start of its first message and Iris makes no automatic naming request.
- **Naming model:** the model that writes those names, chosen with the same model picker. **Automatic**, the first row, lets Iris pick a small, fast model from what each agent's gateway offers; the line under the button says which one that currently is. Naming uses a small number of tokens per session, so a small model is the best fit. A chosen model is used on every gateway that offers it; the others use the automatic choice.

The first four defaults only decide what a new session starts with; you can still change agent, folder and model beside the composer before sending the first message. Starting a session from a place that already implies an agent or project (the **+** on a sidebar group, an agent filter, or `/new` inside a chat) uses that agent or project instead of the default.

If a default points at a host, agent or project that has since been removed, the setting is marked **No longer available** with a **Clear** button. Until you clear or change it, a new session simply starts as if that default were not set.

**Favorite models** on the same page lists the models you starred in any model picker. Use **↑** and **↓** to change their order and **Remove** to unstar one. Every model picker shows favorites in this order, and stars you add or remove in a picker appear here.

### Agents: Default Model and Fallback Models

Open **Settings** and choose **Agents**. This page decides which model a new session starts on and which models stand in when that model cannot answer. (**Agents & projects** is a different page: it is where you add and remove agents.)

**All agents** at the top holds the global settings.

- **Default model:** the model new sessions start on. **Each agent's own default**, the first row of the picker, clears it; the host then decides, as before.
- **Fallback models:** an ordered list of models to try when the current model is unavailable. It starts as one empty picker labelled **Fallback**. **+ Add fallback** adds another (**Fallback 2**, **Fallback 3**, up to ten). Remove an entry with **Remove**; reorder by dragging the handle, with the **↑** and **↓** buttons, or with the arrow keys while the handle is focused. Changes here update agents that already use the global list and whose hosts can accept the change. Keyboard focus follows the model as you move it. An empty global list can coexist with backups configured on individual hosts.

Below that is one card per agent, grouped by host when you have more than one host. Each card has the same two settings:

- **Default model** shows the inherited model or the host default until you pick one for this agent. **Use global** removes the override. Changing a default leaves all fallback lists alone.
- **Fallback models** shows the order Hermes reports for this profile. A compact numbered list marked **inherited** follows **All agents**. **Set for this agent** makes the current list editable just for this agent. **Clear fallbacks** turns off backups for this agent only.
- **Configured directly on the host** means the host has a different list. It already applies. **Edit this list** starts with those models in order and saves each change for this agent. **Keep host list** records them in Iris without changing the host. Lists longer than ten models are shown in full as returned by the bridge and must be edited on the host.
- **Use global** replaces this agent's list with the global models available here. The button shows how many models that gives you or says when it will clear the list. An agent with its own empty list stays separate until you choose **Use global**.
- **Before clearing fallbacks**, Iris names the affected agents and the models they will lose. This includes removing the last entry and changes that leave no global models available on a particular host. **Cancel** leaves the settings and the hosts unchanged.

**Which model a new session gets:** the agent's own default, otherwise the default for all agents, otherwise the model the host is configured to use. A new session shows the result in the model picker beside the composer as soon as its agent's model list has loaded, and follows when you choose another agent there; you can still pick another model, or **Agent default**, before the first message, and what you pick is never replaced. A change on this page applies to the next session you start, without a restart; sessions that already exist keep their model.

**Models a host does not offer.** Each agent's pickers list that host's models. The global pickers combine all reachable hosts. A saved default that is unavailable is marked and skipped. Iris filters new entries for each host and preserves existing custom entries when editing a list. The picker prevents adding the default or the same model twice.

**What a fallback does.** The switching is done by the agent's host (Hermes), in the middle of a turn: when the model in use is rate limited, out of quota, overloaded or no longer available, the host moves to the next model in the list and continues the same turn, without running any tool a second time. Entries it cannot use are skipped, and it never goes back to a model it already tried. When the list is used up the turn ends with an error. The next turn starts on the session's own model again.

- **The list is stored on the host.** It also applies to turns started outside Iris. The optional `iris-gateway-bridge` plugin lets Iris read the list. A read-only host still shows its list. When Iris cannot verify it, the card says so and you can still set defaults.
- **Opening Settings and reconnecting only read lists.** During an update the card shows the last confirmed list. If a save reaches Iris but the host update fails, check the host list and choose the retry action to try again. Clearing still requires confirmation. Offline agents can use **Use global** after reconnecting if their lists differ.

- **You are always told.** A turn that moved to another model gets a quiet line under it in the chat, naming the models that could not answer and the one that was used, or every model that was tried when none could answer. Iris never switches silently.

**Agents that are gone.** Settings saved for an agent you later removed are kept under **No longer available** at the bottom, and apply again if the agent comes back. **Remove** deletes them.

**Offline hosts.** The page opens with your saved values even when a host cannot be reached. That agent's card says **Model list unavailable**, nothing is marked as missing, and the list loads by itself once the host answers again.

### Empty New Sessions

A new session is only kept once it has content. Until you send its first message, a new session exists only in Iris: nothing is created on the gateway.

- **Leaving an empty new session removes it.** If you open a new session, send nothing, and then select another session, start another new session, open Settings or Crons, or close Iris, the session disappears from the sidebar and is not restored at the next launch. There is no prompt and no notice.
- **What counts as content:** a sent message, text in the composer, or an attachment. Text made only of spaces or line breaks does not count. Choosing the model, agent, project folder or a title does not count either.
- **A draft keeps the session.** A new session with unsent text stays in the sidebar with the text intact, and is still there after a restart. If you delete the text again, the session is empty and is removed when you leave it.
- **Attachments keep the session.** A new session that holds only attachments stays in the sidebar and is still there, with its attachments, after a restart.
- **Pinned sessions are never removed.** Pinning a new session keeps it, also across restarts.
- **Until the first message,** a new session shows **0 msgs** and has no **Reload transcript**, **Fork** or **Archive**. If the first message cannot be sent, the text returns to the composer and nothing is left on the gateway.
- **Empty sessions from earlier versions** (untitled, no messages, not pinned or archived) are removed once per agent when Iris starts. Iris first loads each session's message history and deletes it only if that history is confirmed empty; if the host cannot be reached, the session is left alone and checked again at the next launch. Only the 100 most recent sessions of each agent are examined.

Host tokens are normally set in **Settings → Hosts & gateways**. To store one from a terminal instead, without writing it to shell history or disk:
```powershell
$env:IRIS_SECRET_REF = "iris:host:local"
$env:IRIS_SECRET_VALUE = "<your-api-server-key>"
cargo run --manifest-path src-tauri/Cargo.toml --example set_secret
Remove-Item Env:IRIS_SECRET_REF, Env:IRIS_SECRET_VALUE
```

## Session Sidebar

Internal tool calls and delegated workers never appear as separate conversations, even when automated sessions are visible. Their records are not deleted.

The sidebar is laid out like the Hermes Desktop sessions sidebar, top to bottom:

1. **Search** (`Ctrl+K`) with **+ New** beside it. Typing replaces the list with one flat **Results** list of matching sessions; `Esc` or **×** clears it.
2. **Agent chips.** Click an agent to show only its sessions; click **All** to show every agent. Iris opens on **All** unless you choose an agent under **Settings → New session defaults → Agent shown at startup**. The chips stay on one row. When they do not all fit, the row scrolls sideways: turn the mouse wheel over it, click the small arrow that appears at an edge with more chips beyond it, or drag the slim scrollbar that appears while the pointer is on the row. The selected chip is always brought into view.
3. **Pinned.** Pinned sessions are listed here and leave their group below. Shift-click any session to pin or unpin it, or use **Pin** in its menu.
4. **Sessions** (titled **Projects** when grouped by project). Hover the header for **+**, which starts a new session, or opens the **New project** dialog when grouped by project (see [Adding a Project](#adding-a-project)); the filter button next to it opens the view menu.
5. **Smart Folders** appears once you create your first folder.

**Choosing a host.** The host pills at the right of the top bar decide whose agents and sessions the sidebar shows. **All**, the first pill, shows every host and is the starting choice. Click a host pill to show only that host; its first agent is selected, unless the agent you had selected is on that host, in which case it stays selected. Click the selected host pill again, or **All**, to return to every host. Exactly one of the pills is highlighted at any time.

- With **All** selected and more than one host configured, the agent chips are ordered by host, in the same order as the host pills, with the host's name in front of its chips. Hover a chip to read which host its agent is on.
- Iris remembers the selected host across restarts. If that host has been removed since, Iris starts on **All**.
- In a narrow window the host pills scroll sideways in their own space, in the same way as the agent chips, while **All**, the **Accounts** pill and the Settings gear stay where they are.
- If the agent you are filtering by is removed, or moved to a host other than the selected one, the agent filter is cleared instead of leaving an empty list.

**View menu** (the filter button in the Sessions header). Choices apply immediately and the menu stays open, so you can set up a whole view in one pass. With the keyboard: `Enter` opens it, the arrow keys move, `→` and `←` open and close **Grouping** and **Ordering**, `Esc` closes.

- **Grouping**
  - **Updated** (the default): one list by last activity. The most recent run of sessions comes first without a caption, then captions for **Earlier today**, **Yesterday**, **Earlier this week**, **Last week**, **Earlier this month**, and one per earlier month.
  - **Project:** one row per project with its three most recent sessions underneath; **Show all N sessions** lists the rest. Configured projects appear even before they have a session — when filtered to a single agent, configured projects with no matching sessions are tucked into a collapsed **N other projects** drawer at the bottom so you can expand them and start a new session there without leaving the filter. Sessions without a project are under **Unassigned**, always last.
  - **Status:** **Working** (running or waiting for approval), then **Failed**, **Unread** and **Done**. A group with no sessions is left out.
  - **Agent:** one row per agent, with the same three-session preview.
  - **None:** a plain list.
- **Ordering:** **Updated**, **Created**, **Status** (sessions needing you first: waiting for approval, working, failed, unread, read, archived), **Name**, **Project**, or **Agent**, plus **Reverse order**. Ordering applies inside each group. Agent groups are listed with the most recently active first, or alphabetically when ordering by name. For project groups, see **Project order**.
- **Project order** (shown while **Grouping** is **Project**): how the project rows themselves are arranged.
  - **Manual:** the order you arranged by dragging. It never changes on its own. A project you have not placed yet is listed after the ones you have.
  - **Most recent first:** the project with the most recently updated session is on top, then the next, and so on. While **Ordering** is **Name** or **Project** the projects are listed by name instead, and the choice reads **By name**.
  - Switching to **Most recent first** keeps your manual order; switching back to **Manual** restores it exactly. The first time you choose **Manual**, it starts from the order on screen.
- **Compact rows** puts regular sessions on one line. Smart Folder rows keep a second line for the project and agent.
- **Filters:** show **Archived** sessions and **Bot and cron sessions**, which are hidden by default. **Reset to defaults** appears once anything differs from the starting view.
- **Collapse all / Expand all** and **Refresh all hosts**.

**Offline agents.** When an agent's sessions could not be loaded, a banner above the list names it, for example **1 offline (Alpha)**; the sessions of the other agents stay usable. Click **Retry** to try again: the button shows a spinner and **Retrying…** and cannot be clicked again until the attempt is over. The banner disappears when every agent answers; otherwise the button returns to **Retry**. With the system setting for reduced motion switched on, the spinner is a still dot.

**Session rows.** The first line has a status symbol, the title and the time since the last activity. The second line starts with a small folder icon and the project the session works in (with **inferred** when it was not recorded) and its git branch, then names the agent in its color, and ends with the model on the right, shown as its logo and a readable name (see **How models are named** below). A session with no project has no folder icon and starts with the agent. Under a project group header the project is left out, and under an agent group header the agent is; long names are shortened with an ellipsis so that project, agent and model all stay in view. Hover a row to read all of it when the pane is narrow. Hover or focus a row to reveal **Session actions** in place of the time. Right-clicking the row opens the same menu.

**Reload transcript.** To check for messages saved elsewhere, right-click the open chat in the sidebar and choose **Reload transcript**. With the keyboard, Tab to **Session actions**, press Enter, then use the arrow keys and Enter. This action is available only for the open saved chat. Iris keeps your draft and reading position. If the load fails, choose **Retry** above the conversation. `Ctrl+R` still refreshes hosts and the session list.

**Names.** Sessions are named automatically from your first message; see [Session Names](#session-names) below.

**Status symbols.** The symbol in front of a title says what the session is doing. Its color belongs to the state, never to the agent; the agent keeps its own color on the second line. Hover a row to read the state in words.

| Symbol | Meaning |
|---|---|
| Amber diamond, blinking | **Waiting for approval.** The agent needs your answer before it continues. The only symbol that blinks. |
| Red X | **Failed** or **Connection lost.** The run ended with an error, or its connection to the gateway dropped. The tooltip says which. |
| Dim blue dashed ring, slowly turning | **Queued.** Sent, not started yet. |
| Blue brain, pulsing | **Thinking.** |
| Blue wrench, cranking | **Using a tool.** The tooltip names the tool when it is known, for example **Using terminal**. |
| Blue pencil drawing a line | **Writing** the reply. |
| Green speech bubble, with the title in bold | **Unread.** There is something new you have not looked at. |
| No symbol | **Read.** Nothing new and nothing running. |
| Archive box | **Archived.** |

When more than one applies, the one higher in the table is shown. While a session is thinking, using a tool or writing, a soft band of light also moves back and forth across its title. With the system setting for reduced motion switched on, every symbol holds still and the band is off; the shapes and colors alone still tell the states apart. The thinking, tool and writing symbols follow a reply that this Iris window is receiving. A session that is busy somewhere else (started from another client, or by a schedule) shows **Thinking** until it is done.

**Unread sessions.** A session becomes unread when new messages arrive in it while you are not looking at it: it finished in the background, it finished while Iris was not the focused window, or something was added to it from another client. Opening the session marks it read. A session that finishes while it is open in the focused Iris window never becomes unread; if Iris was in the background at that moment, the session is unread until you come back to it. A session that is still working is not shown as unread on its own account.

- Unread is kept **per installation**, on this computer. It is not stored on the gateway and does not follow you to Iris on another computer.
- The first time Iris sees a session (the first launch, a newly added host or agent) the session counts as read, so an existing history does not light up.
- Renaming, pinning or archiving a session does not make it unread.
- **Work started somewhere else shows up by itself.** When another client or another agent's message starts a turn in a session, the session shows the working symbol within a few seconds, and the list is read again when that turn ends, so the session turns unread. It covers turns that reach the gateway through its API (another Iris window, an app, one agent messaging another), not scheduled jobs or chats in Hermes's own terminal and desktop apps. This needs the `iris-gateway-bridge` plugin on that gateway; without it, other clients' activity shows up when the session list is refreshed (`Ctrl+R`, or **Refresh all hosts** in the view menu). Iris does not check while its window is minimized or hidden.

**Marking a session unread or read yourself.** Right-click a session (or use the actions button at the end of its row) and choose **Mark as unread** to flag it as something to come back to. On a session that is already unread the same item reads **Mark as read** and clears it without opening the session.

- A session you marked stays unread until you open it. The mark is kept when Iris is closed and opened again.
- If you mark the session you are looking at, it stays unread while you remain in it. It is read the next time you open it after having gone to another session.
- A session you marked while it is working keeps its working symbol and shows its title in bold; the green speech bubble appears when it is done.
- A new session that has not sent its first message has nothing to read, so the item is not offered there.

**Unread sessions you cannot see.** When a group is collapsed, or some of its sessions are behind **Show all N sessions**, and one of the sessions out of sight is unread, the group's header shows a small green dot after its name. The dot goes away when the session is listed or read.

**Collapsing.** Click the **Pinned** or **Sessions** header, a project or agent row, or a date or status caption to collapse it; a small arrow appears on hover. Collapsed groups are remembered separately for each grouping and stay collapsed after a restart.

**Reordering projects.** With **Grouping** set to **Project**, drag a project row to move it: press on the row, move a little, and a line shows where it will land. Dropping it anywhere on another project, its sessions included, places it before or after that project. Near the top or bottom edge the list scrolls by itself, and `Esc` cancels. A plain click still folds or unfolds the project. From the keyboard, focus a project row and press `Alt+↑` / `Alt+↓`; a screen reader announces the new position. Sessions inside a project keep their order, **Unassigned** stays last, and the order is remembered across restarts.

- Reordering also works with an agent chip or a host selected. The projects that selection hides keep their place.
- While searching, the list is flat and there are no project rows to move.
- Moving a project while **Project order** is **Most recent first** switches it to **Manual**, starting from the order on screen plus your move, and a short note at the bottom of the sidebar says **Project order is now Manual**.

**A list that holds still.** With **Project order** set to **Most recent first**, a project moves up when one of its sessions is updated. Project rows never move while the pointer is over the sidebar, while you are moving through it with the keyboard, or during a drag; the new order is applied when you move away, with a brief slide (no slide when your system is set to reduce motion). The sessions inside a project still update at once. Opening or selecting a session does not count as an update.

**Resizing and hiding.** Drag the right edge of the sidebar to resize it between 240 and 560 pixels; in a narrow window the upper limit is lower so the chat always keeps room. Double-click the edge to return to the default width. With the edge focused, `←` and `→` resize in small steps, `Home` and `End` jump to the narrowest and widest size, and `Enter` restores the default. The button at the left of the top bar, or `Ctrl+B`, hides and shows the sidebar. Width and hidden state are remembered.

### Smart Folders

Use a Smart Folder to keep recurring work out of a project's three-session preview. Iris starts with no rules.

1. Open **Settings → Sidebar → Smart Folders** and choose **Add folder**.
2. Enter a **Folder name**, such as **Nightly checks**, and fill in **Session title starts with**, for example `[Nightly]`. Both fields are required. Iris ignores capitalization and surrounding spaces. Brackets are literal, so `[nightly] Links` matches and `Discuss [Nightly] results` does not.
3. Leave **Also show in regular sessions** off to keep matching sessions out of regular lists, counts, unread dots and project activity order. Turn it on to keep them in both places. Choose **Save**.

Look below the regular list for the new folder. The count follows your host, agent, archive and automation filters. If scheduled jobs are missing, enable **Bot and cron sessions** in the view menu. A closed folder still tells you how many sessions need approval. Click its name or press `Enter` to expand it in the current sort order. Iris remembers your choice and leaves the folder closed when new activity arrives.

Each row shows the original project and agent. Open it to read, reply or approve as usual. A pin takes priority until you unpin it. A session can appear in several folders, and stays out of regular sessions if any matching folder keeps it separate. Search finds each eligible session once, including pins.

Choose **Edit** to change a rule or **Remove** to drop it. Iris immediately applies the remaining rules to existing and new sessions, including renamed conversations. Your open chat stays in place. Removing a folder leaves the conversations and their projects untouched.

### Session Names

Iris names each session for you. A few seconds after you send the first message, a model reads that message (and the names of any attached files) and writes a short title that says what the session is about, for example **Upgrade the app server to the latest release**. The title is in the language you wrote in.

- **While the name is being written**, the row and chat header show **Naming…**. Iris keeps waiting if the gateway sends a temporary name such as **Friendly greeting #2**. Naming runs alongside your message without delaying it.
- **Even a greeting gets just one name.** If the reply finishes while **Naming…** is still showing, the first name can still arrive. Iris never uses the reply or later turns to replace the name you saw.
- **To choose your own name**, use **Rename** in the sidebar or type `/title Your title`. Iris also picks up renames that the gateway identifies as user changes.
- **To ask for a different name**, wait for **Naming…** to finish, then right-click the session and choose **Regenerate title**. This uses the conversation so far. If it fails, the old name stays.
- **If naming fails or times out**, Iris keeps the start of your first message as the title on this device. The sidebar and chat header keep that same text through completion, refreshes and restarts.
- **Older sessions with no name or usable first-message preview** can receive a first name when you open them or scroll them into view.
- **The message count and the time of last activity** in the header and the sidebar now follow a running turn instead of waiting for it to end.

Naming is done by the agent's Hermes gateway, with the providers that gateway is signed in to; Iris never contacts a model provider itself. Each name costs a small number of tokens: usually under 1,000 in and about 15 out, more for a very long first message. Choosing the model and switching naming off are under **Settings → New session defaults**. **Regenerate title** and the naming model need the `iris-gateway-bridge` plugin on the gateway; without it, Iris can still show a first name from Hermes. If the gateway does not say who changed a name, Iris keeps the one already displayed.

## Workspace Rail

The workspace rail is a panel on the right of the chat for the things you work on beside a conversation. It has six tabs: **Artifacts**, **Files**, **Terminal**, **Browser**, **Sandbox** and **Changes**. **Artifacts** is a reader for files (see [Artifacts](#artifacts) below), **Files** is the file tree of your session's folder (see [Files](#files) below), **Terminal** is a shell on your computer (see [Terminal](#terminal) below), **Browser** is a web browser inside Iris with its own sign-ins (see [Browser](#browser) below), **Sandbox** shows your own browser sandbox (see [Sandbox Tab: Your Own Browser or Desktop](#sandbox-tab-your-own-browser-or-desktop)), and **Changes** lists what a session changed and keeps your notes for the project (see [Changes](#changes) below).

- **Opening and closing:** click the panel button next to the Settings gear at the right of the top bar, or press `Ctrl+Shift+R`. The **×** at the top right of the rail closes it too. The chat makes room and takes the space back; nothing in the chat or the status bar moves otherwise.
- **Tabs:** click a tab, or focus the tab strip and use `←` / `→`, `Home` and `End`. When the rail is narrower than 496 pixels, which includes its default width, the tabs show their icons only; point at one to see its name. Widen the rail or switch to **Wide** to see the names.
- **Resizing:** drag the left edge of the rail to any width between 320 and 900 pixels; in a narrow window the upper limit is lower so the chat always keeps room. Double-click the edge to return to the default width of 420 pixels. With the edge focused, `←` widens and `→` narrows the rail in small steps, `Home` and `End` jump to the narrowest and widest size, and `Enter` restores the default.
- **Normal and Wide:** the button left of the **×** switches the rail to **Wide**, half the window, which suits reading a document beside the chat. Click it again for **Normal**, the default width.
- **Narrow windows:** in a window narrower than 768 pixels the rail covers the chat instead of sitting beside it, and cannot be resized there. Close it to get back to the chat. Your saved width applies again in a wider window.
- **Remembered:** whether the rail is open, its width and the tab you were on are saved with your other preferences and restored at the next launch.
- **Closed means off:** while the rail is closed nothing in it is loaded or running.

### Artifacts

The **Artifacts** tab is a reader for the files a session produces or mentions, shown beside the conversation.

**Opening a file.** Click a file in a reply, or in the [Files](#files) tab. In a reply, Iris recognises:

- a link to a file, such as `[the guide](docs/guide.md)` or a link to a full path;
- a file path written as code, such as `src/app.ts`, `src/app.ts:12` (the line number is ignored) or a full path. A bare name with no folder, such as `config.json`, is left as text;
- a file chip (a reply's `MEDIA:` line) for a format listed below. Other chips still open in the file's own app.

The file opens in the Artifacts tab, and the rail opens if it was closed. A path that is not a full path is looked up in the session's project folder. Links to web addresses are unaffected.

**What each format looks like.**

| Format | How it is shown |
|---|---|
| Markdown (`.md`, `.markdown`) | Rendered, with tables, highlighted code blocks and Mermaid diagrams. Pictures and links to other files next to the document work: a linked file opens as another artifact. |
| Web page (`.html`, `.htm`) | The page itself, with a **Preview / Source** switch. The page may run its own scripts but is isolated from Iris: it cannot read anything in the app, open windows or navigate away. Files the page refers to by a relative address (its own images, style sheets or scripts next to it) are not loaded. |
| Images (`.svg`, `.png`, `.jpg`, `.webp`, `.gif`, also `.bmp`, `.avif`, `.ico`) | On a checkered backdrop, so transparent areas show. **Fit** scales the picture to the pane; **100%** shows it at its real size, with scrolling. |
| PDF (`.pdf`) | In the built-in PDF viewer, with its own page, zoom and search controls. |
| Code, data and diffs (`.ts`, `.js`, `.rs`, `.py`, `.go`, `.json`, `.toml`, `.yaml`, `.css`, `.sql`, `.sh`, `.diff`, `.patch` and many more) | Read-only, with line numbers, colours for the language, a language badge and a **Copy** button. A file with an extension Iris does not know is shown as plain text if it is text. |

**The shelf.** Every file you open in a session gets a pill on the strip at the top of the tab. Click a pill to switch to it, **×** to close it. Each session has its own shelf, so switching sessions switches the pills; a shelf holds up to 12 files (the oldest makes room) and is kept until you quit Iris.

**Reload** reads the file again, which is how you see what an agent changed since you opened it. Clicking the file in the chat again does the same. **Copy** copies the text of the file.

**When a file cannot be shown,** the tab says why:

- **File not found:** it was moved, renamed or deleted, or the path was relative and the session has no project folder.
- **File too large to preview:** text files are read up to 2 MB, images and PDF files up to 25 MB. The message gives the file's size.
- **No preview for this kind of file:** archives, programs, office documents, audio, video and other binary files.
- **This file is not opened here:** Iris does not open files that usually hold passwords or keys: `.env` files, anything inside `.ssh`, `.aws`, `.gnupg`, `.kube` or `.docker`, saved sign-in files such as `.netrc` and `.npmrc`, and private key files such as `id_rsa` or `*.pem`. Files on a network share (`\\server\share\…`) are not opened either.

**Agents on another computer.** The file is read on the computer the agent runs on. That needs the optional `iris-gateway-bridge` plugin on that host's gateway, version 0.6.0 or later. Without it the tab shows **This host cannot show files yet** and says so; nothing else in Iris is affected. After installing or updating the plugin and restarting that gateway, click **Try again**.

### Files

The **Files** tab is the file tree of the folder your session works in, beside the conversation.

**Which folder it shows.** The tree starts at the working folder of the session on screen. A session with no folder of its own starts at the folder of its project. Switch to another session and the tree switches to that session's folder; a session with no folder at all shows a note instead.

**Browsing.**

- Click a folder to open or close it. Iris reads a folder only when you open it, so a large project opens as fast as a small one.
- The path bar at the top shows where the tree starts. Click any folder in it to start the tree there instead; the house button takes you back to the session's folder.
- **Refresh** (the circular arrow) reads the open folders again, which is how you see files an agent just created. The tree is also read again each time you come back to the tab.
- With a row focused, `↑` / `↓` move, `→` / `←` open and close a folder, `Enter` opens, and `Shift+F10` shows the row's menu.

**Hidden items.** `.git`, `node_modules`, `target` and `__pycache__` are hidden, as are files your system marks as hidden. Click the eye button to show them, greyed; click it again to hide them. Other files that start with a dot, such as `.gitignore`, are always listed.

**Finding a file.** Type part of a name in **Filter files by name**. Iris searches the whole folder, including folders you have not opened, and lists the matches with the folder each one is in. Several words narrow the search (`app test` finds `src/app.test.ts`). Dependency and build folders are not searched. Clear the box, or press `Esc`, to return to the tree as you left it.

**Git status.** In a git repository, a small dot at the end of a row marks a change:

| Dot | Meaning |
|---|---|
| Amber | Modified |
| Green | Added (new and staged) |
| Violet | Untracked (new, not yet added) |

A folder carries the dot of what is inside it. Point at a dot to read what it means. The dots are read when the tree is, so use **Refresh** after an agent has worked. Outside a repository, or when git is not installed, there are no dots.

**What you can do with a row.** Point at a row for its buttons, or right-click it for the full menu:

- **Open in Artifacts:** shows the file in the [Artifacts](#artifacts) tab. Clicking a file does this for the formats Iris has a viewer for. A file of a kind Iris does not know is only selected by a click; the button tries it as plain text. Archives, programs and other binary files cannot be opened.
- **Attach to chat:** adds the file or folder to the message you are writing, exactly as if you had picked it with the paperclip. Nothing is sent until you send the message.
- **Copy relative path** (the row button) copies the path below the tree's top folder, such as `src/app.ts`. **Copy full path** is in the right-click menu.
- For a folder, the menu also offers **Show only this folder** and **Open in the file manager**.

**Open in the file manager** (the arrow button at the top) opens the folder in Explorer, Finder or your Linux file manager. It works for folders on this computer in the desktop app; for an agent on another computer, and in Iris opened in a browser, the button is greyed and says why.

**Agents on another computer.** The files are listed on the computer the agent runs on. That needs the optional `iris-gateway-bridge` plugin on that host's gateway, version 0.8.0 or later. Without it the tab shows **This host cannot list files yet** and says so; nothing else in Iris is affected. After installing or updating the plugin and restarting that gateway, click **Try again**.

**What is not listed.** Iris does not list folders that usually hold passwords or keys (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`) or folders on a network share (`\\server\share\…`). A folder with more than 2,000 items shows the first 2,000 and says so.

### Changes

The **Changes** tab shows two things for the session open in the chat: the files that changed in its git repository, and a scratchpad for your own notes about the project.

**Changed files.** The upper part lists every file that differs from the last commit in the repository the session works in, whether or not the change is staged. A session that works in a sub-folder still lists the whole repository. The header shows the branch, the number of changed files and the lines added and removed in total.

Each row shows:

- a letter for the kind of change: **M** modified, **A** added, **D** deleted, **R** renamed, **C** copied, **?** new and not yet added to git (untracked), **!** in conflict;
- the file's path, with its folder dimmed;
- **+N −M**: the lines added and removed since the last commit. An image or other binary file says **binary** instead, and a very large new file has no count.

**Seeing a diff.** Click a row. The file's diff (what was removed and what was added, line by line) opens in the **Artifacts** tab, with removed lines and added lines in different colours. Click the row again later to see the current diff. Go back to the **Changes** tab to pick another file.

**When the list is updated.** When you open the tab, when a turn of the session finishes, and when you click **Refresh**. Iris does not check in the background, so after you change files yourself, or commit in a terminal, click **Refresh**.

**The tab only looks.** It never stages, commits, discards or changes anything in the repository.

**When there is no list,** the tab says why:

- **No changes:** nothing differs from the last commit.
- **Not a git repository:** the session's folder is not inside a git repository.
- **No project folder:** the session has no folder, or the folder no longer exists.
- **Git is not installed:** Iris asks the `git` program for the changes and could not find it. Install git, then click **Refresh**.
- **Changes are not available for this host:** see **Agents on another computer** below.
- **Host not reachable:** the computer the session runs on did not answer.

A diff is not shown for a file that usually holds passwords or keys (`.env` files, key files, anything in `.ssh` and similar), nor for a diff larger than 2 MB. Such a file is still listed by name.

**Agents on another computer.** The repository is on the computer the agent runs on, so the list comes from that host's gateway. That needs the optional `iris-gateway-bridge` plugin on that gateway, version 0.7.0 or later, and git installed on that host. Without the plugin the tab says **Changes are not available for this host**; nothing else in Iris is affected. After installing or updating the plugin and restarting that gateway, click **Refresh**.

**Scratchpad.** The lower part is a note for the project the session belongs to: to-dos, prompts you reuse, commands, anything you want beside the chat. Write in plain text or Markdown.

- **One note per project.** Every session of the same project shows the same note; switching to a session of another project shows that project's note. A session that belongs to no project (**Unassigned**) has no scratchpad.
- **Saved automatically.** A moment after you stop typing, the header shows **Saving…** and then **Saved**. Closing the rail or quitting Iris saves what you typed last. The note is there again at the next launch.
- **Kept outside your project.** Notes are stored with your Iris settings, in a `notes` folder next to `config.json` (on Windows under `%APPDATA%\Iris`), one `.md` file per project. Nothing is written into the project folder, so a note never shows up in git, and notes are never sent to an agent or a gateway. This is also true for a session on another computer: its note is kept on the computer Iris runs on.
- **If a note cannot be saved,** the tab says so and keeps your text in the box with a **Try again** button. A note can hold up to 1 MB of text.

### Terminal

The **Terminal** tab is a real terminal on your computer, beside the chat. It is part of the desktop app; Iris opened in a browser shows a note instead.

- **Where a shell starts:** in the project folder of the session open in the chat. With no session open, it starts in your home folder. Point at a sub-tab to see its folder and the program it runs.
- **Which shell:** on Windows, PowerShell 7 if it is installed, otherwise Windows PowerShell. On macOS and Linux, your login shell.
- **More than one:** the first time you open the tab, one shell starts. **+** opens another in the folder of the session you have open at that moment, so you can keep shells for different projects side by side. Click a sub-tab to switch; a shell keeps running while you look at another sub-tab or another tab of the rail.
- **Closing:** the **×** on a sub-tab ends its shell immediately, along with anything still running in it. Closing the rail ends every shell, and so does quitting Iris. Nothing is left running in the background, and nothing is restored at the next launch: if the rail was left open on the Terminal tab, Iris starts one fresh shell.
- **When a shell ends on its own** (for example after `exit`), its sub-tab stays open, marked **(ended)**, with the exit code on the last line, so you can still read and copy its output. Close it when you are done.
- **Clear** empties the screen and the scrollback of the terminal you are looking at.
- **Send selection to chat:** select text in the terminal with the mouse, then click **Send selection to chat**. The text is added to the end of the message you are writing, as a code block, and the cursor moves to the message box. Nothing is sent until you send it. The button is off until text is selected and a session is open.
- **Copy and paste:** `Ctrl+C` copies when text is selected and interrupts the running program when nothing is; `Ctrl+Shift+C` always copies. `Ctrl+V` pastes.
- **Shortcuts:** while you type in the terminal, your keys go to the shell, so `Ctrl+N`, `Ctrl+R` and the other Iris shortcuts do what the shell does with them. `Ctrl+Shift+R` still closes the rail (and ends its shells).
- **Colors and resizing:** the terminal uses the colors and the monospace font of the Iris theme, and re-wraps to the rail's width when you resize it.
- **Sessions on another computer:** when the session's agent runs on a remote host, its project folder is not on your computer. The tab says so, and shells opened there start in your home folder on your own computer. Opening a shell on the remote host over SSH is not available in this version.
- **If a shell does not start:** the sub-tab says why, for example that the session's folder no longer exists on this computer, with a **Try again** button.

### Browser

The **Browser** tab is a web browser inside the Iris window, beside the chat: open a page, sign in, and it stays signed in. It is part of the desktop app for Windows. Iris on macOS or Linux, and Iris opened in a browser, show a note in the tab instead.

It is not the same as the **Sandbox** tab below. The Browser tab runs on your computer, inside Iris, with nothing to set up. A sandbox is a browser or desktop you run yourself somewhere else.

- **Opening a page:** type an address in the field at the top and press `Enter`. `example.com` is enough; Iris adds `https://`. Addresses on your own computer and network, such as `localhost:3000`, open with `http://`. Anything that is not an address is searched for on the web. Only web pages (`http://` and `https://`) open here.
- **Toolbar:** **Back**, **Forward**, **Reload** (it becomes **Stop** while a page loads), the address field, and **Open in system browser**, which opens the page you are looking at in your normal browser. Press `Esc` in the address field to put back the address of the page on screen.
- **Sign-ins stay:** the Browser tab keeps its own cookies, site storage and cache in a folder of its own. A site you sign in to is still signed in after you close the rail and after you restart Iris. Nothing is shared with your normal browser in either direction: you start signed out everywhere, and what you do here does not appear there. Some sign-in methods that depend on your normal browser or on a security key may not work here; use **Open in system browser** for those.
- **Links that open a new window or tab** open in the Browser tab itself, in place of the page you were on. Use **Back** to return.
- **Downloads are not saved.** When a page starts a download, Iris cancels it and tells you, with an **Open in system browser** button so you can download the file there. Nothing is ever written to your disk without you seeing it.
- **Other kinds of links** (for example a link that wants to start another app) are not opened; a note names the link.
- **Saving passwords:** the Browser tab does not offer to save passwords. To fill them in, add your password manager as an extension (see [Extensions in the Browser Tab](#extensions-in-the-browser-tab) below).
- **When the page steps aside:** the page is a browser of its own, laid over the Iris window. Whenever a menu, a dialog or Settings needs that space, and while you drag the rail's edge, the page is hidden so that nothing is ever covered, and it comes back exactly as it was. A short note takes its place meanwhile.
- **Keyboard:** while you type in a page, your keys go to the page, so Iris shortcuts such as `Ctrl+N` do not act until you click somewhere in Iris.
- **Closed means off:** switching to another tab keeps the page as it is. Closing the rail closes the page and stops its browser engine entirely; reopening the rail returns to the same address. After a restart of Iris the tab starts empty, with your sign-ins intact.
- **One page:** there are no tabs, bookmarks, history list or zoom controls in this version.
- **Bringing sign-ins from your own browser:** see [Importing sign-ins](#importing-sign-ins) below.
- **Signing out everywhere:** **Settings → Browser → Clear browsing data** signs you out of every site in the Browser tab and deletes its cookies, site storage and cache. Iris asks before it does. The same page shows the folder the data is kept in.

#### Extensions in the Browser Tab

The Browser tab starts without any extension, and Iris never downloads or installs one for you. You can add your own, for example your password manager.

**What you need:** the extension as an *unpacked* folder (the folder that has a file named `manifest.json` directly inside it) or as a `.zip` file of that folder. Many publishers offer one for download, often called the "Chrome" or "Chromium" build; Bitwarden, for example, publishes its browser extension as a `.zip` on its releases page. An extension store page or a `.crx` file is not what is needed.

**Adding one:**

1. Open **Settings → Browser** and find **Extensions**.
2. Click **Add extension from folder** and choose the unpacked folder, or **Add from .zip** and choose the archive.
3. Iris checks it, copies it into its own data folder and lists it with its name and version. The folder or archive you chose is not changed and is not needed afterwards.

The page that is open in the Browser tab **restarts** when you add, remove or switch an extension, because the browser engine can only load extensions when it starts. This closes the Browser tab's browser for a moment, so sign-ins that only last until the browser closes end with it; that includes [imported sign-ins](#importing-sign-ins) of that kind. Sign-ins that a site keeps for longer are not affected. Settings says so before you click and tells you afterwards what happened. If the Browser tab is closed, the extension loads the next time you open it. Some extensions open a welcome page of their own right after they are added; it appears in the Browser tab in place of the page you were on.

**Using one:** a normal browser shows a button for each extension in its toolbar. The Browser tab has one button for all of them instead: **Extensions**, the puzzle piece beside the address field. Its menu lists every extension that is switched on. Click the extension's name to open its pop-up, which opens as a page in the Browser tab (use **Back** to return to where you were), or **Options** for its settings page when it has one. Sign in to a password manager there once, so that it can fill sign-in forms on the pages you open. Badges on a toolbar button and side panels are not shown. While the browser engine is still loading an extension, the menu says so and fills in by itself. **Open in system browser** is not available on an extension's own page, because no other browser has that page.

**Switching off and removing:** the **On** / **Off** switch beside an extension stops it from loading without deleting it. Depending on the extension, it may have to be signed in to again when you switch it back on. **Remove** asks first, then removes the extension and deletes Iris's copy of its files. What the extension itself saved inside the Browser tab, such as its settings or a sign-in, is not cleaned out and may stay in the Browser tab's data. To move to a newer version of an extension, remove it and add the new one. Some extensions carry a fixed identity of their own (a `key` in their `manifest.json`). Such an extension cannot be added a second time while a copy of it is on the list: Iris says which one it is, and you remove that one first. An extension without one is not recognised as the same: adding it again lists it twice, as two separate extensions.

**Clear browsing data** signs you out of every site but leaves your extensions in place.

If Iris refuses a folder or an archive, it says why: most often there is no `manifest.json` at the top level (choose the folder one level further in), or the file is not a `.zip` of an extension. A `manifest.json` that names a pop-up or options page in a way a browser cannot read is refused the same way, with the name of the field. If an extension is listed but the browser engine did not load it, Settings and the **Extensions** menu say so; the engine does not accept every extension.

If the browser engine takes unusually long to load the extensions after a change, Settings says that it is not known yet whether each one loaded, and keeps saying so, also when you close Settings and open it again, until the engine has answered or the Browser tab is closed. The list then updates by itself and marks any extension the engine did not load. If the list cannot be read in the meantime, the note says so and Iris keeps trying.

Before opening a site, Iris checks that extensions you switched off or removed cannot run. An address you type during the check opens once the check succeeds. If the check fails, the Browser tab explains why and disables its controls. **Try again** reopens the last site once the check succeeds. If you clear browsing data or import sign-ins while the tab is closed or waiting for you to retry, Iris uses a temporary blank page, closes it when the task finishes and keeps your address for the next time you open the tab.

If Iris was about to load extensions and their list disappears or becomes unreadable, the Browser tab stops before loading them. Check **Settings** and restore the list if needed, then select **Try again**.

If Iris's list of your extensions is lost (after restoring files from a backup, for example) while its copies of them are still there, the extensions are shown again, all switched off: switch on the ones you want. If the list is there but damaged, even in a single entry, Settings says so and nothing is loaded, changed or deleted.

If the page in the Browser tab cannot start again after a change, Settings says so and still shows the list as it now is: the change itself is saved. Close the workspace rail and open it again to start the page.

#### Importing sign-ins

You start signed out everywhere in the Browser tab. **Settings → Browser → Import sign-ins** copies the sign-ins (cookies) of sites you choose from another browser on this computer, so you do not have to sign in to each one again. It works with Chrome, Edge, Brave, Vivaldi, Opera, Chromium and Firefox on Windows. Saved passwords, history and bookmarks are not copied.

**From Chrome, Edge or another Chromium browser.** These browsers lock their cookie files so that only the browser itself can read them. Iris does not try to open them. It asks the browser, and the browser asks you:

1. In that browser, open `chrome://inspect/#remote-debugging` (in Edge, `edge://inspect/#remote-debugging`) and switch on **Allow remote debugging for this browser instance**. This switch is yours: Iris cannot turn it on and never does. It needs a recent version of the browser (Chrome 144 or later).
2. In Iris, open **Settings → Browser → Import sign-ins**, pick the browser and choose **Read sign-ins**.
3. The browser shows its own **Allow remote debugging?** prompt. Choose **Allow**. Iris connects once, asks for the list of cookies, and disconnects. You have two minutes to answer.
4. Choose the sites (see below) and import.
5. Switch the setting off again in the browser. While it is on, other programs on your computer can ask the browser the same question, and the prompt is the only thing between them and your sign-ins.

**From Firefox.** There is nothing to switch on and no prompt: Firefox keeps its cookies in a plain file, and Iris reads it without changing or copying it. Firefox can stay open. If Iris cannot read the file together with the changes Firefox has not written into it yet, it imports nothing and asks you to try again or to close Firefox first, so that a site you signed out of does not come back. Cookies of container tabs and private windows are not read.

**Choosing sites.** After reading, Iris lists the sites it found, with the number of cookies for each. Nothing has been copied at that point. Every site starts selected; untick what you do not want, or use the filter with **Select none** and **Select all**, which act on the rows shown. Banking, email and sign-in service sites are marked and listed first, because those are the ones to think about twice. Only the cookies of the sites you leave ticked are copied. The rest are dropped from memory when you import, go back or close the dialog, and after ten minutes at the latest. Nothing is saved to a file on the way.

**The result.** Iris lists the sites whose cookies were copied. Reload a page that is already open in the Browser tab to use them.

- **Copied does not always mean signed in.** Some sites tie a sign-in to the browser it was made in (a device-bound session). For those, the copied cookie is not enough and the site asks you to sign in again. Iris cannot tell which sites do this, so the result says "copied", not "signed in".
- **Sign-ins that end when the browser closes** (session cookies, Chromium browsers only) are copied as such: they last until you close the rail, or until you add, remove or switch an extension, which restarts the Browser tab's page. They are copied only while the Browser tab is open. With the tab closed they are left out and the result says how many: open the Browser tab and import again to copy them.
- A cookie that has expired, or is within a minute of expiring, when the import writes it is left out, and the result says so.
- If Iris could not confirm what reached the Browser tab, it says the import did not finish and that some cookies may have been copied. Import again.
- Cookies that a site set inside another site's page are not copied.

**If it does not work:**

| Iris says | What to do |
|---|---|
| The browser is not running | Start it, switch on the setting, and try again. |
| The browser is not accepting a debugging connection | The setting is off, or the browser has no such setting (it is too old). Switch it on at the address shown. |
| The browser refused the connection | The prompt was declined or closed. Choose **Read sign-ins** again and choose **Allow**. |
| The browser did not answer in time | The prompt was not answered within two minutes. Try again. |
| It has no cookies that can be imported | There is nothing to copy from that browser or profile. |
| Firefox is using its cookie file, has changes that are not in it yet, or a file beside it could not be examined | Try again. If it keeps happening, close Firefox (or start it and close it again) and try again. Iris never changes or creates a file in the Firefox profile to get around this. |
| The import did not finish | Iris could not confirm what was copied; some cookies may have been. Import again. |

Iris reads the profile the browser treats as its default. To undo an import, use **Clear browsing data**, which signs the Browser tab out of every site.

### Sandbox Tab: Your Own Browser or Desktop

The **Sandbox** tab shows a browser or a whole remote desktop that you run yourself, on this computer or on a server, right beside the chat. Iris calls it a **sandbox**. Because the browser is yours and keeps running, the sites you sign in to stay signed in: logins, cookies and two-step sign-ins live inside your sandbox, not in a throwaway browser and not in Iris.

Anything you can open at a web address works: a noVNC desktop, a Kasm workspace, a browser running in Docker, or another self-hosted remote browser. Iris stores only a name, the address and an optional description. It never stores a password for a sandbox; you sign in inside the sandbox itself.

#### What you need

A sandbox that is already running and that you can open in an ordinary browser at an `http://` or `https://` address. If you do not have one yet, the next part starts one on your own computer with a single command.

#### Start a sandbox on this computer (optional)

This needs [Docker](https://docs.docker.com/get-started/get-docker/) installed and running.

1. Open a terminal and run this one command:

   ```
   docker run -d --name=iris-browser -e PUID=1000 -e PGID=1000 -e TZ=Etc/UTC -p 127.0.0.1:6901:3000 -p 127.0.0.1:6902:3001 -v iris-browser-config:/config --shm-size="1gb" --restart unless-stopped lscr.io/linuxserver/chromium:latest
   ```

   It downloads and starts the Chromium image of LinuxServer.io. The first start takes a minute or two while the image downloads.
2. Open `http://localhost:6901` in your normal browser. You should see a Chromium window inside the page. That address is your sandbox address.

What the command does, so you can change it:

- `-v iris-browser-config:/config` keeps the browser's profile in a Docker volume named `iris-browser-config`. This is what makes logins survive a restart or an update of the container.
- `-p 127.0.0.1:6901:3000` makes the browser reachable at `http://localhost:6901`, from this computer only. `-p 127.0.0.1:6902:3001` does the same for its HTTPS address, `https://localhost:6902`.
- `--restart unless-stopped` starts it again after a reboot. `docker stop iris-browser` stops it, `docker start iris-browser` starts it again, and `docker rm -f iris-browser` removes it (the volume with your logins stays until you remove that too).
- This browser has **no password of its own**. Keep the `127.0.0.1:` part unless you have put your own sign-in in front of it; without it, anyone on your network could use the browser and everything signed in inside it.
- The image's own documentation says its web page needs a secure connection. `http://localhost` counts as secure on the computer the container runs on, which is why the plain address works here. If the picture stays blank, use `https://localhost:6902` instead: it uses a self-signed certificate, so Iris opens it in its own window (see **Inside the rail or in its own window** below).

#### Use a sandbox on a server (VPS)

Run your remote browser on the server the way its own documentation describes (noVNC, Kasm Workspaces, or the Docker image above), and put it behind HTTPS with a sign-in, for example a reverse proxy with a certificate and a password. Then check these three things before adding it to Iris:

- **You can open it in a normal browser** from the computer Iris runs on, at an `https://` address.
- **It has a certificate your computer trusts.** A self-signed certificate works only in its own window, never inside the rail.
- **It allows being shown inside another app,** if you want it inside the rail. Many servers forbid this by default with an `X-Frame-Options` or `Content-Security-Policy: frame-ancestors` header. You do not have to work this out yourself: the connection test below reads those headers and tells you. To allow it, change that header in your reverse proxy; otherwise the sandbox simply opens in its own window.

#### Connect it in Iris

1. Open the workspace rail (`Ctrl+Shift+R`) and click the **Sandbox** tab. With no sandbox configured, the tab shows a three-step setup. The same setup is under **Settings → Sandboxes**.
2. **Step 1** explains what a sandbox is for.
3. **Step 2, Pick a starting point:** click the card closest to what you have. It fills in a name and an address pattern for you to adjust:
   - **Self-hosted VPS / noVNC:** `https://sandbox.example.com/vnc.html`. Replace the host name with your server's.
   - **Kasm Workspaces:** `https://kasm.example.com/`. Replace the host name with your Kasm server's.
   - **Local Docker Browser:** `http://localhost:6901`, the address of the command above.
   - **Custom URL:** an empty address for anything else.

   **Don't have one yet?** under the cards shows the Docker command from this guide with a **Copy** button.
4. **Step 3, Test the connection and save:** check the name and the address, then click **Test connection**. Iris checks that the address answers and whether the sandbox can be shown inside the rail, and tells you the result in a sentence. Then click **Save sandbox**. If you click the save button without testing first, Iris runs the test and then saves.
5. The Sandbox tab now shows your sandbox. Sign in to the sites you need inside it, once.

Only `http://` and `https://` addresses are accepted. An address may not contain a user name or a password.

**If the test says the sandbox is not reachable,** nothing is saved until you decide: fix the address and test again, or click **Save anyway** if the sandbox is just switched off right now. Iris tests a sandbox again each time it opens it.

#### Inside the rail or in its own window

The connection test decides where a sandbox is shown, and always says why:

| The test finds | Where Iris shows it |
| --- | --- |
| Nothing that forbids it | Inside the rail |
| The header `X-Frame-Options: DENY` or `SAMEORIGIN` | Its own window |
| A `Content-Security-Policy` with `frame-ancestors 'none'`, `'self'`, or a list of sites that does not include Iris | Its own window |
| An HTTPS certificate your computer does not trust (self-signed, for example) | Its own window |
| A plain `http://` address while you use Iris itself over `https://` in a browser (not `localhost`) | Its own window |

A sandbox set to its own window shows a short explanation and an **Open in dedicated window** button in the Sandbox tab instead of a blank area. You can change the choice yourself under **Where it is shown** when you add or edit a sandbox. If a sandbox that used to work inside the rail starts refusing it, the tab says so and offers **Open in dedicated window** and **Always use its own window**.

#### Using the Sandbox tab

The bar at the top of the tab has, from left to right:

- **The sandbox:** its name, or a list to choose from when you have more than one.
- **Reachability:** a dot and **Reachable** or **Not reachable**. It is checked when the tab opens and about every 30 seconds while the tab is on screen, never while it is hidden.
- **Reload:** loads the sandbox again.
- **Wide:** makes the rail half the window, for a comfortable browser size; click again for the normal width.
- **Open in dedicated window:** opens the sandbox in a separate Iris window, one per sandbox. Clicking it again brings that window forward.
- **Open in external browser:** opens the sandbox in your normal browser.
- **Disconnect:** removes the sandbox from the tab to free memory. The sandbox itself keeps running where it is hosted, with everything in it. **Connect** brings it back.
- **Manage sandboxes in Settings:** opens **Settings → Sandboxes**.

Under the sandbox, the address is shown, with **Keep connected when I switch tabs**. It is on by default: the sandbox stays loaded while you look at another tab of the rail, so coming back is instant. Switch it off to have the sandbox disconnect when you leave the Sandbox tab and reconnect when you return; the choice lasts until you quit Iris.

Closing the rail always unloads the sandbox. Nothing is loaded again until you open the rail on the Sandbox tab.

#### Open the sandbox when an agent starts using it

If your agents work in the sandbox (for example through tools that click and type in a remote browser), Iris can show it the moment they start, so you can watch.

1. Open **Settings → Sandboxes** and click **Edit** on the sandbox.
2. In **Open when an agent uses these tools**, enter the names of the tools that work in this sandbox, separated by commas. Part of a name is enough: `remote_browser` covers every tool with `remote_browser` in its name. The tool names are the ones the chat shows while the agent works.
3. Click **Save changes**.

From then on, when the agent in the chat you are looking at starts one of those tools, the workspace rail opens on the **Sandbox** tab with that sandbox selected and connected.

- It happens once per reply. If you close the rail while the agent is still working, it stays closed until the agent's next reply uses the sandbox again.
- Only the chat on screen counts. An agent working in a chat you are not looking at does not open anything.
- A sandbox set to its own window opens the tab with its **Open in dedicated window** button; Iris does not open a window by itself.
- Leave the field empty and the sandbox is only ever opened by you.

#### Managing sandboxes (Settings → Sandboxes)

- **Add sandbox** opens the same three-step setup.
- **Test connection** on a sandbox runs the test again. If the result differs from how the sandbox is saved (for example the server now forbids showing it inside other apps), Iris saves the new choice and says so.
- **Rename** changes only the name. **Edit** changes the name, address, description and where it is shown; the address is tested again before saving.
- **Remove** asks first, and removes only the entry in Iris. The sandbox keeps running where it is hosted.

Sandboxes are saved in the `sandboxes` list of your config file:

```json
"sandboxes": [
  {
    "id": "workstation-sandbox",
    "name": "Workstation Sandbox",
    "url": "https://sandbox.example.com/",
    "description": "Persistent browser with saved logins",
    "displayMode": "embedded"
  }
]
```

`displayMode` is `embedded` (inside the rail) or `window` (its own window).

#### If something does not work

- **"Not reachable":** open the address in your normal browser on the same computer. If it does not open there either, the sandbox is stopped or the address or port is wrong. For the Docker example, `docker ps` should list `iris-browser`.
- **It opens in its own window and you want it in the rail:** read the sentence the test gives; it names the header or certificate that prevents it. Change that on the server, then use **Test connection** in **Settings → Sandboxes**.
- **The sandbox area is blank or shows an error page:** click **Reload**. If it stays that way, click **Open in external browser** to see what the sandbox itself reports.
- **A warning about the certificate in the sandbox window:** the sandbox uses a certificate your computer does not trust. Continue only if it is your own sandbox.
- **You use Iris in a browser instead of the desktop app:** **Open in dedicated window** opens a browser window. Allow pop-ups for Iris if nothing appears.

## Chat Workspace & Slash Commands

### Reading a turn

Only what was written to be read sits in a bubble: your message on the right, the agent's reply on the left. Everything the agent did to get there (tool calls, their results, reasoning, status updates) is shown between the bubbles as small gray lines with no box around them.

Each bubble is only as wide as its content, so a short message is a small bubble at its own edge. A bubble grows to at most about four fifths of the chat width; long messages from both sides therefore overlap in the middle, and the strip at the far edge stays free for the other side. Text inside your bubbles still reads left to right from the bubble's left edge, and attached pictures line up with the right edge. Replies with code, tables or pictures always take the full allowed width, and so does a reply while the agent is still working, so it does not change width as the text arrives (a short plain reply settles to its own size once the turn ends). When the chat area is very small, bubbles on both sides use the whole width. This works the same at every **Chat width** setting.

- **One line per event.** A tool line shows a state mark (a spinner while it runs, `✓` when done, `✕` in red when it failed), the tool's name, a short summary of what it was called with, and how long it took. A tool call and its result are one line. Reasoning is in italics. If the agent writes some text, uses tools and writes again, you see bubble, gray lines, bubble, in that order.
- **While the agent is working,** lines appear as they happen, and the list follows the newest one. One status line at the bottom says what the agent is doing right now and how long the turn has been going. Click it to hide or show the lines.
- **A long list scrolls in its own window.** The lines of one stretch of work grow to ten rows. From there the list keeps that height and scrolls by itself, so a turn with many tool calls does not push the conversation down the page. This is the same while the agent works, in a finished turn you have opened, after a reload, and with **Activity detail** set to Expanded. The height is counted in rows of text, so it follows the chat text size (`Ctrl` + mouse wheel). A list of ten lines or fewer looks as before: no scroll bar and no empty space.
  - *Following:* while the agent works, the window stays on the newest line. Scroll up inside it to read earlier lines and it stops following; scroll back to its end and it follows again. A finished turn opens at its first line.
  - *What is out of view:* lines fade out at the top edge when there are more above, and at the bottom edge when there are more below. A thin scroll bar appears beside the list while the pointer is over it.
  - *Mouse wheel:* over the list, the wheel scrolls the list. Once the list is at its top or bottom, the wheel carries on scrolling the chat, so the pointer never gets stuck on a list.
  - *Keyboard:* `Tab` to the list, then the arrow keys, `Page Up` and `Page Down` scroll it.
- **When the turn ends,** the lines fold into one summary line, for example **Worked for 2m 13s · 5 tool calls**. A stopped turn reads **Stopped after …**, a failed one **Failed after …**. Click the summary line to list the lines again, and click it once more to fold them.
- **Errors stay visible.** A failed tool call, or the reason a turn failed, stays on screen in red under the summary line even when everything else is folded. In an open list that scrolls, a failed line that is out of view is counted at that edge in red (**↑ 1 error above**, **↓ 2 errors below**); click the count to scroll to it.
- **Details on demand.** Click a tool line to see its arguments and its result underneath, in plain monospace text; click again to close. Long reasoning opens the same way. Inside a list the details are part of the list and scroll with it, so there is never a second scroll bar inside the window; a long result is read by scrolling the list. While the agent works, opening details stops the list from following until you scroll back to its end. Details of a failed line shown under a folded summary keep their own scroll bar.
- **Anything that needs your answer is a card,** never a gray line: an approval request appears as the amber card above the message box.
- **The same after a reload.** A turn looks the same while it streams, after it has finished, after **Reload transcript**, and after restarting Iris. Durations of a reloaded turn come from the times the gateway stored, so they can differ from the live figure by a second or so. While a tool is running Iris shows the gateway's short preview of it; the full arguments and result are available once the turn has been stored.
- **Your choice wins.** Open or fold a summary line and it stays that way. **Settings → Appearance → Activity detail** sets what happens when you have not chosen: Compact, Expanded or Hidden.

Mid-turn steering messages appear as your own bubbles, labelled **You · steer**, at the point in the turn where you sent them.

#### Message times

Every bubble has a small, muted time beside it, centred on the bubble from top to bottom, on the side facing the middle of the chat: to the left of your messages, to the right of the agent's replies. Bubbles leave a narrow strip free for it, so even a full-width reply has its time beside it; a long time such as **Dec 3, 2025, 2:45 PM** wraps onto two lines.

- **Your message** shows when it was sent. **A reply** shows when it was finished; while it is still being written it shows when it started, and settles on the finish time once the agent has moved on or the turn has ended. A turn with several replies has one time per reply. The gray activity lines between the bubbles have no times of their own; their durations are on the lines and the summary.
- **How a time reads:** the time alone for today (**2:45 PM**), **Yesterday 2:45 PM**, the weekday for the rest of the last week (**Mon 2:45 PM**), and the date beyond that (**Jun 3, 2:45 PM**), with the year only when it is not this year (**Dec 3, 2025, 2:45 PM**). The wording, the date order and the 12 or 24 hour clock follow the language and region Iris runs in. Leave Iris open overnight and the labels change at midnight by themselves.
- **The full date and time,** with seconds and the time zone, appears when you hover a time, and when you reach it with `Tab`.
- **Where the times come from.** For a session loaded from the gateway, each time is the one the gateway stored with that message, read on that host's clock. For a message you just sent and the reply arriving now, it is this computer's clock until the turn has been stored; the two can differ by a second or two, or by however much the two clocks disagree. A message the gateway returns without a time shows no timestamp; Iris never fills one in from the session or from a neighbouring message.
- **Copying:** selecting messages and copying them does not copy the times.
- The times follow the chat text size. Turn them off in **Settings → Appearance → Show message timestamps**.

### Files in replies

A file path or a link to a file in a reply is clickable and opens the file in the workspace rail's Artifacts tab. See [Artifacts](#artifacts).

### Inline media in replies

When an agent includes media in a reply — using Hermes `MEDIA:<path>` tags, Markdown images pointing to local/host paths or `https://` URLs, or structured image parts — Iris renders it directly inside the message:

- **Images** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.bmp`, `.avif`, `.svg`, `.ico`) display inline right where they appear in the reply. Large raster images are scaled cleanly for fast, low-memory display; click any image to open the full-resolution preview dialog (with dimensions, file size, and path).
- **Audio** (`.mp3`, `.wav`, `.ogg`, `.opus`, `.m4a`, `.aac`, `.flac`) and **video** (`.mp4`, `.mov`, `.webm`, `.mkv`, `.m4v`, `.ogv`) render with native inline playback controls.
- **Other files** (e.g. `.pdf`, `.docx`, `.xlsx`, `.csv`) appear as compact file pills showing the filename and size; clicking a file on a local host opens it with your default application.
- **Local and remote hosts:** For agents on this computer, Iris reads validated media files directly from disk. For agents on another computer, Iris fetches media through the optional `iris-gateway-bridge` plugin (`GET /api/iris/media`); if a remote host does not have the plugin installed, or a file has moved or been removed, Iris shows a clear unavailable badge instead of a broken image.

### Fork from here

Choose the branch icon beside a saved message or reply to open a separate chat that ends with that bubble. You can also press `Tab` to reach **Fork from here** and press `Enter` or `Space`. Hiding timestamps leaves the icon available.

The original conversation and its draft stay in place. The new chat keeps the agent, project and model choice. It includes earlier history beyond the visible page and completed tool exchanges. If a reply introduced a tool request, the copy stops at the reply text before that request. Iris waits for you to send the next message and never runs the copied tools.

This requires a compatible **Iris gateway bridge**. Wait for any active turn to finish. If the transcript changed, use **Reload transcript** in the open session’s menu and choose the message again. Iris explains when it cannot copy a precise history, including chats split across multiple stored sessions. To fork the entire chat, use `/fork` or **Fork session** in the sidebar menu.

### Controls

- **Durable streaming:** Runs execute via Hermes `/v1/runs` and continue streaming in the background even when you switch to another session. Reconnecting replays missed frames automatically via `Last-Event-ID`.
- **Mid-turn controls:** While an agent is running, type guidance and click **Steer** (or press `Enter`) to course-correct mid-turn, or click **Stop** (`/stop`) to cancel cleanly.
- **Inline approvals:** When an agent pauses for tool consent, an amber approval card appears above the composer (and a badge lights up in the header & sidebar) with one-click **Approve Once**, **Allow Session**, **Always Allow**, and **Deny** actions.
- **Writing a longer message** — Press `Shift+Enter` to start a new line without sending. Drag the lower-right corner of the message box to adjust its height, down to one full line. When text wraps, you paste text or you start a new line, the box keeps its height and scrolls just enough to show the line you're editing, even in the middle of a long draft.
- **Lists continue by themselves:** When you press `Shift+Enter` in a list item, the new line starts with the next marker, so you can keep typing the list.
  - **Numbered lists:** a line starting with a number, `.` or `)` and a space (`1. ` or `3) `) is followed by the next number with the same punctuation.
  - **Bulleted lists:** a line starting with `- `, `* ` or `+ ` is followed by the same bullet. A task item (`- [ ] ` or `- [x] `) is followed by an unchecked `- [ ] `.
  - **Indentation** of the item is kept, so nested lists continue at their own level.
  - **Ending a list:** press `Shift+Enter` on an item that is still empty. The marker is removed and you are on a plain empty line.
  - **In the middle of an item:** the text after the cursor moves to the new item. Selected text is replaced, as it is by any new line.
  - **In the middle of a numbered list:** the items below that carried on the numbering are renumbered. Renumbering stops at the first blank line, at other text, or at a number that was not next in the sequence.
  - **Code blocks:** inside a fenced code block (between ` ``` ` lines) `Shift+Enter` inserts a plain new line.
  - **Undo:** `Ctrl+Z` takes back the new item, including any renumbering, in one step.
  - `Enter` still sends the message; it never adds a list marker.
- **`/` palette:** Type `/` in the composer to fuzzy-search that agent's installed skills (`GET /v1/skills`) alongside built-in Iris commands (`/new`, `/model`, `/fork`, `/stop`, `/title <name>`).
- **Per-session model picker:** The active model's name sits in the composer bar at the bottom of the chat, next to the **+** (Attach) button. Click it (or type `/model`) to open the picker just above the composer. Click a model to switch the session to it; optionally choose a reasoning effort (Off, Low, Med, High) first. **Med** is selected until you choose another level, and the level you chose is the one selected the next time you open the picker for that session, also after a restart. The level is sent together with the model you click, so click a level first and then a model (the current one to change only the level). A new session for which a model was chosen starts on **Med**; one left on **Agent default** gets the level when you first pick a model for it. The picker closes after a pick, on `Esc`, or when you click outside it.
  - **The choice sticks:** A model you pick for a session stays that session's model until you pick another. Iris remembers it and sends it with every message, so it holds across list refreshes, gateway restarts, account switches, restarts of Iris and forks of the session, and the sidebar, the composer bar and the status bar show the model your next message will use. A session you never picked a model for uses the agent's default. If the provider of your chosen model is no longer signed in, the message fails with the gateway's error instead of quietly going to another model. The choice is stored on this computer (`session-models.json` next to the config file), so another computer running Iris does not see it.
  - **Every provider, collapsed:** All providers your gateway reports are listed, each as a collapsed row showing its name, badges (**connected**, **custom**, **default**, or **not connected**) and model count. Click a row to expand its full model list. Providers that are not connected are listed last. An **active** badge marks the provider that holds the session's current model.
  - **Search:** Type in the search box to see matching models across all providers, with their providers expanded automatically. A search matches the readable name (`fable 5.2`), the model's technical id (`claude-fable-5-2`) and the lab (`anthropic`). Clear the search to return to the collapsed list.
  - **Favorites:** Click the star next to any model to pin it to the **Favorites** section at the top of the picker; click the star again to remove it. Favorites are saved with your UI preferences and survive restarts. A favorite your gateway no longer offers stays listed as **unavailable** until you unstar it.
  - **Keyboard:** The search box is focused when the picker opens; `Tab` or the `↑`/`↓` arrow keys move through providers, models and stars, and `Enter` activates the focused item.
- **One model picker everywhere:** Every place where you choose a model uses this same picker: the composer bar, and the default and fallback models in **Settings → Agents**. Each is a button showing the current choice; clicking it opens the picker next to the button, above or below depending on where there is room.
  - **Same list, same favorites:** Providers are collapsed, search expands matches, unconnected providers come last, and the **Favorites** section is one shared list. A model you star in one picker is starred in all of them.
  - **Whose models:** The picker lists the models of the agent it is about, named under its title. In a new session that is the agent chosen beside the composer, and the list follows when you choose another agent. Use **↻** to reload it.
  - **No specific model:** Where a model is optional, the first row says so (**Agent default** in the composer of a new session, **Each agent's own default** or the inherited value in **Settings → Agents**). Pick it to go back to no specific model.
  - **Loading and errors:** While the list is loading the picker says so. If the gateway cannot be reached it shows the reason and a **Try again** button; favorites and the first row stay usable.
  - **Esc:** Closes the picker only. A Settings page underneath stays open, and focus returns to the button (to the composer, for the composer's picker).
  - **Reasoning effort** is offered only in the composer picker, because it applies to a running session. There is no "default" level: Iris always tells the gateway which level to use, **Med** unless you picked another.
- **How models are named:** Everywhere Iris shows a model (the sidebar, the composer bar, the model picker, Settings and Crons) you see its logo in full colour followed by a readable name, for example the Claude logo and **Fable 5.2** instead of `claude-fable-5-2`.
  - **Which logo:** the product's own where it has one (Claude for Claude models, Google Antigravity for Gemini models, Grok for Grok models), otherwise the logo of the lab that made it. A model keeps its own logo when you reach it through a router or a cloud provider. Logos that are officially black, such as OpenAI's and Grok's, are shown in white on the dark theme.
  - **The technical id is one hover away:** rest the pointer on a model name to see its exact id, and the provider it comes through where that is known. Iris still uses that id for everything it sends to your gateway; only what you read has changed.
  - **What the name keeps and drops:** routing prefixes (`anthropic/`, `openrouter/...`, cloud region prefixes) and date stamps are dropped. Versions are written with a dot (`5-2` becomes **5.2**). Variants stay as words: **Mini**, **Pro**, **Flash**, **Preview**, **Thinking**, and **1M** for a one-million-token context variant.
  - **Two models never share a name in one list:** when they would (a dated and an undated build, or the same model through two providers), the smaller detail that tells them apart is added in lighter text: the date, or the provider.
  - **Provider rows** in the model picker and in **Settings → Models & providers** carry a logo as well: the same one as its models for a provider that serves one lab, the service's own for a reseller. The logo of a provider that is not connected is grey.
  - **Unknown makers:** a model whose lab Iris does not recognize gets a neutral stack icon and a tidied-up version of its id. Iris never guesses a logo.
  - **Screen readers** hear the lab's name before the model name; the lab's name is not shown as text.
- **Attachments:** Click the **+** button in the composer bar, paste (`Ctrl+V`), or drop files on the chat. See [Attachments](#attachments) below.

### Attachments

The **+** button at the left of the composer bar (tooltip **Attach**, `Ctrl+U`) opens a menu just above the composer:

| Entry | What it does |
|---|---|
| **Upload files** | Opens the system file dialog. Choose one or more files of any kind. |
| **Upload photos or images** | The same dialog, showing images only. |
| **Add folder or files from the project** | Opens a search over the session's project folder. Choose files and folders; the agent is pointed at them by path and nothing is copied. |
| **Paste from clipboard** (`Ctrl+V`) | Attaches copied files or a copied picture. Clipboard text longer than about 3000 characters becomes a text attachment; shorter text goes into the message. |
| **Take a screenshot** (`Ctrl+Shift+S`) | Lists your screens and open windows. Iris hides itself while the picture is taken and comes back with the screenshot attached. |
| **Reference an item with @** | Types `@` for you and opens the list of project files. Pick one to insert a reference such as `@file:src/app.ts`. You can also just type `@` in the message. |
| **Attach a web page** | Asks for the address of a page. The agent's gateway reads the page and gives its text to the agent together with your message. |
| **Recent files** | The files you attached lately, to attach again with one click. |

- **Keyboard:** `Ctrl+U` opens the menu from anywhere in a session. `↑`/`↓`, `Home` and `End` move, `Enter` chooses, `Esc` closes. The project search uses `↑`/`↓` to move, `Enter` to choose an item and `Ctrl+Enter` to attach what is chosen.
- **Drag and drop:** drop files anywhere on the chat. A frame shows where they will land. Dropping on the **Projects** heading of the sidebar still starts a new project instead.
- **Chips:** every attachment appears above the message as a chip with a thumbnail or a file icon, its name and its size. Click a chip to preview it, or the **×** to remove it. Chips stay with the session when you switch to another one and come back.
- **`@` references after sending:** Iris looks the file up in the session's project folder and tells the agent its full path. In the sent message the reference reads `@src/app.ts`, with the file listed under the message.
- **Limits:** a message carries up to 20 attachments, of which up to 10 pictures and up to 5 web pages. Large pictures are made smaller automatically so the message fits what the gateway accepts; if they still do not fit, Iris says so before sending. Attaching the same file twice is refused.
- **Models that cannot see pictures:** when the gateway knows that the session's model does not accept pictures, a note above the chips says so before you send. Hermes then describes the pictures to the model in text.
- **After sending:** pictures appear in your message as thumbnails (click one to see it larger) and files as small labels (click a text file to read it again). The message looks the same after you reload the session. Pictures you sent from another computer or another app may show as a label instead of a thumbnail.

**How each kind of attachment reaches the agent**

| Attachment | Agent on this computer | Agent on another computer |
|---|---|---|
| Pictures | Sent with the message | Sent with the message |
| Text and code files up to 256 KB | Sent with the message | Sent with the message |
| Any other file | The agent opens it where it is | Uploaded to that host first; the chip shows the progress. Needs the Iris bridge plugin on that host's gateway |
| Project files, folders and `@` references | By path | By path. Needs the Iris bridge plugin on that host's gateway; without it these entries are not in the menu |
| Web pages | Read by the gateway | Read by the gateway |

- **Uploads:** while a file is uploading, its chip shows a progress bar and the message waits. If an upload fails, the chip turns red and says why; choose **Retry** or remove it.
- **Without the plugin on a remote host:** pictures, text files, pasting, screenshots and drag and drop of those all work. A file of another kind is refused with an explanation. Install `plugins/iris-gateway-bridge` on that host (see its README) to send any file and to browse the project there. Iris notices the plugin the next time you open the menu.
- **Sessions without a project folder:** the two project entries are shown but disabled, with the reason in their tooltip.
- **Web pages:** only `http` and `https` addresses, without a user name or password in them. If the gateway cannot read a page, the agent is still given the address and can open it with its own web tools.

## Text Size

The chat and the session sidebar each have their own text size.

- **Mouse wheel:** hold `Ctrl` (`Cmd` on macOS) and turn the wheel. Over the chat it changes the chat, over the sidebar it changes the sidebar, and the other one stays as it is. Wheel up makes the text larger, wheel down smaller. A trackpad pinch works the same way.
- **Keyboard:** `Ctrl+=` (or `Ctrl++`) larger, `Ctrl+-` smaller, `Ctrl+0` back to 100%. The keys act on whichever of the two you last pointed at or clicked into.
- **Settings → Appearance:** **Chat text size** and **Sidebar text size**, each with smaller, larger and **Reset**. These show the same values the wheel and the keys change.

What to expect:

- Each step is 10%, from 70% to 200%. A small note such as `Chat 110%` appears for a moment at the top of the area you changed.
- Everything in the area grows or shrinks together: message text, headings, code blocks, tables, tool and reasoning rows, timestamps and the message box in the chat; the search box, agent chips, group headers, session titles and detail lines in the sidebar, along with row heights, icons and spacing.
- The widths do not change. The chat keeps the width chosen under **Chat width**, and the sidebar keeps the width you dragged it to. Larger text wraps onto more lines instead.
- Your place in the transcript is kept: the message at the top of the view stays there, and a chat that is following a running answer keeps following it.
- Both sizes are saved in your config file and are restored the next time you start Iris.
- `Ctrl` + wheel never zooms the whole window. Over the top bar, a banner, Settings or a dialog it does nothing.
- Menus and dialogs that open on top of the window (the session actions menu, the sidebar view menu, the model picker) stay at the standard size.

## Status Bar

A single line along the very bottom of the window. The left side describes the session you have open; the right side describes Iris itself. Hover any item for the details. Turn the bar off in **Settings → Appearance → Status bar**.

**Session items (left).** Shown while a session is open. They follow the session you select, and are hidden on the Crons tab, in Settings and when no session is selected.

- **Context window** — a small ring that fills clockwise from the top as the session uses up the model's context window, with the percent beside it, for example `42%`. The ring and the percent turn amber from 70% and red from 90%. In a narrow window the percent goes first and the ring stays. Hover for the exact figures: tokens used, the model's limit, the model, and a token breakdown labeled by turn or whole session.
  - *What the number is:* the provider's own token count for the session's most recent model request (new input, cached input and cache writes together), against the context window the gateway holds for the model that answered. It is not a running total. It follows the latest request during a turn (refreshed each time a tool finishes), drops after the gateway compresses the conversation, and its limit changes when you switch models.
  - *A leading `~`* means the percent is approximate, and the tooltip says which side: the provider reported no token count so the size is the gateway's estimate, or no context window is declared for the model so the limit is the gateway's default.
  - *An empty ring with a dash* means the figure is not known, and the tooltip says what is needed: the bridge plugin on the gateway, or one more turn in this session (the gateway keeps the figure in memory, so it starts again after a gateway restart).
  - If the provider counts more tokens than the limit, the ring is full and the tooltip shows both figures as reported.
- **Prompt cache** — `Cache warm · 4m` while your next message can reuse the provider's cached prompt (cheaper and faster), with the time left counting down: minutes, then seconds in the last minute. It switches to `Cache cold` when the time runs out. The time comes from the gateway's own cache clock for that session. `Cache —` means the expiry is not known, and the tooltip says why: the model or provider used no prompt caching on the last turn, or it publishes no cache lifetime. Iris does not guess one. The tooltip also labels cached tokens read and written by turn or whole session.
- **Turn tokens** — `12.4k in · 830 out` shows the input and output counts for one turn in the open chat. While a reply is in progress, Iris keeps the last reported turn on screen until the gateway supplies usage for the new one. Hover over the counts or focus them with Tab to see which turn they describe, the exact figures and any cache reads and writes. Press Esc to dismiss the tooltip. Hiding the status bar also hides these counts.
- **Tokens per second** — while a reply is streaming, an estimate such as `~37 t/s`; when the turn ends it is replaced by the measured rate of that turn, such as `42 t/s`. The rate is output tokens divided by the time the model spent generating. The wait for the first token, tool runs and time waiting for your approval are not counted. The tooltip shows the time to first token.

A dash (`—`) means Iris does not have the figure, never that it is zero. Context usage and cache expiry need the optional **iris-gateway-bridge** plugin on the gateway (see `plugins/iris-gateway-bridge/README.md`); without it both show a dash and the tooltip says so. Tokens per second works with any gateway. After a gateway restart the bar keeps the last figures it had and refreshes them when the gateway is back; you do not need to restart Iris.

**Version items (right).** Always shown.

- **Update available** — appears when a newer Iris is ready to install. Click it to open the update banner at the top of the window, including one you dismissed earlier.
- **N behind** — how many commits the build you are running is behind the latest in its source checkout, for example `3 behind`. Shown only when the count is above zero.
- **Version** — the Iris version and the short commit of the build, for example `v0.4.1 · 678bce9`. The tooltip shows when the build you are running was made, the latest available version and commit, and when Iris last checked. A copy of Iris installed without its source checkout has nothing to compare with and says so.

**Narrow windows.** The bar stays on one line. First the Iris version drops its commit, the Hermes version hides and the cache label shortens. Then **N behind**, tokens per second and the pair of turn counts hide in that order. If space gets tighter, the context ring and the update icon lose their labels, then cache and context hide. The Iris version stays visible.

## Keyboard Shortcuts

**Settings → Keyboard shortcuts** lists every shortcut, grouped by area, with a search box that matches descriptions and keys (try `esc` or `ctrl+n`). On macOS the list shows `Cmd` where Windows and Linux show `Ctrl`, and `Option` for `Alt`. Shortcuts cannot be changed yet.

General:
- `Ctrl+K` — Focus the session search box (shows the sidebar first if it is hidden)
- `Ctrl+B` — Hide or show the session sidebar
- `Ctrl+Shift+R` — Open or close the workspace rail on the right of the chat (see [Workspace Rail](#workspace-rail))
- `Ctrl+N` — Start a new session: a blank chat with the cursor in the composer (starting from **New session defaults**)
- `Ctrl+,` — Open or close Settings
- `Ctrl+Shift+A` — Jump to the next session waiting for tool approval
- `Ctrl+1` / `Ctrl+2` — Switch between the **Sessions** and **Crons** views
- `Ctrl+R` — Refresh hosts and sessions without reloading the window
- **Coming back to Iris on a phone or tablet:** the device cuts Iris's connection while another app is in front. When you return, Iris reconnects and catches up by itself within a second or two, including a reply that kept running in the meantime. Nothing runs on the device while Iris is in the background or closed.
- **On a touch screen:** pull the session list down from its top and let go to do the same refresh. Start the pull on the list itself, not at the top edge of the screen, which belongs to the device.
- `Ctrl+Shift+W` — Step through the chat widths (Narrow, Comfortable, Wide, Full)
- `Ctrl+=` or `Ctrl++` / `Ctrl+-` / `Ctrl+0` — Make the text larger, smaller, or 100% again in the chat or the sidebar, whichever you last pointed at or clicked into. `Ctrl` + mouse wheel over either does the same (see **Text Size**)
- `Esc` — Close the New project dialog, Settings, or an open agent, folder or model chooser

Sessions sidebar:
- `Alt+Up` / `Alt+Down` — Move the focused project group (grouped by project, with no search)
- `Esc` — Cancel dragging a project group
- `Enter` / `Esc` — Save or cancel while renaming a session
- `Right-click` on any session row — Pin/Unpin, Mark as unread/read, Rename, Fork, Archive/Unarchive, or Delete. The open saved chat also offers **Reload transcript**.
- `Shift+click` on any session row — Pin or unpin it

Confirmation dialogs (Iris asks before it deletes a session or a scheduled job):
- `Enter` — Press the highlighted button. The dialog opens on **Cancel**, so `Enter` alone never deletes
- `Tab` / `Shift+Tab` — Move between **Cancel** and the action button
- `Esc`, or a click outside the dialog — Cancel

Composer:
- `Enter` — Send the message, or steer the running turn
- `Shift+Enter` — Insert a new line; in a list item, start the next item (on an empty item, end the list)
- `/` as the first character — Open the skill and command palette
- `Up` / `Down`, `Tab` or `Enter`, `Esc` — In the palette: move the highlight, insert the highlighted item, or close the palette and clear what you typed
- `Ctrl+U` — Open the attach menu (works anywhere while a session is open)
- `Up` / `Down`, `Home` / `End`, `Enter`, `Esc` — In the attach menu: move, choose, or close
- `Ctrl+V` — Attach files or a picture from the clipboard; long text becomes a text attachment
- `Ctrl+Shift+S` — Take a screenshot and attach it
- `@` — Open the list of project files to reference one; `Up` / `Down` move, `Tab` or `Enter` inserts, `Esc` closes

Model picker:
- `Up` / `Down` — Move through the rows
- `Esc` — Close the picker

## Account Switcher & Crons

- **Account Switcher pill (Header):** When the account switcher is turned on (see **Settings: Accounts** below), Iris displays the active Claude and Codex accounts in the top bar. Click the pill to run a live preflight check, pick target accounts, and switch—Iris stays open through any gateway restart and reconnects automatically when `/health` returns `200`.
- **Crons tab:** Click **Crons** in the top bar (`Ctrl+2`) to view, search, and filter scheduled jobs across all connected hosts and agents, or create, edit, pause, resume, delete, and **Run Now** from one screen. Deleting a job asks first, naming the job and its agent; a deleted job cannot be restored.
- **Background Approval Alerts:** When an unselected session (or unfocused window) pauses for tool approval, Iris flags the window title and raises a native desktop notification so you can jump straight to the approval card.
- **Deploy / Reload Banner:** When running from a local Iris checkout, a top banner appears automatically whenever Iris (UI or Rust backend) has newer commits or a newly compiled binary on disk, or when the `iris-gateway-bridge` plugin or local Hermes gateway needs a restart. Click **Reload UI**, **Rebuild & Restart**, or **Sync & Restart Gateway** directly from the banner (with an inline safeguard whenever agent runs are active).
  - **Restarting the local gateway takes a while:** stopping the running gateway and booting a new one usually takes 2 to 4 minutes. During that time the banner stays blue and shows what Iris sees, with the elapsed time: **Stopping local gateway…** while the old gateway still answers, then **Local gateway is starting…** once its port has closed. The banner disappears when the gateway is healthy again and Iris reconnects by itself.
  - **If it takes longer than 5 minutes:** the banner changes to **Local gateway is still starting**. Nothing has failed; Iris keeps watching and clears the banner by itself when the gateway answers. Do not restart the gateway again while it is starting, because that stops the boot and begins it again. If the gateway really did not come up, dismiss the banner (**×**) and the **Restart Gateway** button is offered again. To allow more time, set `gatewayRestartTimeoutSecs` (in seconds) on the local host in `config.json`.
  - **Real failures:** if the restart command itself fails (for example, `hermes` is not on your `PATH`), the banner turns red and shows the end of the command's output.
  - **When the banner asks for a gateway restart:** only when the gateway on the computer Iris runs on is offline or reports a failure, or when the installed `iris-gateway-bridge` files differ from the ones in your Iris checkout. A rejected gateway API key shows on the host pill in the header but does not ask for a restart, because restarting does not fix a key. The banner names the host, and agents on your other hosts are not affected by it. A gateway that reports itself **degraded** is still serving: usually a messaging platform on it failed to connect, which a restart does not fix. Iris shows that as an amber dot on the host pill, with the reasons in the pill's tooltip, and does not ask for a restart. In the web app the gateway Iris can restart is the one on the server that runs Iris, not the device you are holding.

## Settings: Models & Providers

Open **Settings** and choose **Models & providers**.

Hermes on each host owns its model providers, logins and API keys. This page shows what each gateway reports and lets you sign in where the gateway allows it. Iris never stores a provider credential.

- **One card per host.** Each card lists every provider the gateway knows, with the number of models it offers and one status:
  - **Signed in**: the provider is usable. Where the gateway reports it, you also see where the login comes from (an account label, or the name of the environment variable that holds the key). Keys and tokens are never shown.
  - **Not signed in**: no credential is configured.
  - **Expired**: a login that has run out and cannot renew itself.
  - **Error**: the gateway tried the login and it failed; the reason is shown under the provider.
  - **Unknown**: the gateway could not tell.
- **Agent profiles.** Each agent profile on a host has its own provider logins. When a host has more than one agent, choose which one to look at with the selector on the card.
- **Refresh** asks the gateway to check every provider and its models again. This can take up to a minute. Nothing on this page is checked in the background: the list is read when you open the page, when you choose **Refresh** or **Re-check**, and after a sign-in.
- **Providers that are not signed in** are folded away under **Show N providers that are not signed in**.

### Signing in

Open **Sign in**, **Re-authenticate** or **Fix sign-in** on a provider. Iris offers the best method that gateway supports and says which one it is:

1. **One-time code.** Choose **Get a sign-in code**. Iris shows a code and a button that opens the provider's page in your browser. Enter the code there. The gateway finishes the login and saves it on its own host; the page updates when it is approved. **Cancel** stops a sign-in that is waiting. If you close Settings while a code is waiting, the sign-in continues on the gateway and shows up at the next refresh.
2. **API key.** Paste the key and choose **Send to gateway**. The key goes from the field straight to the gateway, which writes it to its Hermes environment file under the variable shown. Iris does not save the key, and it cannot be read back. If the provider is already signed in, Iris asks you to confirm before replacing the stored key.
3. **Command to run on the host.** Some sign-ins only work in an interactive terminal on the gateway host (for example subscription logins that Hermes does not allow to be started over the network). Iris shows the exact command with a **Copy** button. Run it on that host, then choose **Re-check**.

Methods 1 and 2 need the optional `iris-gateway-bridge` plugin on that gateway (see **Deploy / Reload Banner** above for keeping it in sync on the local host). Without the plugin, or with an older copy, the card says so and Iris shows status and the command to run only. Status then comes from the model list alone, so it cannot tell **Expired** or **Error** from **Not signed in**, and shows no account hint.

For a remote host, remember that the command in method 3 must be run on that host (for example over SSH), not on the computer Iris runs on.

If a host is offline or rejects its gateway key, its card shows the error and a **Try again** button; other hosts are not affected.

## Settings: Accounts

Open **Settings** and choose **Accounts**.

The account switcher is optional. It connects Iris to an account switcher installed on the same computer as Iris, which changes the Claude and Codex account the local Hermes gateway uses.

- **Account switcher: On / Off.** Off hides the accounts from the header pill and stops Iris from calling the switcher.
- **Where the switcher is.** Three fields, each checked and saved when you leave it:
  - **Python interpreter**: `python`, or the full path of the interpreter the switcher runs with.
  - **Switcher folder**: the folder that contains the account switcher.
  - **Gateway host it controls**: the host Iris waits for after a switch. Leave it on **Any host that is online** if you only have one.
  A problem is shown under the field it belongs to. The switcher cannot be turned on while a field has a problem, and while it is on a change that would break it is not saved.
- **Remove configuration…** deletes these settings from the Iris configuration after you confirm. The switcher and its accounts are not touched.
- **Current accounts** shows the active Claude and Codex account, runs the switcher's preflight check, and lets you pick other accounts and choose **Switch accounts**.

Switching can restart the gateway. Iris stays open and shows each step: the switch itself, then **Waiting for the gateway to come back online**, then the result. A turn that is running on that gateway is interrupted by a restart.

The header pill is the quick way to do the same thing. The pill and this page share one state: an account you pick, a switch in progress, or the result appears in both.
