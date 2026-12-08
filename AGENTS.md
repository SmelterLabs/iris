# Iris — Agent Instructions

Canonical instructions for any coding agent (Claude Code, Codex, Hermes, Antigravity) working in this repository.

## What Iris Is

Iris is a fast, lightweight native desktop client built with **Tauri 2 (Rust)** and **Svelte 5 (TypeScript / Vite / Tailwind CSS v4)** for operating one or more headless **Hermes Agent** gateways (`:8642` HTTP/SSE API) across local and remote hosts. It replaces heavy desktop clients with an instant multi-host, multi-agent, multi-project workspace while keeping headless Hermes responsible for model providers, subscriptions, tools, MCP servers, messaging bridges, and cron execution.

## Startup Reads

Before making changes in any session:
1. Read `TECHNICAL-GUIDE.md` for architecture, gateway contracts, build/test commands, and design rules.
2. Read the git-ignored local working record in the repository root if present: `current-work.md`, `plans/`, and recent entries in `journal/`. (A clean checkout or task copy does not include git-ignored files; read them from the primary working copy when working in a worktree.)

## Modes of Work

- **Direct desktop session** in the project root: read startup files, implement on a feature or fix branch, verify with tests and live UI inspection, update docs, and open a Pull Request.
- **Delegated / task-copy session**: stay strictly within the assigned slice on a branch; never commit git-ignored working-record files or personal/local environment configuration.

## Pull Request & Product-Only Repository Rule

Every change to `main` must go through a branch and Pull Request (never push directly to `main`), and every tracked file, test fixture, commit message, PR title, PR description, and release/update note must be written for an external developer or user who installs, configures, or contributes to Iris:
- Never hardcode or mention personal names, private hostnames, Tailscale URLs, local machine paths, credentials, or private agent names in code, commits, PRs, or update notes.
- Write PR summaries and update notes from an external user's perspective (what changed, why it matters, and how it behaves in Iris), not as internal scratchpad notes.
- All host URLs, agent rosters, project roots, and secrets come from user runtime configuration (`%APPDATA%\Iris\config.json` on Windows / XDG config on Linux/macOS) and the OS credential store.
- Test fixtures use invented generic data (e.g., `host-local`, `agent-alpha`, `/workspace/demo-app`).

## Build, Test, and Run Commands

```powershell
# Install frontend dependencies
pnpm install

# Frontend typecheck & tests
pnpm run check
pnpm run test

# Frontend production build
pnpm run build

# Rust backend check & tests
cargo test --manifest-path src-tauri/Cargo.toml

# Run native Tauri desktop app in development mode
pnpm run tauri dev

# Build release desktop bundle
pnpm run tauri build

# Companion Hermes gateway plugin tests
python -m pytest plugins/iris-gateway-bridge/tests
```

## Engineering Guardrails

- **Keep RAM and startup lean:** avoid heavy frontend state frameworks, unnecessary background polling, or keeping unused webviews alive.
- **Credentials stay in Rust:** API bearer tokens are resolved and injected exclusively in the Rust backend; never send gateway bearer tokens to the frontend webview or persist them in browser `localStorage`.
- **Stateless HTTP/SSE resilience:** the gateway may restart independently (e.g., during provider account switches or headless updates). Iris must degrade gracefully and reconnect cleanly when `/health` returns `200`, never requiring an app restart.
- **No Hermes core forks:** any gateway extension Iris benefits from (such as exposing session `cwd` and git metadata) ships as an optional standalone Hermes plugin under `plugins/iris-gateway-bridge/` and degrades cleanly when absent.
- **Single-instance & live UI testing:** Iris enforces a single desktop instance by default. When launching a temporary dev or test window while another Iris instance is already running, set `IRIS_ALLOW_MULTI_INSTANCE=1` and always close the test window when finished.
- **Documentation stays current:** update `TECHNICAL-GUIDE.md` on architecture or contract changes and `USER-GUIDE.md` on any user-facing behavior change before finishing a milestone.
