# Iris — User Guide

Iris is a fast, lightweight native desktop app for working with your **Hermes Agent** profiles across one or more machines — without running a heavy Electron client.

## What Iris Does

- **One instant window for all your agents and servers:** Switch between agents on your local computer and remote servers in milliseconds over Hermes's `:8642` gateway API.
- **Two-dial session organization:** Organize conversations across all your projects and agents using two independent controls:
  - **Group by:** Project, Agent, Last Updated, Status, or Flat list. With Group by set to Project, and with the search box empty and no agent selected, drag a project header to reorder the project groups. Alt+Arrow Up and Alt+Arrow Down do the same while a project header is focused. Sessions inside a group keep their order, and the Unassigned group stays where it is. The order is remembered the next time Iris opens. **Reset project order**, under the Group by control, puts the groups back into automatic order.
  - **Order by:** Last Updated, Created, Status, Agent, Project, or Title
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
3. *(Optional, recommended for multi-project session grouping)* Install the bundled `plugins/iris-gateway-bridge` plugin into your Hermes home so sessions expose their project folder (`cwd`) and git branch over `:8642` and persist `cwd` on `POST /api/sessions`. See [plugins/iris-gateway-bridge/README.md](plugins/iris-gateway-bridge/README.md).

## Configuration

Iris stores your hosts, agents, project roots, and UI preferences in `%APPDATA%\iris\Iris\config\config.json` (Windows) / XDG config (Linux/macOS). Gateway API bearer tokens are stored in your OS credential manager (Windows Credential Manager, macOS Keychain, or Linux Secret Service) under service `dev.iris.desktop` — never in plain-text config files.

The full path of the config file on your computer is shown in **Settings → About**, with a button that opens its folder. You do not need to edit it by hand: hosts, access tokens, agents and projects are managed in **Settings**, and every change takes effect at once, without restarting Iris.

## Settings

Click the gear button at the right end of the top bar, or press `Ctrl+,` (`Cmd+,` on macOS), to open Settings. Settings fills the window below the top bar, with the sections on the left. Press `Esc`, click **Close**, or click the gear again to return to exactly where you were: the open session and your place in its transcript are kept, and a running agent keeps streaming while Settings is open.

Every change applies at once and is saved to your config file. There is no Save button.

- **Appearance**
  - **Chat width:** how wide the transcript and the message box are. They always share one width.
    - **Narrow:** a short line length that is easy to read.
    - **Comfortable:** the standard width (default).
    - **Wide:** more room for tables, code and tool output.
    - **Full:** from one edge of the chat area to the other.

    The width is measured inside the chat area, not the window. Narrow, Comfortable and Wide are upper limits for a centered column. When the chat area is smaller than the limit (a small window or a wide sidebar), the chat uses the width that is there, so in a small chat area all four choices look the same. Press `Ctrl+Shift+W` anywhere in Iris to step through the four widths without opening Settings.
  - **Session list density:** Comfortable shows two lines for each session, Compact shows one.
- **Sidebar:** Group sessions by, Sort sessions by, Sort direction, and **Reset project order**. These are the same preferences the controls at the top of the sidebar change; use whichever is closer.
- **About:** the Iris version, the commit and date of the build you are running, and the location of your config file with **Open containing folder**.
- **Hosts & gateways** and **Agents & projects:** add, edit and remove hosts, access tokens, agents and projects. Both are described below. These are records rather than single switches, so each form has its own **Add** or **Save** button; the change is written and applied the moment you press it.

The small gear inside the sidebar is a different control: it opens the session list's display options (compact rows, archived sessions, bot and cron sessions, refresh).

### Hosts & Gateways

**Settings → Hosts & gateways** lists every host with its live status (online or offline, response time and gateway version), whether an access token is set, and how many agents use it. The status refreshes while the section is open.

