# iris-gateway-bridge

Optional companion plugin for **Hermes Agent** gateways (`:8642`).

## Why It Exists

Hermes's SQLite `sessions` table already stores each session's working directory (`cwd`), `git_branch`, `git_repo_root`, `billing_provider`, and `last_activity_at`, but stock `:8642` has two gaps:
1. `GET /api/sessions` omits those columns from its JSON payload.
2. `POST /api/sessions` ignores any `cwd` supplied in the request body, leaving newly created API sessions with `cwd = NULL` until a terminal tool runs.

Installing this plugin surfaces those fields on read and persists an optional `cwd` on `POST /api/sessions`, without maintaining a Hermes core fork.

## Provider Sign-in Routes

The plugin also adds routes under `/api/iris/providers` (and `/p/<profile>/api/iris/providers`) that let Iris show provider sign-in status and sign in from its Settings screen:

| Route | Purpose |
|---|---|
| `GET /api/iris/providers/auth` | Sign-in status per provider. Read-only. |
| `POST /api/iris/providers/{id}/login` | Start a device-code sign-in; returns the code and the verification link. |
| `GET` / `DELETE /api/iris/providers/{id}/login/{session}` | Poll or cancel that sign-in. |
| `PUT /api/iris/providers/{id}/api-key` | Store an API key in the Hermes environment file. |

- Every route requires the gateway's API key, checked by the gateway's own code.
- Nothing here implements a login. Status, device-code flows and key storage call Hermes's own helpers; if a helper is missing in your Hermes version, that capability is reported as unavailable and the rest keeps working.
- Responses never contain a token, a key, or a key preview. Tokens from a sign-in are saved by Hermes on the gateway host.
- A key can only be written to the variable Hermes's provider registry names for that provider.
- Sign-ins that Hermes marks as terminal-only are refused; Iris shows the command to run instead.

## Folder Listing Route

`GET /api/iris/fs/dirs` (and `/p/<profile>/api/iris/fs/dirs`) lets Iris offer a folder browser for a gateway on another computer, whose disk Iris cannot see.

| Query parameter | Meaning |
|---|---|
| `path` | Absolute folder to list. Empty means the home folder of the account the gateway runs as. |
| `hidden` | `1` to include hidden folders. Default `0`. |
| `entries` | `0` to check the folder without listing it. Default `1`. |

The answer names the folder, its parent, the path separator, the home folder, the top-level places to start from, its sub-folders (at most 2000, with `truncated` set when cut), and whether the folder is a git work tree and on which branch.

- The route requires the gateway's API key, checked by the gateway's own code.
- Folders only: files are never listed, opened or read, and a path that is a file is refused (`not_a_directory`). The one exception is `.git/HEAD`, read to report the branch; git itself is never run.
- Read-only: nothing is created, changed or deleted.
- Only absolute paths are accepted. A missing folder answers 404 with `error.type` `iris_bridge_error`, which is how Iris tells it apart from a gateway without this route.

Iris works without this plugin installed: it falls back to each agent's configured `defaultProject` (marking folderless sessions as inferred) or `Unassigned` when no default is configured, its provider settings show connection status and the sign-in command to run on the host, and a project folder on another computer is typed instead of browsed.

## Installation

Copy or symlink `plugins/iris-gateway-bridge` into your Hermes home's `plugins/` directory, enable it, and restart the headless Hermes gateway.

## Tests

```powershell
python -m pytest plugins/iris-gateway-bridge/tests
```
