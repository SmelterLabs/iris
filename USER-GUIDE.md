# Iris — User Guide

Iris is a fast, lightweight native desktop app for working with your **Hermes Agent** profiles across one or more machines — without running a heavy Electron client.

## What Iris Does

- **One instant window for all your agents and servers:** Switch between agents on your local computer and remote servers in milliseconds over Hermes's `:8642` gateway API.
- **Two-dial session organization:** Organize conversations across all your projects and agents using two independent controls:
  - **Group by:** Project, Agent, Last Updated, Status, or Flat list
  - **Order by:** Last Updated, Created, Status, Agent, Project, or Title
- **Full `/skill` autocomplete:** Type `/` in any chat to see and run that agent's installed skills, plus quick session actions (`/new`, `/model`, `/fork`, `/stop`, `/title`).
- **Every connected model & subscription:** Pick any provider configured on your Hermes gateway (subscription providers and local models) per session.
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
- **Per-session model switcher:** Click the model pill in the session header (or type `/model`) to search all connected providers and optionally pick a reasoning effort level.
- **Attachments:** Paste screenshots (`Ctrl+V`), drag-and-drop images or text/code files onto the chat window, or click **+ Attach**.

## Keyboard Shortcuts

- `Ctrl+K` — Focus session search/filter bar
- `Ctrl+N` — Open the New Session modal (pick Host/Agent, Project Folder, optional Title & Model)
- `Ctrl+Shift+A` — Jump directly to the next session waiting for tool approval
- `Ctrl+1` / `Ctrl+2` — Switch between **Sessions** and **Crons** views
- `Ctrl+R` — Refresh hosts and sessions without reloading the window
- `Right-click` on any session row — Pin/Unpin, Rename, Fork, Archive/Unarchive, or Delete

## Account Switcher & Crons

- **Account Switcher pill (Header):** When `accountSwitcher` is configured in `config.json`, Iris displays the active Claude and Codex accounts in the top bar. Click the pill to run a live preflight check, pick target accounts, and switch—Iris stays open through any gateway restart and reconnects automatically when `/health` returns `200`.
- **Crons tab:** Click **Crons** in the top bar (`Ctrl+2`) to view, search, and filter scheduled jobs across all connected hosts and agents, or create, edit, pause, resume, delete, and **Run Now** from one screen.
- **Background Approval Alerts:** When an unselected session (or unfocused window) pauses for tool approval, Iris flags the window title and raises a native desktop notification so you can jump straight to the approval card.
