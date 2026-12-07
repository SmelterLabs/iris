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

Iris stores your hosts, agents, project roots, and UI preferences in `%APPDATA%\Iris\config.json` (Windows). Gateway API keys are stored in Windows Credential Manager rather than plain-text config files.

*(Configuration UI and full interactive workflows are being built across milestones M1–M5.)*