- **Add or edit a host:** give it a name and the gateway address, for example `http://127.0.0.1:8642`. Iris warns when an address on another computer uses plain `http`, because the token and your chats would travel unencrypted; you can still save it. For a gateway on this computer you can also set the Hermes home folder, the command Iris runs to restart the gateway, and how long a restart may take (30 to 3600 seconds, default 300).
- **Access token:** Iris only shows whether a token is **Set** or **Not set**. Type the gateway's API key and choose **Set** (or **Replace**); **Clear** deletes it after you confirm. The token goes straight to your system credential store, the field is emptied as soon as you submit it, and the token is never shown again. A host that reads its token from an environment variable shows the variable's name and cannot be changed here.
- **Test connection:** checks the address and token you have typed, before you save. The result says which case applies: the address is unreachable, something answers that is not a Hermes gateway, the gateway is reachable but rejected the token, it is reachable and needs a token, it is reachable but reports a problem, or it is healthy. When you edit an existing host and leave the token field empty, the stored token is used.
- **Remove a host:** removing a host also deletes its stored token. If agents use the host, Iris asks you to either move them to another host or remove them too; it never leaves an agent pointing at a host that is gone.

### Agents & Projects

**Settings → Agents & projects** manages the agents Iris shows and the project folders sessions are grouped under.

