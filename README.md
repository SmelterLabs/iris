# Iris

**A fast, low-memory native desktop workspace for running all your [Hermes agents](https://hermes-agent.nousresearch.com/docs) from one window.**

Built for people with Hermes agents on more than one computer or project. Iris is a lean native app, not another heavy Electron client, and the same workspace opens on your phone or tablet. Pick an agent, project and model; send files and screenshots, or talk by voice; follow live tool calls, sub-agents and approvals across every host; and open artifacts, files, git diffs, sandboxes or terminals right beside the chat.

![Example Iris desktop workspace](docs/images/iris-hero.png)

> **[Try the live demo →](https://smelterlabs.github.io/iris/)** — runs directly in your browser on sample data with no install, gateway, or account required. Open the **Preview mode** badge in the top bar for one-click guided demos.

## How it works

Iris is a client, not a bundled model or agent server. Your Hermes gateways run the agents, tools, transcripts, model providers, and scheduled jobs; Iris brings every local and remote host together in one desktop window using your system webview (Tauri 2 + Svelte 5).

- **Native gateways (local and remote HTTPS):** Local gateways connect automatically over Hermes's native gateway connection, and remote gateways running Hermes's HTTPS webapp listener (`webapp.enabled: true`, default port `9120` or HTTPS reverse proxy) can opt into **Native gateway connection (HTTPS)** using the gateway's session token (`~/.hermes/webapp/session-token`). Both share one multiplexed `/api/ws` socket per host with live push updates, `Ctrl+K` message search, live sub-agents, mid-turn clarify questions, live compaction progress, automatic continuation when background work finishes, and full job run history — with zero `:8642` HTTP API required.
- **Older `:8642` HTTP API gateways:** Existing remote hosts (and local gateways explicitly switched to **HTTP API — older mode (:8642)**) connect over HTTP/SSE with bearer tokens injected only by Rust.
- **Phone and web access:** The desktop app can serve the same interface to your phone, tablet, or another browser: turn on **Phone & web** in Settings, pair the device once with a QR code or six-digit code (optionally over a private Tailscale HTTPS address), and it stays signed in ([how](USER-GUIDE.md#use-your-own-iris-from-a-phone-or-tablet), with [a few desktop-only differences](USER-GUIDE.md#whats-different-in-the-browser)). A headless `iris-web` server offers the same interface without a desktop. Desktop Iris keeps saved gateway and session tokens in your OS credential manager (Windows Credential Manager, macOS Keychain, or Linux Secret Service), including when serving a browser; standalone `iris-web` stores them in an unencrypted `secrets.json` file (mode `0600` on Unix), and both support `env:` references.
- **Zero Hermes core fork:** An optional standalone companion plugin ([`iris-gateway-bridge`](plugins/iris-gateway-bridge/README.md)) adds session `cwd`/git metadata persistence, remote folder and file browsing, streamed remote uploads and media, live context and GPU metrics, fallback and sub-agent config sync, title generation, gateway-wide approvals, account pool controls, and provider sign-in helpers — while degrading cleanly whenever it isn't installed.

## Highlights

### Run every host, agent, and project from one window

- **Windows, Mac, and Linux:** One app and one interface on every desktop, with Mac and Linux in beta.
- **Local and remote side by side:** Operate local and remote Hermes gateways (`/p/<profile>`) together, switch hosts and agents from one top bar, and reconnect automatically when a gateway restarts or provider accounts change — without restarting Iris.
- **Organized the way you work:** Two-dial session sidebar (**Group by** Updated, Project, Status, Agent, or None; **Order by** Updated, Created, Status, Name, Project, or Agent) with **Smart Folders**, live status symbols, per-agent unread badges, drag-to-reorder projects and agent chips, and pinning.
- **Guided first setup:** A new chat lists what is still missing, from a stopped gateway to a provider sign-in, with a button for each step; the optional bridge plugin installs on a local gateway with one click.
- **Gateways kept up to date:** See which connected gateways run an older bridge plugin and update them from Iris, after their running work is done and with the previous version restored if the update fails.
- **Search everything (`Ctrl+K`):** Search inside message text across every connected native gateway (local or remote HTTPS) — including chats too old for the sidebar — alongside session titles, actions, and settings.
- **Built to stay light:** Native OS webview and Rust backend instead of Electron, no per-profile backend spawning, long chats and session lists that load progressively, working animations that pause while the window is minimized or in the tray, bundled Inter and IBM Plex Mono fonts, and **Dusk** (dark) and **Morning** (light) themes, with separate text sizes for the chat, the sidebar, and the rest of the app.

### Stay in control of live conversations

- **Readable chats and quiet activity:** Content-sized bubbles, a collapsible tool and live reasoning stream in a capped window, finished steps that open as readable changes, automatic LLM session naming, a `/` palette for built-in commands and installed agent skills, **Fork from here** message branching, saved requests and starter ideas for new chats, code blocks with line numbers and one-click copy, and right-click menus throughout the app.
- **Steer, queue, or stop mid-turn:** Send mid-turn steering (including pasted screenshots and files), queue your next message with **Send when done**, or stop a run at any time. Text you have not sent yet is still there after a restart.
- **Approvals, questions, and alerts across every host:** See how far each permission reaches before you choose. Track every waiting tool approval (with timeout countdowns) and mid-turn agent question in one **waiting list** when several items need you — approve or deny tool calls right from the list or inline, answer agent questions in the chat, read what the agent wants to change and what it said before asking, reply to it with **Deny & send** or **Send after I answer**, jump to the next waiting session with `Ctrl+Shift+A`, and get desktop notifications when approvals wait, long work finishes, or a run fails.
- **Talk to a chat by voice:** Start live voice calls on local gateways using Hermes's **GPT-Live**, **Grok Voice**, or **Gemini Live** engines — speak requests, correct a running turn aloud, and preview voices in Settings.
- **Rich attachments and inline media:** Attach local or remote files, screenshots, web pages, and `@` project file references; inspect inline images fullscreen and stream audio and video of any length right in the reply.

### Inspect work right beside the chat

- **Split-pane workspace rail:** Open up to two panes side by side (`Ctrl+\`) or maximize the rail over the chat across up to seven tabs:
  - **Environment** — gateway status, one-click `AGENTS.md` / `MEMORY.md` shortcuts, pinned project documents, live tool and file counts, and a **Context & Usage** drill-down with full-session JSON export.
  - **Artifacts** — preview Markdown (with Mermaid diagrams), isolated self-contained HTML up to 25 MB, images, PDFs, code, and diffs; pin live documents to a project; and add inline comments to documents or diffs to send straight into the message box.
  - **Files & Changes** — lazy file tree with git status dots and whole-folder name search, plus **Changes** scoped to **This session** or the full **Repo**, paired with a per-project Markdown scratchpad.
  - **Terminal & Sandbox** — real local PTY shells (PowerShell / login shell in desktop Iris) and a **Sandbox** tab for your own self-hosted remote browser, noVNC desktop, or Docker Chromium, which can open when an agent uses it and close when the agent is done.
  - **Agents** — follow delegated sub-agents with live stream panes, steer or stop workers, reply to finished ones, compare every sub-agent of a run side by side in **Compare** while it works, and monitor background tasks.

### Manage models, accounts, and schedules

- **Every model and fallback chain in one place:** Unified model picker with full-color lab and provider logos, favorites, sticky per-session models and reasoning effort levels, **Fast** mode per chat on models that support it, `@model:` routing for sub-agents, global and per-agent defaults (including sub-agent defaults), and ordered fallback chains with clear in-chat switch notices and fallback markers.
- **Providers, pooled accounts, and local models:** Sign in to providers or save API keys on the gateway, switch and reorder pooled accounts from the top bar, configure local or custom OpenAI-compatible endpoints, and load, swap, or unload local desktop models from the picker or the NVIDIA GPU status panel.
- **Subscription usage at a glance:** The status bar shows how much of each plan limit is used, for providers that report it; click one for every account, each limit, and its reset time.
- **Scheduled jobs in plain words:** View, search, create, pause, run, and inspect every agent's scheduled jobs in **Schedules** (`Ctrl+2`) — failed runs first, with last results, **Open run** links, a day-and-time picker, and a chat-header chip tracking jobs created in a conversation.
- **Live metrics, deep links, and updates:** Watch the composer context ring, context compaction as it happens on native gateways, prompt-cache countdown, tokens/sec, GPU memory, and clearly separated **Iris** and **Hermes** versions; jump straight to chats via `iris://session/...` links; and update on the **Stable** (default) or **Main** channel, in-app on Windows, with automatic session resume after restarts.

### Use your workspace on a phone, tablet, or browser — safely

- **Your Iris on every screen:** Turn on **Phone & web** in Settings, pair a device once by QR code or six-digit code (with an optional Tailscale private HTTPS address), keep Iris running in the tray while access is on, and keep an independent layout per device.
- **Made for touch:** Every screen fits a phone, with thumb-sized controls, long-press and **⋮** menus, large approval buttons, dialogs that stay above the keyboard, and a **Status** page for gateways, GPUs, account usage, and versions.
- **Security by default:** In desktop Iris, saved gateway tokens stay in your OS credential store, are tied to the host address you saved them for, and never touch browser `localStorage` or the frontend webview; paired browsers authenticate with device-bound keys; external media in replies waits for a click; and sensitive files (`.env`, SSH/cloud keys, Hermes and Iris secrets, `.git`, and links to network shares) are refused across previews, diffs, downloads, and file listings.

## What's new in v0.9.0

- **Finished steps show what changed:** click a finished file edit to see the lines removed and added, with buttons to open the file, instead of raw data.
- **Approval cards say how far a permission reaches,** so you know what **Allow Session** and **Always Allow** cover before you choose.
- **Sub-agents show what each one is for,** so two workers on the same model no longer look identical.
- **Larger text everywhere:** **App text size** covers Settings, the bars, the side panel, dialogs, and menus.
- **Lettered lists** continue with `Shift+Enter`, as numbered lists do.
- **A newly paired phone opens your latest chat** instead of an empty one.
- **Safer phone and web access,** with stricter file checks, limits on bursts of requests, and checked addresses.
- **Hermes updates and new voice models** are pointed out quietly.

See the [changelog](CHANGELOG.md) and [Releases](https://github.com/SmelterLabs/iris/releases) for full v0.9.0 notes and earlier releases.

## Install and first steps

> **Platform note:** Prebuilt desktop apps ship for **Windows (x64)**, and as a **beta** for **macOS** (Apple Silicon, 13.3 or later) and **Linux** (x64, Ubuntu 24.04 or Debian 13 and later). Once running on your desktop, the same workspace opens on any phone, tablet, or browser through **Phone & web** (PWA), and the headless `iris-web` server can be built from source on Windows, macOS, or Linux.

Want to click around first? **[Try the live demo](https://smelterlabs.github.io/iris/)** in your browser — it runs on sample data with no install, gateway, or account required. Ready to install? The [1-page Quickstart](docs/quickstart.md) takes about five minutes.

1. Have a running local [Hermes Agent](https://hermes-agent.nousresearch.com/docs) gateway (native connection works out of the box), a remote HTTPS Hermes gateway (`webapp.enabled: true` on port `9120` or an HTTPS reverse proxy, plus its `~/.hermes/webapp/session-token`), or an older remote `:8642` gateway's address and API key. A model must be available on the gateway to get a reply.
2. Download Iris from [Releases](https://github.com/SmelterLabs/iris/releases) — **Iris_0.9.0_x64-setup.exe** for Windows, **Iris_0.9.0_aarch64.dmg** for Mac, or **Iris_0.9.0_amd64.deb** / **Iris_0.9.0_amd64.AppImage** for Linux — and follow the [install steps](docs/quickstart.md#1-install-iris); Windows and macOS ask you to confirm the first start. Already have Iris? Click **Update available** inside it. Want Iris on your phone too? Once it runs on your computer, see [Use your own Iris from a phone or tablet](USER-GUIDE.md#use-your-own-iris-from-a-phone-or-tablet). Using someone else's `iris-web` server instead? Open the private address its operator gave you.
3. In **Settings → Gateways**, review **Local Gateway** or add a remote gateway, test the connection, and save it. In **Agents** and **Projects**, verify your agents and project folders.
4. Start in the new chat (or choose **Sessions → + New**), pick the agent, folder, model, and effort level, and send a message. See the [Quickstart](docs/quickstart.md) or [First conversation](USER-GUIDE.md#first-conversation) for the full setup.

### Build from source

With the [desktop prerequisites](TECHNICAL-GUIDE.md#build-and-run) installed, run from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run tauri dev
```

For an installable build, a web-only server, or an isolated test instance, see the [technical guide](TECHNICAL-GUIDE.md). For remote folder browsing, account pool switching, and bridge-assisted capabilities, see the optional [gateway bridge](plugins/iris-gateway-bridge/README.md).

## Guides and license

- [Quickstart](docs/quickstart.md) — 1-page setup guide for local and remote Hermes gateways
- [User guide](USER-GUIDE.md) — setup, sessions, chat, voice, models, workspace rail, shortcuts, and web/mobile access
- [Feature map](FEATURE-MAP.md) — index of every capability by workflow
- [Technical guide](TECHNICAL-GUIDE.md) — architecture, build/test commands, `iris-web`, and release packaging
- [Gateway bridge plugin](plugins/iris-gateway-bridge/README.md) — optional Hermes companion plugin
- [Security policy](SECURITY.md) — vulnerability reporting and security architecture
- [Changelog](CHANGELOG.md) — release history

The guides on this branch describe current development; browse a release tag (such as [`v0.9.0`](https://github.com/SmelterLabs/iris/tree/v0.9.0)) for an exact match to a published installer.

Licensed under the [MIT License](LICENSE).
