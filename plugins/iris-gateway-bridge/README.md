# iris-gateway-bridge

Optional companion plugin for **Hermes Agent** gateways (`:8642`).

## Why It Exists

Hermes's SQLite `sessions` table already stores each session's working directory (`cwd`), `git_branch`, `git_repo_root`, `billing_provider`, and `last_activity_at`, but stock `:8642` has two gaps:
1. `GET /api/sessions` omits those columns from its JSON payload.
2. `POST /api/sessions` ignores any `cwd` supplied in the request body, leaving newly created API sessions with `cwd = NULL` until a terminal tool runs.

Installing this plugin surfaces those fields on read and persists an optional `cwd` on `POST /api/sessions`, without maintaining a Hermes core fork.

Iris works without this plugin installed: it falls back to each agent's configured `defaultProject` (marking folderless sessions as inferred) or `Unassigned` when no default is configured.

## Installation

Copy or symlink `plugins/iris-gateway-bridge` into your Hermes home's `plugins/` directory, enable it, and restart the headless Hermes gateway.

## Tests

```powershell
python -m pytest plugins/iris-gateway-bridge/tests
```
