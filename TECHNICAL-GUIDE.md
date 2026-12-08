# Iris — Technical Guide

Complete technical reference for picking up Iris with zero prior context.

## 1. Purpose & Core Architecture

Iris is a native desktop workspace for headless **Hermes Agent** gateways (`:8642`). Instead of bundling Electron or spawning per-profile `hermes serve` JSON-RPC backends, Iris connects directly over HTTP and Server-Sent Events (SSE) to already-running multiplexed Hermes gateways across one or more hosts.

```mermaid
flowchart LR
    subgraph Desktop["Iris Native App (Tauri 2)"]
        FE["Svelte 5 + TypeScript UI<br/>(Vite + Tailwind CSS v4)"]
        BE["Rust Core<br/>(Tauri IPC, reqwest HTTP/SSE,<br/>OS keyring, config store)"]
        FE <-->|Tauri Commands & Events| BE
    end

    BE -->|HTTP / SSE :8642| H1["Local Host Gateway<br/>root + /p/<profile>"]
    BE -->|HTTP / SSE :8642| H2["Remote Host Gateways<br/>root + /p/<profile>"]
    BE -->|Local CLI / Worker| SW["Account Switcher (optional)"]
```

### Architectural Decisions & Rationale

| Decision | Choice | Why |
|---|---|---|
| Desktop runtime | **Tauri 2 (Rust + OS WebView2)** | Cuts RAM dramatically vs. Electron (~100–160 MB vs. 600 MB–1.5 GB+) while preserving full modern rich-text chat rendering (GFM tables, code highlighting, cross-bubble text selection, inline images, drag-and-drop) that pure-Rust GUI toolkits struggle with. |
| Frontend framework | **Svelte 5 + Tailwind CSS v4** | Compiled reactivity with zero virtual-DOM overhead, small bundle, minimal heap footprint, and fast streaming token updates. |
| Gateway transport | **HTTP/SSE against `:8642` (`/api/*`, `/v1/*`)** | Multiplexed gateways already serve every profile (`/p/<profile>`) without spawning per-profile backend processes. Switching agents or hosts is a URL prefix change (~50 ms), and gateway restarts require no desktop restart. |
| Secret handling | **Rust-only credential injection** | Gateway bearer tokens are resolved by Rust (OS Credential Manager / keyring or configured secret command) and never leave Rust memory. The webview never holds raw gateway keys. |
| Session `cwd` / git metadata | **Optional companion plugin (`plugins/iris-gateway-bridge/`)** | Hermes's SQLite `sessions` schema stores `cwd`, `git_branch`, `git_repo_root`, `billing_provider`, and `last_activity_at`, but stock `GET /api/sessions` omits them. A tiny plugin surfaces them without maintaining a Hermes core fork, and Iris degrades cleanly to configured default folders when the plugin is absent. |

### Rejected Alternatives
- **Forking and stripping Hermes:** Rejected because deleting upstream features guarantees heavy merge conflicts on every provider/security update.
- **Rebuilding Hermes's provider OAuth + tool loop from scratch:** Rejected because maintaining subscription OAuth flows, token refresh pools, and provider ToS compliance across multiple vendors is a permanent high-maintenance burden better absorbed by headless Hermes.
- **Pure Rust immediate/retained GUI (egui/Iced/GPUI):** Rejected for v1 because rich chat document ergonomics (wrapping tables, multi-message text selection, syntax highlighting, clipboard image paste) carry disproportionate engineering cost for ~60–80 MB of marginal RAM savings.

---

## 2. Repository Layout

```text
C:\Dev\Iris\
├── AGENTS.md                       # Canonical agent instructions
├── CLAUDE.md                       # Loader pointer to AGENTS.md
├── TECHNICAL-GUIDE.md              # This file
├── USER-GUIDE.md                   # End-user setup and usage guide
├── README.md                       # Project overview
├── package.json                    # Frontend + Tauri scripts (pnpm)
├── vite.config.ts                  # Vite 8 + Svelte 5 + Tailwind v4
├── tsconfig.json                   # TypeScript configuration
├── index.html                      # Single-page entry point
├── src/                            # Svelte 5 frontend
│   ├── main.ts
│   ├── app.css
│   ├── App.svelte
│   └── lib/                        # Types, IPC wrappers, stores, components
├── src-tauri/                      # Rust Tauri 2 backend
│   ├── Cargo.toml
│   ├── build.rs
│   ├── tauri.conf.json
│   ├── capabilities/default.json
│   ├── icons/
│   └── src/
│       ├── main.rs
│       ├── lib.rs                  # Tauri IPC commands & SSE stream emitter
│       ├── config.rs               # User config schema (hosts, agents, projects)
│       ├── deploy.rs               # Build-stamp staleness detection, rebuild/relaunch, local gateway restart
│       ├── secrets.rs              # OS keyring + env: bearer token resolution
│       ├── gateway.rs              # Multi-host :8642 HTTP/SSE client & normalizer
│       └── switcher.rs             # Optional local account-switcher bridge
└── plugins/
    └── iris-gateway-bridge/        # Optional Hermes :8642 metadata plugin
        ├── plugin.yaml
        ├── __init__.py
        ├── README.md
        └── tests/
```

---

## 3. Hermes Gateway Contract (`:8642`)

Each configured agent maps to a base URL:
- Root profile on a host: `<host.base_url>` (e.g., `http://127.0.0.1:8642`)
- Named profile on a host: `<host.base_url>/p/<profile>`

Endpoints Iris consumes:

