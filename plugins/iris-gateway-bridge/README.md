# iris-gateway-bridge

Optional companion plugin for **Hermes Agent** gateways (`:8642`).

## Why It Exists

Hermes's SQLite `sessions` table already records each session's working directory (`cwd`), `git_branch`, `git_repo_root`, `billing_provider`, and `last_activity_at`, but stock `GET /api/sessions` omits those fields. Installing this plugin surfaces them in the `:8642` JSON payload so Iris can group and sort multi-project sessions accurately without maintaining a Hermes core fork.

Iris works without this plugin installed (falling back to each agent's configured default project folder).

## Installation

Copy or symlink `plugins/iris-gateway-bridge` into your Hermes home's `plugins/` directory, enable it, and restart the headless Hermes gateway.

## Tests

```powershell
python -m pytest plugins/iris-gateway-bridge/tests
```
