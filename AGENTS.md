# Iris — Agent Instructions

Canonical instructions for any coding agent (Claude Code, Codex, Hermes, Antigravity) working in this repository.

## What Iris Is

Iris is a fast, lightweight native desktop client built with **Tauri 2 (Rust)** and **Svelte 5 (TypeScript / Vite / Tailwind CSS v4)** for operating one or more headless **Hermes Agent** gateways (`:8642` HTTP/SSE API) across local and remote hosts. It replaces heavy desktop clients with an instant multi-host, multi-agent, multi-project workspace while keeping headless Hermes responsible for model providers, subscriptions, tools, MCP servers, messaging bridges, and cron execution.

## Startup Reads

Before making changes in any session, read `TECHNICAL-GUIDE.md` for architecture, gateway contracts, build/test commands, and design rules.

## Modes of Work

- **Direct session**: read `TECHNICAL-GUIDE.md`, implement on a feature or fix branch, verify with tests and live UI inspection, update docs, and open a Pull Request.
- **Delegated / worktree session**: stay strictly within the assigned slice on a branch; never commit local scratch files or personal environment configuration.

## Pull Request & Product-Only Repository Rule

Every change to `main` must go through a branch and Pull Request (never push directly to `main`), and every tracked file, test fixture, commit message, PR title, PR description, and release/update note must be written for an external developer or user who installs, configures, or contributes to Iris:
- Never hardcode or mention personal names, private hostnames, Tailscale URLs, local machine paths, credentials, or private agent names in code, commits, PRs, or update notes.
- Write PR summaries and update notes from an external user's perspective (what changed, why it matters, and how it behaves in Iris), not as internal scratchpad notes.
- All host URLs, agent rosters, project roots, and secrets come from user runtime configuration (`%APPDATA%\Iris\config.json` on Windows / XDG config on Linux/macOS) and the OS credential store.
- Test fixtures use invented generic data (e.g., `host-local`, `agent-alpha`, `/workspace/demo-app`; handles like `alex`, `my-agent`, `other-agent`, `agent`, `guest`).
- Run `python scripts/check_private_terms.py` (enforced via `.githooks/`) to verify no private terms enter tracked files or commit messages.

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

# Build the installer that gets published (Windows; needs 7-Zip)
python scripts/build_release.py

# Companion Hermes gateway plugin tests
python -m pytest plugins/iris-gateway-bridge/tests

# Release script tests
python -m pytest scripts/tests
```

### Before a merge

- While working, run the tests for what you changed. The pull request runs the full set on GitHub, and a change merges only after every check there has passed.
- When the change is ready, `gh pr merge --auto --squash` lets GitHub merge it by itself once every check has passed.
- Every change is checked against [REVIEW.md](REVIEW.md) before merging, including quick fixes made in a chat.
- When a check fails, find the cause and fix it. Never delete, skip or loosen a test to make it pass, and never merge around a failed check.

## Engineering Guardrails

- **Publish only what `scripts/build_release.py` produced:** an installer from `pnpm run tauri build` contains the builder's user name and folders. Follow the [release steps](TECHNICAL-GUIDE.md#release-installer).
- **Keep RAM and startup lean:** avoid heavy frontend state frameworks, unnecessary background polling, or keeping unused webviews alive.
- **Credentials stay in Rust:** API bearer tokens are resolved and injected exclusively in the Rust backend; never send gateway bearer tokens to the frontend webview or persist them in browser `localStorage`.
- **Stateless HTTP/SSE resilience:** the gateway may restart independently (e.g., during provider account switches or headless updates). Iris must degrade gracefully and reconnect cleanly when `/health` returns `200`, never requiring an app restart.
- **No Hermes core forks:** any gateway extension Iris benefits from (such as exposing session `cwd` and git metadata) ships as an optional standalone Hermes plugin under `plugins/iris-gateway-bridge/` and degrades cleanly when absent.
- **Single-instance & live UI testing:** Iris enforces a single desktop instance by default. When launching a temporary dev or test window while another Iris instance is already running, set `IRIS_ALLOW_MULTI_INSTANCE=1` and `IRIS_WEB_ACCESS_LOCAL_ONLY=1`, and always close the test window when finished. Without the second one, a copied configuration with web access on makes the computer's firewall ask about every new build.
- **Documentation stays current:** update `TECHNICAL-GUIDE.md` on architecture or contract changes, `USER-GUIDE.md` on any user-facing behavior change, `FEATURE-MAP.md` when capabilities or workflows change, and `CHANGELOG.md` for user-visible changes. Every change is checked against [REVIEW.md](REVIEW.md) before merging, including quick fixes made in a chat.

## GitHub Front Page Standard (`README.md`)

Keep `README.md`, the repository description, and repository topics aligned with the latest published release in a clear, product-forward voice without hype. On minor and major releases do a full pass; on patch releases update only what changed.

- **Section order:**
  1. **Pitch & screenshot** — what Iris is, who it is for, why it is different, and a demo-data-only screenshot. Do not change the pitch or repository description without maintainer approval.
  2. **How it works** — plain-language architecture; update only when behavior changes.
  3. **Highlights** — grouped by what a person can do. Add and improve; compare against `git show <last-tag>:README.md` before publishing and never drop an existing highlight unless its feature was removed or a maintainer agreed to drop it.
  4. **What's new** — replaced each release to cover the latest release only (omit unreleased changes); promote lasting additions into **Highlights** and leave older history in `CHANGELOG.md`.
  5. **Install and first steps** — verify prerequisites, published installer filenames, and build commands against the release.
  6. **Guides and license** — link to `USER-GUIDE.md`, `FEATURE-MAP.md`, `TECHNICAL-GUIDE.md`, `plugins/iris-gateway-bridge/README.md`, `CHANGELOG.md`, and `LICENSE`; keep long reference detail in the guides.
- **Edit in place:** revise within the existing sections rather than rewriting from scratch, verify every claim against the current release and guides, and never cite unverified speed or memory figures.