| Capability | Method & Path | Notes |
|---|---|---|
| Host health | `GET /health`, `GET /health/detailed` | Used for status indicators and auto-reconnect after gateway restarts |
| Session list | `GET /api/sessions` | Supports `limit`, `offset`, `source`, `title`, `include_hidden`, `include_children` |
| Session CRUD | `POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/{id}`, `POST /api/sessions/{id}/fork` | Pin, rename, archive, fork, delete |
| Messages | `GET /api/sessions/{id}/messages` | Full message history with tool calls & reasoning |
| Durable runs & SSE | `POST /v1/runs`, `GET /v1/runs/{id}`, `GET /v1/runs/{id}/events` | Primary execution path; survives session switches |
| Mid-turn control | `POST /v1/runs/{id}/approval`, `POST /v1/runs/{id}/steer`, `POST /v1/runs/{id}/stop` | Inline tool approvals, steering, cancellation |
| Fallback stream | `POST /api/sessions/{id}/chat/stream` | Compatible SSE streaming endpoint |
| Skills catalog | `GET /v1/skills` | Per-profile installed skills for `/` autocomplete |
| Model picker | `GET /api/model/options`, `POST /api/sessions/{id}/model` | Lists all connected subscription & local providers; per-session model lock |
| Crons / jobs | `GET/POST/PATCH/DELETE /api/jobs`, `/pause`, `/resume`, `/run` | Unified schedule management across hosts |

---

## 4. Runtime Configuration Schema

User configuration is stored outside the repository at the OS app-config directory (`%APPDATA%\Iris\config.json` on Windows):

```json
{
  "version": 1,
  "hosts": [
    {
      "id": "local",
      "name": "Local Workstation",
      "baseUrl": "http://127.0.0.1:8642",
      "secretRef": "iris:host:local"
    }
  ],
  "agents": [
    {
      "id": "local-root",
      "hostId": "local",
      "profile": null,
      "name": "Primary",
      "color": "#6366f1",
      "defaultProject": "/path/to/default-workspace"
    }
  ],
  "projects": [
    {
      "id": "demo-app",
      "name": "Demo App",
      "path": "/path/to/demo-app"
    }
  ],
  "ui": {
    "groupBy": "project",
    "orderBy": "updated",
    "orderDirection": "desc",
    "density": "comfortable"
  }
}
```

Secrets are referenced by `secretRef` and resolved from the OS credential store (Windows Credential Manager via `keyring`) in Rust — raw keys are never written to `config.json`.

Hosts may optionally specify `hermesHome` (local Hermes data directory) and `gatewayRestartCommand` (custom shell command for restarting a local Hermes `:8642` gateway; defaults to `hermes gateway restart`).

### Deploy / Reload Banner (`build.rs`, `deploy.rs`, `DeployBanner.svelte`)

- **Build-time stamping (`src-tauri/build.rs`):** Stamps `IRIS_BUILD_SHA`, `IRIS_BUILD_DATE`, `IRIS_UI_SOURCE_SHA`, `IRIS_RUST_SOURCE_SHA`, `IRIS_PLUGIN_SOURCE_SHA`, and `IRIS_REPO_DIR` into the compiled binary (falling back to `"unstamped"` when git is unavailable) with targeted `.git/HEAD` rerun hints.
- **Backend status & actions (`src-tauri/src/deploy.rs`):** Exposed via `get_deploy_status`, `reload_or_restart_app`, `restart_local_gateway`, and `dismiss_deploy_error`. Compares stamped SHAs against the local checkout, checks whether a newer release binary exists on disk, detects `plugins/iris-gateway-bridge/` drift or local gateway health issues, and tracks in-flight active runs. Packaged binaries without a local checkout degrade cleanly to all-false.
- **Top banner (`src/lib/components/DeployBanner.svelte` + `src/lib/deploy.ts`):** Polls lazily (pausing when hidden), warns when runs are active with inline confirmation, reloads the WebView directly for UI-only dev changes, runs `pnpm run tauri build --no-bundle` and relaunches for release/Rust updates, and syncs `iris-gateway-bridge` + restarts the local gateway in one click.

---

## 5. Build, Test, and Verification

- **Toolchain verified:** `rustc 1.96+`, `node 24+`, `pnpm 11+`, Python 3.11+ (for plugin tests).
- `pnpm run check` — TypeScript + Svelte compilation checks.
- `pnpm run test` — Vitest unit tests for frontend logic (session grouping/sorting, SSE reducer, skill filtering).
- `pnpm run build` — Production Vite bundle into `dist/`.
- `cargo test --manifest-path src-tauri/Cargo.toml` — Rust config, IPC, and gateway client tests.
- `python -m pytest plugins/iris-gateway-bridge/tests` — Companion plugin unit tests.
- `pnpm run tauri dev` — Launches native desktop window for interactive verification.
- `pnpm run tauri build --no-bundle` — Builds the standalone release `iris.exe` with `dist/` embedded (always use Tauri CLI rather than bare `cargo build --release` so `custom-protocol` is enabled).

---

## 6. Known Limitations & Planned Extensions

- **Current milestone:** **V1 complete (M0–M5)** — Rust multi-host `:8642` HTTP/SSE client + OS keyring secrets, unified two-dial session pane with quick presets, durable `/v1/runs` streaming with `Last-Event-ID` resume, inline tool approvals + desktop alerts, mid-turn steer/stop, `/` skill & command palette, per-session model switcher, header Account Switcher pill with reconnect, and unified cross-host Crons manager.
- **Phase 2 hooks:** Modular sidebar/header slots are designed from day one to host optional extensions (standalone voice service button, lazy-loaded external workspace tab, cross-session FTS search) with zero coupling to the core chat engine.
