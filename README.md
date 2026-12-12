# Iris

**The fast, native desktop workspace for headless Hermes Agent gateways.**

![Iris desktop workspace](docs/images/iris-hero.png)

Iris replaces heavy Electron clients with an instant, low-memory **Tauri 2 (Rust) + Svelte 5** desktop app that connects directly to one or more headless **Hermes Agent** gateways (`:8642`) over HTTP/SSE. Run all of your local and remote agents, projects, models, approvals, and scheduled jobs from one calm, responsive window — at a fraction of the RAM (~100–160 MB) and with zero per-profile backend spawning.

## Why Iris

- **Browse beside your chat on Windows.** Open a site in the [Browser tab](USER-GUIDE.md#browser), bring over sign-ins for sites you choose and add your own extensions. The browser has its own profile and shuts down when you close the workspace rail.
- **Built for speed and low memory:** Native OS webview + Rust backend instead of Electron. Cold start is instant, streaming stays smooth during long tool runs, and switching between agents or servers takes ~50 ms.
- **One window for every host and profile:** Talk to local and remote Hermes gateways (`:8642` and `/p/<profile>`) side by side. Restart a headless gateway or switch provider accounts without ever restarting Iris — stateless HTTP/SSE reconnects automatically when `/health` returns `200`.
- **Organized the way you actually work:** Two-dial session sidebar (**Group By** Updated, Project, Status, Agent, or None; **Order By** Updated, Created, Status, Name, Project, or Agent) with live animated status symbols, unread tracking, drag-to-reorder projects, pinning, and instant search (`Ctrl+K`).
- **A chat workspace that stays readable:** Content-sized bubbles, a quiet collapsible tool/reasoning activity stream that scrolls inside its own 10-row window, mid-turn steering and stop controls, gateway-wide inline tool approvals, inline media rendering (`MEDIA:` directives and local/remote images, audio, and video), and composer attachments with `@` project file references.
- **Every model, lab logo, and fallback chain in one place:** Unified model picker with full-colour provider/lab logos, favorites, per-session model persistence, reasoning effort control, and global or per-agent default models and ordered fallback chains with transparent in-chat switch notices.
- **Automatic session naming, `/skill` palette, Crons & `iris://` deep links:** Background LLM session titling, `/` skill autocomplete, unified scheduled jobs management across all connected hosts, live status bar metrics (context usage, prompt-cache countdown, tokens/sec, and clearly separated **Iris** app and **Hermes** gateway versions), and an in-app updater with a **Stable** (default) / **Main** channel toggle.
- **Credentials stay in Rust:** Gateway bearer tokens live in your OS credential store (Windows Credential Manager, macOS Keychain, or Linux Secret Service) and are injected exclusively by Rust — never exposed to the frontend webview or written in plain text.
- **Zero Hermes core fork:** Ships with an optional standalone companion plugin ([plugins/iris-gateway-bridge](plugins/iris-gateway-bridge/README.md)) that adds session `cwd`/git metadata persistence, remote folder & file browsing, streamed remote uploads, inline remote media delivery, live session metrics, fallback chain sync, title generation, and provider sign-in helpers — while degrading cleanly whenever it isn't installed.

## Getting Started

### Install on Windows
Download and run the latest `Iris_<version>_x64-setup.exe` installer from the [Releases](https://github.com/SmelterLabs/iris/releases) page, launch Iris, and connect your local or remote Hermes gateway (`:8642`) in **Settings → Hosts & gateways**.

### Build from Source
Requires [Node.js](https://nodejs.org/) + [pnpm](https://pnpm.io/) and a [Rust toolchain](https://rustup.rs/).

```powershell
pnpm install
pnpm run tauri dev
```

To build a release Windows installer bundle:

```powershell
pnpm run tauri build -- --bundles nsis
```

## Documentation

- [USER-GUIDE.md](USER-GUIDE.md) — setup, workspace features, settings, and keyboard shortcuts
- [TECHNICAL-GUIDE.md](TECHNICAL-GUIDE.md) — architecture, gateway contracts, and build/test commands
- [CHANGELOG.md](CHANGELOG.md) — release history and notable changes
- [plugins/iris-gateway-bridge/README.md](plugins/iris-gateway-bridge/README.md) — optional Hermes gateway companion plugin
