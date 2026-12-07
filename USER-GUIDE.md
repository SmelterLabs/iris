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
3. *(Optional, recommended for multi-project session grouping)* Install the bundled `plugins/iris-gateway-bridge` plugin into your Hermes home so sessions expose their project folder (`cwd`) and git branch over `:8642`. See [plugins/iris-gateway-bridge/README.md](plugins/iris-gateway-bridge/README.md).

## Configuration

Iris stores your hosts, agents, project roots, and UI preferences in `%APPDATA%\iris\Iris\config\config.json` (Windows) / XDG config (Linux/macOS). Gateway API bearer tokens are stored in your OS credential manager (Windows Credential Manager, macOS Keychain, or Linux Secret Service) under service `dev.iris.desktop` — never in plain-text config files.

To store a host token from a terminal without writing it to shell history or disk:
```powershell
$env:IRIS_SECRET_REF = "iris:host:local"
$env:IRIS_SECRET_VALUE = "<your-api-server-key>"
cargo run --manifest-path src-tauri/Cargo.toml --example set_secret
Remove-Item Env:IRIS_SECRET_REF, Env:IRIS_SECRET_VALUE
```

## Keyboard Shortcuts

- `Ctrl+K` — Focus session search/filter bar
- `Ctrl+N` — Open the New Session modal (pick Host/Agent, Project Folder, optional Title & Model)
- `Right-click` on any session row — Pin/Unpin, Rename, Fork, Archive/Unarchive, or Delete

*(Streaming chat composer, `/` skills, inline tool approvals, Account Switcher, and Crons tab land in milestones M3–M5.)*
