# Iris

A fast, low-memory native desktop workspace for headless **Hermes Agent** gateways (`:8642`), built with **Tauri 2 (Rust)** and **Svelte 5**.

## Highlights

- **Instant multi-host, multi-agent switching** over stateless HTTP/SSE — no Electron overhead and no per-profile backend spawning.
- **Two-dial session sidebar** (Group By + Order By) with live animated status symbols, unread tracking, project grouping, drag-to-reorder, and instant search (`Ctrl+K`).
- **Rich chat workspace** with durable `/v1/runs` streaming, quiet collapsible activity streams, inline media rendering, composer attachments and `@` file references, mid-turn steering, and gateway-wide inline tool approvals.
- **Unified model picker & fallback chains** with full-colour provider/lab logos, favorite models, per-session model persistence, and global or per-agent fallback lists.
- **Native `/skill` palette, automatic session naming, unified Crons management, `iris://` deep links, and Rust-only OS credential storage.**
- **Zero Hermes core fork:** optional standalone companion plugin ([plugins/iris-gateway-bridge](plugins/iris-gateway-bridge/README.md)) enriches session project/git metadata, remote browsing, uploads, live metrics, and title generation while degrading cleanly when absent.

## Getting Started

### Install from Releases
Download the latest installer from the [Releases](https://github.com/SmelterLabs/iris/releases) page, launch Iris, and connect your local or remote Hermes gateway (`:8642`) in **Settings → Hosts & gateways**.

### Build from Source
Requires [Node.js](https://nodejs.org/) + [pnpm](https://pnpm.io/) and a [Rust toolchain](https://rustup.rs/).

```powershell
pnpm install
pnpm run tauri dev
```

To build a release desktop installer bundle:

```powershell
pnpm run tauri build
```

## Documentation

- [USER-GUIDE.md](USER-GUIDE.md) — setup, workspace features, settings, and keyboard shortcuts
- [TECHNICAL-GUIDE.md](TECHNICAL-GUIDE.md) — architecture, gateway contracts, and build/test commands
- [CHANGELOG.md](CHANGELOG.md) — release history and notable changes
- [plugins/iris-gateway-bridge/README.md](plugins/iris-gateway-bridge/README.md) — optional Hermes gateway companion plugin
