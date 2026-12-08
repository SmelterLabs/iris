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

The full path of the config file on your computer is shown in **Settings → About**, with a button that opens its folder.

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
- **Models & providers:** which model providers each host is signed in to, and how to sign in. See **Settings: Models & Providers** below.
- **Accounts:** the optional account switcher. See **Settings: Accounts** below.
- **About:** the Iris version, the commit and date of the build you are running, and the location of your config file with **Open containing folder**.

The small gear inside the sidebar is a different control: it opens the session list's display options (compact rows, archived sessions, bot and cron sessions, refresh).

### Project Folders, Inferred Badges & `Unassigned`

- **Per-agent default folder (`defaultProject`):** Each agent entry in `config.json` accepts an optional `defaultProject` folder path. When you click **+ New** (`Ctrl+N`), Iris uses the project you selected or currently have in view, and otherwise falls back to that agent's `defaultProject`.
- **Inferred project badges:** Older or chat-only sessions may have no working folder recorded in Hermes. If that agent has a `defaultProject` configured, Iris groups the session under that project and marks it with a dashed **inferred** tag so you can tell it was not explicitly recorded.
- **Unassigned:** **Unassigned** means no working folder was recorded for the session and the session's agent has no `defaultProject` configured.

To store a host token from a terminal without writing it to shell history or disk:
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

- **Account Switcher pill (Header):** When the account switcher is turned on (see **Settings: Accounts** below), Iris displays the active Claude and Codex accounts in the top bar. Click the pill to run a live preflight check, pick target accounts, and switch—Iris stays open through any gateway restart and reconnects automatically when `/health` returns `200`.
- **Crons tab:** Click **Crons** in the top bar (`Ctrl+2`) to view, search, and filter scheduled jobs across all connected hosts and agents, or create, edit, pause, resume, delete, and **Run Now** from one screen.
- **Background Approval Alerts:** When an unselected session (or unfocused window) pauses for tool approval, Iris flags the window title and raises a native desktop notification so you can jump straight to the approval card.
- **Deploy / Reload Banner:** When running from a local Iris checkout, a top banner appears automatically whenever Iris (UI or Rust backend) has newer commits or a newly compiled binary on disk, or when the `iris-gateway-bridge` plugin or local Hermes gateway needs a restart. Click **Reload UI**, **Rebuild & Restart**, or **Sync & Restart Gateway** directly from the banner (with an inline safeguard whenever agent runs are active).
  - **Restarting the local gateway takes a while:** stopping the running gateway and booting a new one usually takes 2 to 4 minutes. During that time the banner stays blue and shows what Iris sees, with the elapsed time: **Stopping local gateway…** while the old gateway still answers, then **Local gateway is starting…** once its port has closed. The banner disappears when the gateway is healthy again and Iris reconnects by itself.
  - **If it takes longer than 5 minutes:** the banner changes to **Local gateway is still starting**. Nothing has failed; Iris keeps watching and clears the banner by itself when the gateway answers. Do not restart the gateway again while it is starting, because that stops the boot and begins it again. If the gateway really did not come up, dismiss the banner (**×**) and the **Restart Gateway** button is offered again. To allow more time, set `gatewayRestartTimeoutSecs` (in seconds) on the local host in `config.json`.
  - **Real failures:** if the restart command itself fails (for example, `hermes` is not on your `PATH`), the banner turns red and shows the end of the command's output.
  - **When the banner asks for a gateway restart:** only when the local gateway is offline or reports a degraded state, or when the installed `iris-gateway-bridge` files differ from the ones in your Iris checkout. A rejected gateway API key shows on the host pill in the header but does not ask for a restart, because restarting does not fix a key.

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