- **Agents:** an agent is one Hermes profile on one host. Set its name, color (one of the theme colors, or **Custom** for any color), host, optional profile (leave empty for the host's main profile), and optional default project. For a gateway on this computer, Iris suggests the profiles it finds in the Hermes home; for any host you can type the profile name. Two agents cannot use the same host and profile. Removing an agent only removes it from Iris: its sessions stay on the gateway and return if you add the agent again.
- **Projects:** a project is a name for a folder. Type the folder path as it is on the gateway host, which may be another computer; leave the name empty to use the folder's own name. Renaming a project keeps its place in a custom sidebar order, and changing its folder updates agents that had it as their default project. When you remove a project that is an agent's default project, choose whether those agents get no default or another project instead.

### Project Folders, Inferred Badges & `Unassigned`

- **Per-agent default folder (`defaultProject`):** Each agent can have a default project (**Settings → Agents & projects**), stored as the `defaultProject` folder path in `config.json`. When you click **+ New** (`Ctrl+N`), Iris uses the project you selected or currently have in view, and otherwise falls back to that agent's `defaultProject`.
- **Inferred project badges:** Older or chat-only sessions may have no working folder recorded in Hermes. If that agent has a `defaultProject` configured, Iris groups the session under that project and marks it with a dashed **inferred** tag so you can tell it was not explicitly recorded.
- **Unassigned:** **Unassigned** means no working folder was recorded for the session and the session's agent has no `defaultProject` configured.

Host tokens are normally set in **Settings → Hosts & gateways**. To store one from a terminal instead, without writing it to shell history or disk:
```powershell
$env:IRIS_SECRET_REF = "iris:host:local"
$env:IRIS_SECRET_VALUE = "<your-api-server-key>"
cargo run --manifest-path src-tauri/Cargo.toml --example set_secret
Remove-Item Env:IRIS_SECRET_REF, Env:IRIS_SECRET_VALUE
```

## Chat Workspace & Slash Commands

- **Durable streaming:** Runs execute via Hermes `/v1/runs` and continue streaming in the background even when you switch to another session. Reconnecting replays missed frames automatically via `Last-Event-ID`.
- **Mid-turn controls:** While an agent is running, type guidance and click **Steer** (or press `Enter`) to course-correct mid-turn, or click **Stop** (`/stop`) to cancel cleanly.
- **Inline approvals:** When an agent pauses for tool consent, an amber approval card appears above the composer (and a badge lights up in the header & sidebar) with one-click **Approve Once**, **Allow Session**, **Always Allow**, and **Deny** actions.
- **`/` palette:** Type `/` in the composer to fuzzy-search that agent's installed skills (`GET /v1/skills`) alongside built-in Iris commands (`/new`, `/model`, `/fork`, `/stop`, `/title <name>`).
- **Per-session model picker:** The active model's name sits in the composer bar at the bottom of the chat, next to **+ Attach**. Click it (or type `/model`) to open the picker just above the composer. Click a model to switch the session to it; optionally choose a reasoning effort (Default, Off, Low, Med, High) first. The picker closes after a pick, on `Esc`, or when you click outside it.
  - **Every provider, collapsed:** All providers your gateway reports are listed, each as a collapsed row showing its name, badges (**connected**, **custom**, **default**, or **not connected**) and model count. Click a row to expand its full model list. Providers that are not connected are listed last. An **active** badge marks the provider that holds the session's current model.
  - **Search:** Type in the search box to see matching models across all providers, with their providers expanded automatically. Clear the search to return to the collapsed list.
  - **Favorites:** Click the star next to any model to pin it to the **Favorites** section at the top of the picker; click the star again to remove it. Favorites are saved with your UI preferences and survive restarts. A favorite your gateway no longer offers stays listed as **unavailable** until you unstar it.
  - **Keyboard:** The search box is focused when the picker opens; `Tab` or the `↑`/`↓` arrow keys move through providers, models and stars, and `Enter` activates the focused item.
- **Attachments:** Paste screenshots (`Ctrl+V`), drag-and-drop images or text/code files onto the chat window, or click **+ Attach**.

## Keyboard Shortcuts

- `Ctrl+K` — Focus session search/filter bar
- `Ctrl+N` — Open the New Session modal (pick Host/Agent, Project Folder, optional Title & Model)
- `Ctrl+Shift+A` — Jump directly to the next session waiting for tool approval
- `Ctrl+1` / `Ctrl+2` — Switch between **Sessions** and **Crons** views
- `Ctrl+R` — Refresh hosts and sessions without reloading the window
- `Ctrl+,` (`Cmd+,` on macOS) — Open or close Settings; `Esc` also closes it
- `Ctrl+Shift+W` — Step through the chat widths (Narrow, Comfortable, Wide, Full)
- `Right-click` on any session row — Pin/Unpin, Rename, Fork, Archive/Unarchive, or Delete

## Account Switcher & Crons

- **Account Switcher pill (Header):** When `accountSwitcher` is configured in `config.json`, Iris displays the active Claude and Codex accounts in the top bar. Click the pill to run a live preflight check, pick target accounts, and switch—Iris stays open through any gateway restart and reconnects automatically when `/health` returns `200`.
- **Crons tab:** Click **Crons** in the top bar (`Ctrl+2`) to view, search, and filter scheduled jobs across all connected hosts and agents, or create, edit, pause, resume, delete, and **Run Now** from one screen.
- **Background Approval Alerts:** When an unselected session (or unfocused window) pauses for tool approval, Iris flags the window title and raises a native desktop notification so you can jump straight to the approval card.
- **Deploy / Reload Banner:** When running from a local Iris checkout, a top banner appears automatically whenever Iris (UI or Rust backend) has newer commits or a newly compiled binary on disk, or when the `iris-gateway-bridge` plugin or local Hermes gateway needs a restart. Click **Reload UI**, **Rebuild & Restart**, or **Sync & Restart Gateway** directly from the banner (with an inline safeguard whenever agent runs are active).
  - **Restarting the local gateway takes a while:** stopping the running gateway and booting a new one usually takes 2 to 4 minutes. During that time the banner stays blue and shows what Iris sees, with the elapsed time: **Stopping local gateway…** while the old gateway still answers, then **Local gateway is starting…** once its port has closed. The banner disappears when the gateway is healthy again and Iris reconnects by itself.
  - **If it takes longer than 5 minutes:** the banner changes to **Local gateway is still starting**. Nothing has failed; Iris keeps watching and clears the banner by itself when the gateway answers. Do not restart the gateway again while it is starting, because that stops the boot and begins it again. If the gateway really did not come up, dismiss the banner (**×**) and the **Restart Gateway** button is offered again. To allow more time, set `gatewayRestartTimeoutSecs` (in seconds) on the local host in `config.json`.
  - **Real failures:** if the restart command itself fails (for example, `hermes` is not on your `PATH`), the banner turns red and shows the end of the command's output.
  - **When the banner asks for a gateway restart:** only when the local gateway is offline or reports a degraded state, or when the installed `iris-gateway-bridge` files differ from the ones in your Iris checkout. A rejected gateway API key shows on the host pill in the header but does not ask for a restart, because restarting does not fix a key.
