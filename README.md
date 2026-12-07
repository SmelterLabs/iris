# Iris

A fast, low-memory native desktop workspace for headless **Hermes Agent** gateways (`:8642`), built with **Tauri 2 (Rust)** and **Svelte 5**.

- **Instant multi-host, multi-agent switching** over HTTP/SSE (no Electron, no per-profile backend spawning).
- **Two-dial session pane** (Group By + Order By) across all projects, agents, and servers.
- **Native `/skill` palette, model picker, inline approvals, mid-turn steering, and unified Crons view.**
- **Zero Hermes core fork:** optional standalone companion plugin (`plugins/iris-gateway-bridge/`) enriches session project/git metadata cleanly.

See [TECHNICAL-GUIDE.md](TECHNICAL-GUIDE.md) for architecture and build commands, and [USER-GUIDE.md](USER-GUIDE.md) for usage.
