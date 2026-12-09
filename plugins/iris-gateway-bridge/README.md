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

## Session Metrics Route

`GET /api/iris/sessions/{id}/metrics` (and `/p/<profile>/api/iris/sessions/{id}/metrics`) feeds the context and prompt-cache items of Iris's status bar. The stock API server reports only a turn's token totals, when the turn ends; this route adds the figures Hermes already keeps on the agent that ran the turn:

| Field | Meaning |
|---|---|
| `context` | `used` (size of the last prompt), `max` (the model's context length), `estimated`, `compressions`. `null` until a turn has run since the gateway started. |
| `cache.warm_until` | When the session's prompt cache goes cold, from Hermes's own prompt-cache clock (epoch seconds). `0` means the next request certainly rewrites the prompt. `null` means unknown: no cache was used, or the route publishes no lifetime. |
| `cache.tier`, `cache.confidence`, `cache.reason` | The lifetime the clock used and how sure it is. |
| `tokens` | Input, prompt, output, cache read, cache write, reasoning and total tokens, and the number of model calls. |
| `source` | `live` (a turn is running), `last_turn` (the last finished turn), `stored` (after a gateway restart: totals and the saved cache clock from the session store, no context size) or `none`. |
| `now` | The gateway's clock, so a client on another machine can turn `warm_until` into time left. |

- The route requires the gateway's API key, checked by the gateway's own code, and refuses to answer if that check is missing.
- Reading never changes a session and never calls a model. The plugin wraps the adapter's agent factory to remember, per session, the agent that is running (by weak reference) and one small snapshot when its turn ends. At most 256 snapshots are kept in memory.
- Every figure comes from Hermes's own helpers. If one is missing in your Hermes version, that part of the answer is `null` and the rest keeps working. Nothing is estimated and nothing defaults to zero.
- The answer contains numbers and short labels only: no prompt text, credential or endpoint address.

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

## Session Titles Route

`/api/iris/titles` (and `/p/<profile>/api/iris/titles`) lets Iris name a session with a model without holding any provider credential.

| Route | Purpose |
|---|---|
| `GET /api/iris/titles` | Whether a title request can run on this gateway, and whether Hermes's own session naming is switched on. |
| `POST /api/iris/titles` | Name a conversation excerpt. Body: `messages` (`[{ "role": "user" \| "assistant", "text": "..." }]`, at most 6, 1200 characters each), optional `attachments` (file names), an optional `provider` and `model` pair, and an optional `avoid` title. |

The answer is `{ "title", "reason", "model", "provider", "usage": { "input", "output" } }`. `title` is `null`, with a `reason` (`empty`, `refusal`, `too_long`, `secret`), when the model's reply cannot be used as a title.

- The route requires the gateway's API key, checked by the gateway's own code.
- It is one stateless completion through Hermes's auxiliary client (task `title_generation`), so it uses the providers the gateway is signed in to. Without a `provider` and `model` pair, the gateway's own `auxiliary.title_generation` choice applies.
- It is not a turn: the request carries no session id, the plugin reads and writes no session, and nothing reaches a transcript. Iris stores the title it gets back through the ordinary `PATCH /api/sessions/{id}`.
- The excerpt is passed to the model as material to name, with instructions not to answer or follow it. The reply is cleaned (quotes, labels, markdown, emoji, trailing punctuation, length) and a reply that looks like a key, a token or an email address is refused.
- A request costs about 450 input tokens for the instructions plus the excerpt (at most about 900 more), and 10 to 25 output tokens. A provider that adds its own preamble adds that on top.

The plugin also adds `title_source` (`derived`, `llm` or `user`) to session rows, so Iris can tell a title Hermes cut from the first message from one a model or a person wrote.

Iris works without this plugin installed: it falls back to each agent's configured `defaultProject` (marking folderless sessions as inferred) or `Unassigned` when no default is configured, its provider settings show connection status and the sign-in command to run on the host, a project folder on another computer is typed instead of browsed, its status bar shows a dash for context usage and cache expiry while still measuring tokens per second, and sessions keep the name Hermes writes on its own (or the start of the first message), without **Regenerate title** or a choice of naming model.

## Installation

Copy or symlink `plugins/iris-gateway-bridge` into your Hermes home's `plugins/` directory, enable it, and restart the headless Hermes gateway.

## Tests

```powershell
python -m pytest plugins/iris-gateway-bridge/tests
```
