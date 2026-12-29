# Transport, Web Server and Gateway Bridge

How the Iris interface reaches its Rust backend, how the backend reaches Hermes gateways, and how the optional `iris-gateway-bridge` plugin extends a gateway. This guide owns the route index and the bridge core; the behaviour of each bridge route is in the [plugin README](../plugins/iris-gateway-bridge/README.md), and the feature that uses a route is in its section of the [technical guide](../TECHNICAL-GUIDE.md).

## Overview

Iris has three layers, and every request crosses them in the same order:

```text
Svelte interface ──(transport.ts)──► Rust backend ──(gateway.rs, reqwest)──► Hermes gateway :8642
                    Tauri IPC                           HTTP + SSE               root or /p/<profile>
                 or POST /api/cmd/*                     Bearer token             + iris-gateway-bridge routes
                 + GET /api/events
```

- **The interface never talks to a gateway.** It calls named backend commands (`list_all_sessions`, `start_run`, …) and listens for named events (`iris://run-event`, `iris://config-changed`, …). The same command names and argument shapes are used in the desktop app and in the browser.
- **A gateway on this computer is reached natively over one shared gateway connection per host** (a multiplexed loopback WebSocket `/api/ws` plus authenticated `native-http` calls on `api_origin` using short-lived tickets from the local `hermes` ticket channel) — no port `:8642` HTTP API is required for local hosts. A host uses EITHER the native gateway connection OR the explicit older HTTP API mode (`HostTransportMode::Native` vs `HostTransportMode::LegacyHttpApi`), never both and never silently falling back from native to `:8642`. Remote hosts and local hosts explicitly switched to **HTTP API — older mode (:8642)** in Settings use the HTTP API. See [Session connection](#session-connection-gateways-on-this-computer).
- **The backend is the only HTTP client of a gateway.** It resolves the agent's base URL, adds the bearer token, applies timeouts and normalizes the answer (`src-tauri/src/gateway.rs` and the per-feature client modules).
- **The bridge plugin is optional.** Missing routes affect their dependent features. Detection varies by route; a missing resource and an absent plugin need not produce different HTTP status codes.

Two runtimes host the backend:

| Runtime | Binary | Interface ↔ backend | Credential store |
|---|---|---|---|
| Desktop app | `iris` (Cargo features `desktop` + `web`, the default) | Tauri IPC (`invoke`, `listen`) inside the app's own webview | OS credential store (`keyring`) |
| Web server | `iris-web` (feature `web` only) | `POST /api/cmd/{name}` and `GET /api/events` over HTTP | `secrets.json` beside the config file |

Rationale: Iris started as a native app because a browser-only client would need a local proxy that injects secrets. `iris-web` is exactly that proxy, kept optional so the desktop app stays the default, and it shares every command with the desktop app instead of growing a second API.

## Desktop transport (Tauri IPC)

- **Commands** are registered once in `run()` in `src-tauri/src/lib.rs` through `tauri::generate_handler!`. Each command function carries `#[cfg_attr(feature = "desktop", tauri::command)]`, so the same function compiles into the headless web server without Tauri.
- **Only the main webview may call a command.** `main_webview_only` wraps the handler and rejects any call whose webview label is not `main`, whatever page it loaded. Sandbox windows are separate webviews and can never reach a command. `src-tauri/capabilities/default.json` grants `core:default` and `dialog:allow-open` to the `main` webview only.
- **Events** go through `EventEmitter` (`lib.rs`): one `emit` sends the payload to the webview (`AppHandle::emit`) and to the web broadcast channel. Events that must stay on the desktop (terminal output, `iris://deep-link`) call `AppHandle::emit` directly and never reach a browser client.
- **Single instance.** `tauri-plugin-single-instance` forwards a second launch (including an `iris://session/<id>` deep link) to the running window. `IRIS_ALLOW_MULTI_INSTANCE=1` turns it off for a test window.
- **Content Security Policy:** `tauri.conf.json` sets `"csp": null`. The command gate above, not a CSP, is what keeps other pages away from the backend.

## Web transport (iris-web)

`src-tauri/src/web_server.rs` (axum) serves the built interface and the same backend commands. The binary is `src-tauri/src/bin/iris_web.rs`.

| Route | Answer |
|---|---|
| `GET /api/health` | `{ "status": "ok", "version": "<Cargo version>", "mode": "web" }` |
| `POST /api/cmd/{name}` | Runs the command `name` with the JSON body as its named arguments (camelCase, as in Tauri). Success: the command's JSON with `Cache-Control: no-store`. Failure: `{ "error": "<message>" }` with 400 (bad argument or command error), 404 (unknown command), 501 (desktop-only command) or 500. |
| `POST /api/attachments/upload?name=<file name>&source=<origin>` | Stages a file of the browser's device. The body is the file itself as `application/octet-stream` (any other content type answers 415, which also keeps a form on another site from posting here), streamed to disk beside the config and refused past 256 MB (`MAX_DEVICE_UPLOAD_BYTES`, 413). Success: the `StagedAttachment` JSON with `Cache-Control: no-store`. Failure: `{ "error": "<message>" }`. |
| `GET /api/events` | Server-sent events. Each backend event is one SSE event whose name is the Iris event name, whose `id` is `<epoch>:<seq>`, and whose data is the JSON payload. Accepts optional `?after_seq=<u64>&epoch=<id>` (or `Last-Event-ID: <epoch>:<seq>`) to replay missed events from the bounded ring, followed by `iris://sync` (`{ epoch, seq, caughtUp }`). A named `iris://heartbeat` event (`{ epoch, seq }`) arrives every 10 s, plus an SSE comment `ping` every 20 s. |
| `POST /api/pair`, `GET /api/device`, `POST /api/device/…` | Only with [device pairing](#device-pairing) on: the exchange of a pairing code, the check that a browser is still paired, and the [sign-in](#signing-in) of a page. With pairing on, the interface's files and `/api/media/{token}` take a paired browser, and every other route a page that has signed in; the rest get 401. `/api/health` and `/api/pair` are open, and the health answer says with the header `X-Iris-Sign-In: required` that pages sign in here. |
| anything else | The files of the frontend, with `index.html` as the fallback for unknown paths. `/assets/*` is sent with `Cache-Control: public, max-age=31536000, immutable`; every other file, the page included, with `no-cache` (`static_cache_control`). Every answer forbids being framed (`Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`), with pairing on or off. |

**One router, two sources of files.** `build_router(ctx, frontend, devices, own_names)` takes a `Frontend`: `Dir(path)` serves a `dist/` folder through `ServeDir` (`iris-web`), and `Lookup(fn)` asks a function for each file by request path (the desktop app, whose frontend is embedded in the binary; see [Web and mobile access](#web-and-mobile-access-desktop-app)). Both answer an unknown path with `index.html` and pass through the same cache-header layer. For `Lookup`, a path with a `..` part, a backslash or a colon is never handed to the function; the page is served instead.

**Compression.** The frontend's text files (scripts, styles, the page, SVG, JSON) and the answers of `POST /api/cmd/{name}` go out as brotli or gzip, whichever the browser accepts, from 1 KB up (`compression` in `web_server.rs`, tower-http's `CompressionLayer`). Browsers offer brotli over `https` and on `localhost` only, so a home-network address gets gzip. Both encodings run at level 4, on each request: about 30 ms of processor time for the 1.4 MB main script, which a browser then keeps for good. A client that sends no `Accept-Encoding` gets the plain answer. Static answers say `Vary: Accept-Encoding`, a 304 included. A compressed answer has no `Content-Length` and no `Accept-Ranges`; a range request gets its plain bytes.

What stays uncompressed, and why:

| Answer | Reason |
|---|---|
| `/api/events` | Each event has to leave at once. |
| `/api/media/{token}`, uploads | Media needs ranges and is compressed already. |
| `/api/health`, `/api/pair`, `/pair`, `/api/device` and its sign-in steps, every 401 | Answered by `web_auth::guard`, or a route without the layer. The layer is inside the guard, so nothing about pairing or signing in passes through it. |
| Pictures and fonts | Compressed already. |
| The commands in `UNCOMPRESSED_COMMANDS` | They hand out a secret of their own (`voice_live`, `start_provider_login`, `poll_provider_login`), a picture, or the random address of one file. **Add a command here when its answer holds a secret.** |

The length of a compressed answer can give away a secret that stands beside text an attacker chose, if the attacker can make the browser ask again and again and see the lengths (the BREACH attack). Another website cannot make it ask: commands need this server's own `Origin`, a JSON body and, with pairing, the page's session. Gateway tokens are in no answer. What is left is a secret that is itself part of a transcript or a file, next to text from elsewhere: guessing it would take a new message and a new read for each guess, seen by someone who can watch the encrypted connection.

**Command table.** `dispatch_command` is a hand-written `match` that mirrors the desktop handler list. A command added to `generate_handler!` is not reachable from a browser until it is also added here; desktop-only commands are listed explicitly and answer 501 with "only available in the native Iris desktop app" (`open_config_folder`, `open_local_media`, `open_workspace_folder`, `open_external_url`, `attachments_read_clipboard`, `attachments_capture_targets`, `attachments_capture`, `reload_or_restart_app`). Commands that must never be offered to a browser (terminal, links of a reply (`open_web_link`), the data of the former Browser tab, sandbox windows, and the [web access commands](#web-and-mobile-access-desktop-app)) are simply absent and answer 404. When the dispatcher runs inside the desktop app, `apply_app_update` answers 501 as well: the update it would run is the rebuild of `iris-web`, which ends the process it runs in. `apply_app_update`, `restart_local_gateway` and `interrupt_gateway_restart` run for a paired device only: `web_auth::guard` marks each request whose key it checked (`PairedDevice`), and one without the mark, which is every request while pairing is off, gets 403. `get_deploy_status` says so beforehand (`needsPairing`), so the interface does not stop background tasks for a restart that would be refused. An update runs on the saved `ui.updateChannel`; a request that names the other channel gets 409. In every build, `settings_create_host` and `settings_update_host` answer 403 to an edit that sets, changes or clears a host's `gatewayRestartCommand` (a shell command Iris runs) or `hermesHome` (`keeps_computer_only_host_settings`): those two are set in the desktop app's own window, or, for `iris-web`, in its config file (stop the server, edit the file, start it again). `take_pending_deep_link` and `reset_microphone_permission` always answer `null` (browsers manage microphone permissions through their own site settings).

**Events are global.** `/api/events` subscribes to one `tokio::sync::broadcast` channel with room for 256 events, backed by a per-process monotonic cursor (`epoch`, `seq`) and a bounded reconnect replay ring (`WebEventReplay`: at most 256 events and 2 MiB of serialized payloads, evicting oldest entries when either limit is exceeded). Every connected browser receives every event, including run frames of runs another client started and the full configuration in `iris://config-changed` (it holds no tokens). On connect, a client passing `?after_seq=<u64>&epoch=<id>` (or `Last-Event-ID: <epoch>:<seq>`) matching the current server epoch and retained window receives all missed events in order followed by `iris://sync` with `caughtUp: true`; any epoch mismatch, overflow, invalid cursor, or fresh connection receives `iris://sync` with `caughtUp: false`. A connected client that falls more than 256 events behind gets one `iris://events-missed` event (`{}`), so the page knows where the gap is and [reads again what it missed](#catching-up-after-missed-events). An event larger than 256 KB takes one of the 256 channel slots for each 256 KB, so what waits for a slow client stays within 64 MB, or within one event if that is larger; the places are filled with events without a name, which readers skip.

**Starting it.**

```powershell
pnpm run build
cargo build --release --manifest-path src-tauri/Cargo.toml --no-default-features --features web --bin iris-web
src-tauri/target/release/iris-web --bind 127.0.0.1:8765 --dist dist
```

| Option | Environment | Default |
|---|---|---|
| `--bind`, `-b` | `IRIS_WEB_BIND` | `127.0.0.1:8765` |
| `--dist`, `-d` | `IRIS_WEB_DIST` | `dist/` beside the binary, then `dist/` in the working directory, then `dist/` of the checkout the binary was built from; without one the server answers the API only |
| `--config`, `-c` | `IRIS_CONFIG_PATH` | the platform config path (`ProjectDirs` `dev`/`iris`/`Iris`, `config.json`) |
| `--no-pairing` | `IRIS_WEB_PAIRING=0` (also `false`, `no`, `off`) | pairing is on: [paired devices](#iris-web) only. Off: every client that can reach the address is let in, except [websites](#without-pairing), but none can apply an update or restart the gateway. `--pairing` turns it on over the variable |
| `--allow-host` (repeatable) | `IRIS_WEB_ALLOW_HOST` (separated by commas) | none. With `--no-pairing`: a name browsers open the server by over plain HTTP ([when it is needed](#without-pairing)) |
| `pair` (first argument) | | prints a pairing code for the server that uses the same config, and exits |

The binary refuses to run when built with the `desktop` feature and prints the command above. `AppState::load_headless` loads the config and sets up the gateway client with the file credential store; attachments are staged beside the config file as in the desktop app.

## Web and mobile access (desktop app)

The desktop app can serve the same router itself, so a phone, tablet or other browser opens the Iris that is already running: same sessions, unread marks, settings and events, because it is the same process. [`web_access.rs`](../src-tauri/src/web_access.rs) owns the server and [`web_auth.rs`](../src-tauri/src/web_auth.rs) decides who gets in. Being on always means [device pairing](#device-pairing) is enforced: the desktop app has no way to start the server without it.

| Piece | Contract |
|---|---|
| `WebAccess` | The life of the server: `status()` is `off`, `starting`, `on` with its port, or `failed` with a reason written for the person. `start(ip, port, router)` does nothing when already on; `stop()` does nothing when already off. One lock is held across a whole start or stop, so the two never overlap. Managed as Tauri state; while off it holds no listener and no task. |
| Address | The desktop app listens on every address of the computer (`0.0.0.0`), so devices on the same network can reach it. Once a private address serves this Iris (`webAccess.privateOnly`, turned on by one look at launch or any look the Settings section makes; [when it is turned off](#a-private-address)), it listens on `127.0.0.1` alone: the forwarder reaches it there and the unencrypted home-network door is closed. The listener is replaced when that changes. On Windows the port is taken for Iris alone (`SO_EXCLUSIVEADDRUSE`), so no other program can take it on one address while Iris has it on all of them. The next ports are tried when the chosen one is taken, and the one found is saved; not so once a private address leads to the port or a device keeps a home-network key for it, because those would then look for Iris where another program answers. Starting fails instead and Settings says why. `IRIS_WEB_ACCESS_LOCAL_ONLY` (any value) keeps it to `127.0.0.1`, for development and tests: no other device can reach it and no firewall asks about it. The address shown to the person is the one the computer has on its default route, found by connecting a UDP socket (nothing is sent); with no network there is none and Settings says so. |
| Port | `start` tries the saved port, then the next nine. A candidate must be free on `127.0.0.1` as well, because some systems let `0.0.0.0` be taken on a port another program holds on the loopback address. The status reports the port actually in use; the saved port is not rewritten. With none free the status is `failed` and names the range and what to do. |
| Stopping | Cancels a token that closes the port, cuts every response body still being sent (the `/api/events` stream of an open page included) and fails every request that has not arrived in full, so one held back cannot run its command while access is off. A command already running, or waiting for its turn, gets two seconds to finish and is then dropped, as when its browser hangs up; only after that does the status say `off`. The same happens when the listener is replaced (another port, a private address set up or removed). The paired devices are kept; the sessions of open pages end, and they sign in again by themselves. A private address is taken away when access is turned off and set up again when it is turned on, so it does not lead to a port that is free for others. That is given 10 seconds; if the provider refuses, a `notice` says that the address still leads to the port. It stays in place when Iris merely quits. |
| Files | `Frontend::Lookup` over `AppHandle::asset_resolver()`: the assets embedded in a release binary. A development build embeds none; Tauri then reads `frontendDist` from disk, so run `pnpm run build` first. |
| Config | `webAccess: { "enabled": false, "port": 8760, "startAtLogin": false, "closeNoticeShown": false, "privateOnly": false, "privatePort": null }` at the top level of `config.json`. A file without the section loads as off and is not rewritten by loading. A malformed section never fails the file and never turns access on: each bad field takes its default. Ports 1024 to 65535 are accepted. |
| Commands | `get_web_access` returns `{ enabled, port, startAtLogin, status, address, homeAddress, privateOnly, privateAddress, provider, providerSettingsUrl, guideUrl, pairing, devices, notice }`; `notice` is set only by a change that worked but has something to tell the person. `set_web_access(enabled, port?)` saves the choice under the config write lock, restarts the listener when the port changed, and returns the new state once the server is up or down. A new port is taken first, then the private address is moved to it, and only then is the old port given up; if any step fails, the port stays as it was. `web_access_new_code` replaces the pairing code (only while on). `web_access_rename_device(deviceId, name)` and `web_access_remove_devices(deviceId?)` manage the paired devices; without an id every device is removed. `web_access_set_up_private_address` and `web_access_remove_private_address` ask the provider. `web_access_set_start_at_login(enabled)` is [start at sign-in](#keeping-iris-running). At launch `apply_saved` starts the server when the saved choice is on. |
| Not for browsers | These commands are registered with the desktop window only (`main_webview_only`) and are absent from `dispatch_command` (`web_access::DESKTOP_COMMANDS`; a test in each build holds this), so a browser client, paired or not, can neither switch access, move it to another port, mint a pairing code nor rename or remove a device. No other web command accepts the `webAccess` section. |
| Interface | [`WebAccessSection.svelte`](../src/lib/settings/sections/WebAccessSection.svelte) and [`webAccess.ts`](../src/lib/settings/webAccess.ts): the switch, the status with the address, **How will you connect?** (see [A private address](#a-private-address)), **Pair a device** (a QR code of `<address>/#pair=<code>` drawn from cell rows that Rust computes, and the six digits), the paired devices with **Rename**, **Remove** and **Remove all devices**, and the port. The section is listed in the desktop app only. It reads once when opened and after each change, and listens to `iris://web-access-changed` (sent to the main window only, when a device pairs or a code is used up). A one-second clock runs only while a code is on screen. |

**Trying it.** With a scratch config (see [Build and run](../TECHNICAL-GUIDE.md#build-and-run)):

```sh
pnpm run build
IRIS_WEB_ACCESS_LOCAL_ONLY=1 pnpm run tauri dev
```

Open **Settings → Web and mobile access**, turn it on, choose **Pair a device**, open the address shown in a browser and type the six digits. A page served this way is an ordinary browser client: it answers `/api/health` with `"mode": "web"` and uses the routes above.

The `desktop` Cargo feature includes `web`, so every desktop build carries the server.

## Keeping Iris running

A phone can reach Iris only while Iris runs. [`keep_running.rs`](../src-tauri/src/keep_running.rs) keeps it running for paired devices, and only while Web and mobile access is on. While access is off there is no tray icon, closing the window quits, and nothing of this module runs.

| Piece | Contract |
|---|---|
| Closing the window | `watch_close` is attached to the main window. On a close request `close_action(access_on, quitting, told_before)` decides: with access on and no quit under way the close is prevented and the window hidden; otherwise the window closes and Iris quits with it, as before. Access is "on" by the saved setting. |
| The notice | The first time the window is hidden this way, a system message box says that Iris is still running for paired devices, where its icon is and how to quit. `webAccess.closeNoticeShown` is saved before it is shown, so it appears once. |
| Tray icon | `sync_tray(app, access_on)` runs after every start or stop of the server (`apply_saved`): the icon exists exactly while access is on. Its menu is **Open Iris**, **Web and mobile access** (ticked; choosing it turns access off) and **Quit Iris**; a left click opens Iris. Turning access off removes the icon and, because nothing else would lead to it, shows a hidden window again. |
| Quitting | **Quit Iris** sets `Quitting` and calls `app.exit(0)`. The update, rebuild-and-restart and installer paths also leave through `app.exit(0)`, which is not a close request, so a hidden window never holds them up. |
| Started again | The single-instance handler shows the window (`show_window`) when Iris is started while it is already running, hidden or not. A second start with `--hidden` stays quiet. |
| Start at sign-in | `webAccess.startAtLogin`, off by default, set by `web_access_set_start_at_login`. `login_entry(os, base, exe)` builds the platform's own per-user entry: on Windows the value `Iris` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, on Linux `~/.config/autostart/iris.desktop`, on macOS the launch agent `~/Library/LaunchAgents/dev.iris.desktop.plist`. Each starts this copy of Iris with `--hidden`. No installer change and no administrator rights. Turning access off removes the entry and clears the setting. |
| Starting hidden | With `--hidden` and access on, the main window is built invisible and Iris waits in the tray; the server starts as at any launch. With access off the argument is ignored. |
| After an update | A restart for an update or rebuild starts Iris normally, with its window; `apply_saved` at launch brings the server and the tray icon back when the saved setting is on. Restart-resume is driven from Rust and does not depend on the window being visible. |

Tests in `keep_running.rs`: the close decision for every combination, the notice showing once, the entry for each platform, a file entry written and removed in a temporary folder, and the Windows entry as the exact registry commands through a fake runner. `config.rs` covers the two saved flags.

## A private address

A phone installs a web app, and keeps a `Secure` cookie, only on an `https` address. [`private_address.rs`](../src-tauri/src/private_address.rs) gets the embedded server one that only the person's own devices can open, by asking a private-network tool that is already on the computer. Iris never asks for a public address, opens no port on a router and runs no tunnel of its own.

**The interface** is three functions that answer with a `PrivateAddress`, plus the provider's name and settings link for labels:

| Function | Does |
|---|---|
| `detect(run, port)` | Says what this computer has for the server on `port`. Changes nothing. |
| `set_up(run, port)` | Gives that server a private https address. Does nothing when it has one. |
| `remove(run, port)` | Takes it away again. Removes only the entry that points at this server. |
| `withdraw(run, port)` | The same when access is turned off, and says whether something may still lead to the port. |
| `move_port(run, from, to)` | The server is about to move to another port: removes the entry for the old port and sets one up for the new. The https port freed by the removal is taken again, so the address usually stays the same. When that fails the old entry is put back; an error means that the port must not be given up. |

| `PrivateAddress` | Meaning | Settings shows |
|---|---|---|
| `missing` | The tool is not installed. | The home-network address, its limits, and a link to the guide. |
| `signedOut` | Installed, but not signed in or not connected. | Exactly that, and **Check again**. |
| `notPermitted` | The account does not issue https certificates yet. | Where to turn that on, and **Check again**. |
| `available` | Everything is in place. | **Set up private address**. |
| `ready { address }` | Set up, and pointing at this server. | The address, **Remove private address**. |
| `unreadable { detail }` | The tool answered in a way this file does not understand. | The answer as it is, and the guide. Never a button that would act on a guess. |

`run` is the function that runs the tool: `run_tool` in the app, a fake in every test. Another provider is another implementation of the three functions; nothing outside the file knows which tool is behind them.

**The provider today is Tailscale.** These are the only commands built, checked against the tool's own output and help (1.104) and its documentation:

| Command | Used for |
|---|---|
| `tailscale status --json` | `BackendState` must be `Running` (anything else is `signedOut`). `Self.DNSName`, without its trailing dot, is the computer's name. The name must be listed in `CertDomains`, which is empty until the account has HTTPS certificates turned on (`notPermitted`). |
| `tailscale serve status --json` | What is already served: `TCP` lists the https ports in use, and `Web["<name>:<port>"].Handlers["/"].Proxy` equal to `http://127.0.0.1:<server port>` (or `localhost`) marks the entry that is this server's, including one the person set up by hand. Empty output is "nothing served". |
| `tailscale serve --bg --https=<P> http://127.0.0.1:<server port>` | Set up. `--bg` makes it last across restarts of the computer. |
| `tailscale serve --https=<P> off` | Remove, for the `<P>` found above. |

- **Nothing else the tool serves is touched.** `<P>` is 443 when no entry uses it, otherwise the server's own port number; with both taken the person is told to change the port. `tailscale serve reset`, which wipes everything, is never run.
- **Never public.** `tailscale funnel` is the tool's command for a public address. It is never run, and a test holds the list of commands.
- **A refusal is passed on in the tool's words** with the way out: the first line it printed, a sentence about administrator rights when it mentions them (on Windows the tool refuses a non-administrator once the existing configuration serves a file), and the guide.
- **Where the tool is looked for:** `tailscale` on the `PATH`, then where its installer puts it on Windows and macOS. A run is given 20 seconds and no console window.
- **What reaches the server.** The tool answers https itself and passes requests to `127.0.0.1`, with the name it was reached by in `Host` and `X-Forwarded-Host` and with `X-Forwarded-Proto: https` (read in its source, `ipn/ipnlocal/serve.go`). The [guard](#device-pairing) accepts exactly that: `Origin` is checked against either host header, and the cookie is marked `Secure`. All such requests come from `127.0.0.1`, so the per-address pairing limit is the overall one there.

**When it is looked at.** Only when the Settings section asks: `get_web_access` (the section was opened, **Check again**, a device paired) and `set_web_access` run `detect`; the two buttons run `set_up` and `remove`; changing the port while a private address is in use runs `move_port`, and turning access off `withdraw`. The answer is kept in memory (`PrivateAddressSeen`) for the other commands. One look is made at launch (`follow_private_address`). Nothing runs on a timer or while the server is off.

**The best address.** `WebAccessInfo.address` is the private address when it is `ready` and the home-network address otherwise; the QR code and the pairing steps use it. `homeAddress` is the home-network one, and `null` while `privateOnly` is on, because nothing answers there then.

**When the home network opens again.** `private_address::keep` decides after each look. A `ready` address turns `privateOnly` on and remembers the port it leads to (`privatePort`). It is turned off when the person gives the address up: **Remove private address**, or **Use my home network instead** while the address cannot be found (both are `web_access_remove_private_address`). It is also turned off, with a notice, when a look from the open Settings section finds the tool signed in and nothing it serves leading to `privatePort` any more, on any name, path or forward. Every other answer leaves the home network closed and Settings says so: `signedOut` can mean that the tool is still starting at sign-in, and `available` that the entry leads to a port the server had before. A look at launch never opens it, and neither does an address whose port is not known (an older config file, or a move to another port that failed).

**Looking at the states.** `/dev-checks/web-access.html?connect=<state>` under `pnpm run dev` mounts the real section over an invented backend: `missing`, `available`, `ready`, `signedOut`, `notPermitted`, `unreadable`, and `refused` (a set-up the tool turns down). `&closed=1` adds that a private address was in use before.

## Device pairing

[`web_auth.rs`](../src-tauri/src/web_auth.rs) is the sign-in of the web server. `build_router` puts `web_auth::guard` in front of every route when `devices` is given: always in the desktop app, and in `iris-web` unless it was started with `--no-pairing`. In that case `web_auth::open_guard` is there instead ([without pairing](#without-pairing)).

| Piece | Contract |
|---|---|
| Pairing code | Six digits from the operating system's random source, every value equally likely. Good for 5 minutes and one use; asking for a new one replaces it; 5 wrong tries from anywhere throw it away. It is kept in `web-pairing-code.json` beside the config file (mode `0600` on Unix, from the moment the file is created), so `iris-web pair` can issue a code for a server that is already running, and removed when used, used up, replaced, or found expired. |
| Exchange | `POST /api/pair` with `{ "code": "123456", "name": "Android phone" }` answers `{}` and sets the device cookie. A browser that shows the cookie of a device already in the list stays that device, with a new cookie and a new key for this address. A wrong code answers 403, too many 429 with `Retry-After`, each with an `error` written for the person. The name is the browser's guess from its user agent, cleaned to one line of at most 60 characters. |
| Device cookie | 32 bytes from the operating system's random source, sent once as the cookie `iris_device` (`HttpOnly; SameSite=Strict; Path=/; Max-Age` of 400 days, the most a browser keeps; `Secure` when the page is https, told by `Origin`, `Referer` or `X-Forwarded-Proto`). It says which device this is and opens the interface's files and `/api/media/{token}`, nothing else: a browser sends a cookie to every port of a host. It is sent again with a fresh lifetime at a sign-in, so a device stays paired as long as it comes back within 400 days. |
| Device key | A P-256 key pair the browser makes for the exact address it opened, port included. Only the public half is ever sent. Needed for a session: see [signing in](#signing-in). |
| Storage | `web-devices.json` beside the config file: per device an id, the name, the SHA-256 of the cookie in hex, `pairedAtSecs`, `lastSeenSecs` (written about once an hour of use), and `doors`: for each address the public key, the path and the SHA-256 of the return cookie, and when it was last used. Nothing in it signs anyone in. The desktop app and an `iris-web` with the same config folder share the file: each reads it again before it accepts a key, and changes it under a lock (`web-devices.lock`) and on top of what it holds then, so neither writes a removed device back. A missing file, or one that is not a list of devices, is no devices; one that cannot be read lets nobody in. |
| Check | A presented cookie or session is hashed and compared with every stored hash in constant time (`subtle`), with no early exit. |
| Guard | Without a valid cookie only three things answer: `GET /api/health`, `POST /api/pair`, and the pairing page (`GET /pair` gives it to paired browsers too). Every other request is refused with 401: a `GET` outside `/api/` gets the pairing page (one self-contained HTML file with no other assets, `Cache-Control: no-store`, a `Content-Security-Policy` that allows nothing but itself and forbids framing), anything else gets `{ "error": …, "pairing": "required" }`. A paired browser without a session gets the same 401 with `"session": "required"` added: the page signs in again, and one loaded before there were sessions reloads into the new interface. `GET /api/device` answers `{}` to a paired device, for a page that wants to know whether it still is one. |
| Requests that change something | Every request other than `GET` and `HEAD`, the exchange included, must carry `Content-Type: application/json` (the upload route keeps its own `application/octet-stream` rule), and its `Origin`, when present, must be the address in `Host` or `X-Forwarded-Host`. Without `Origin`, a `Sec-Fetch-Site` other than `same-origin` or `none` is refused. Otherwise 403 or 415. The server grants no cross-origin access, so a preflight is refused too. |
| Limits | Wrong codes are counted per address and for everyone together. Past 3 for an address, or 10 overall, each further wrong try locks pairing out (for that address, or for everyone) for 30 seconds, doubling up to an hour; counts are forgotten after an hour without a wrong try. Nothing is checked during a lockout, the right code included. The counts live in memory. |
| Connections | [`web_connections.rs`](../src-tauri/src/web_connections.rs) serves both the desktop app and `iris-web`. A request head has 30 seconds to arrive, counted again after each answer, so an unused connection is closed; a request body may pause for 60 seconds at most, and that of the exchange has 10 seconds in all. Connections that have not shown a paired device's cookie or session in their latest request count as strangers': at most 64 from one address and 128 in all stay open, and one more closes the oldest of them and is let in. The address is the one the connection comes from, so all browsers behind a forwarder count together. Without pairing only the time limits apply. |
| Removal | `remove` deletes the device, so its cookie, key and sessions are refused from the next request on, and cancels a token that drops its requests still being worked on, a half-sent upload with its file included, and cuts every response still being sent to it, an open event stream included. A request is checked once more when its body is complete. Another process with the same config refuses them at once too, and cuts what is still going on there within 5 seconds. |
| In the browser | [`deviceSignIn.ts`](../src/lib/deviceSignIn.ts) makes the key, signs in and adds the session to requests (`signedFetch`, `eventStreamUrl`). `transport.ts` signs in after the health answer, and again when a command answers 401 with `session: "required"` or the event stream ends; when the browser is no longer paired it reloads the page, which lands on the pairing page. An ordinary 401 from something else in front of the server is left as an error. |

### Signing in

[`web_auth/sign_in.rs`](../src-tauri/src/web_auth/sign_in.rs). Opening a page takes three requests. What a browser sends in them is of no use a second time, or at another address.

| Step | Contract |
|---|---|
| `POST /api/device/challenge` | Answers `{ challenge }`: random, for one use within 60 seconds, kept in memory. |
| `POST /api/device/sign-in` | `{ challenge, publicKey, signature, idleSecs }`. The signature (ECDSA P-256, SHA-256) covers the challenge and the page's own `Origin`, so one made for another address or port does not fit. Answers `{ returnPath, ticket }`. |
| `POST /api/device/return/{returnPath}` | `{ ticket }`, with the `HttpOnly` cookie `iris_return` whose `Path` is this random path, so a browser sends it nowhere else. Answers `{ session, stream, confirm }` and sets both cookies for another 400 days. |

- **A session** lives in the page's memory and goes with each request as the header `X-Iris-Session`. `EventSource` cannot send headers, so `/api/events` takes the separate `stream` value in its address, which opens nothing else. Sessions end when the server stops or changes its port or addresses.
- **Where the key is.** On `https` and on `localhost` it is a WebCrypto key in IndexedDB that no script can read out. Browsers offer no WebCrypto on plain HTTP: there it is made by `@noble/curves`, loaded only then, and kept in the `localStorage` of the address.
- **Key and return cookie are both needed** once the browser has shown the cookie again. The page does that a minute after its first sign-in (`confirm`), so a cookie that never arrived locks nobody out.
- **A browser that cleared its storage.** Safari deletes what script stored after seven days without a visit, but keeps cookies the server set. After five days without use (`FORGOTTEN_AFTER_SECS`) the two cookies may therefore bring a new key. A page left open and untouched counts as unused. On a home-network address this is refused to a connection from the computer itself. A browser whose data was cleared sooner pairs again.
- **Devices paired before there were keys** have no `doors`. Their first visit makes the key; nobody pairs again.
- **A key for a plain-HTTP address on Iris's own port** is good only at that port, and only while Iris listens there on the network. After a port change such a device pairs once more.

### iris-web

Pairing is on by default at every address, `127.0.0.1` included, because every account on the computer can reach a loopback address. A deployment with its own access check in front turns it off with `--no-pairing` (or `IRIS_WEB_PAIRING=0`); any other value of the variable leaves it on. With no device paired yet the server prints a code when it starts, but only on a terminal: a service's output goes to a log that other accounts may read. `iris-web pair --config <the same config>` prints a new one at any time, for the running server to honour. There is no device list for `iris-web`: delete `web-devices.json` (or the entry) to remove a device; the running server notices. Behind a reverse proxy, pass `Host` through or set `X-Forwarded-Host`, and set `X-Forwarded-Proto: https` so the cookie is marked `Secure`.

#### Without pairing

`web_auth::open_guard` signs nobody in, but it keeps a website open in the browser of someone who can reach the server from using it: by posting across sites, or by pointing its own name at the server (DNS rebinding).

| Request | Rule |
|---|---|
| Commands, uploads and `GET /api/events` from a browser | The address must be known: `Host` and every `X-Forwarded-Host` are an IP address, `localhost` or an `--allow-host` name. A request with `Sec-Fetch-Site` passes under any name. Browsers send that header to https addresses and to the computer itself only, and no script can set it, so for a name it means that a proxy in front answers https, where a rebound name has no certificate. `X-Forwarded-Proto` is not believed: a page can write it. Otherwise 403. |
| The interface's files, `GET /api/health`, `GET /api/media/{token}` | Any name. They say nothing about the server's user; a media address holds a random token that only a command gives out. |
| Everything but `GET` and `HEAD` | `Sec-Fetch-Site` must be `same-origin` or `none`. Without it, `Origin`, when present, must be the address in `Host` or `X-Forwarded-Host`, or an `--allow-host` name. Otherwise 403. The body type must be JSON (or the upload type), otherwise 415. |
| The same from a program | A request with neither `Origin` nor `Sec-Fetch-Site` is not from a page, since browsers put `Origin` on everything but `GET` and `HEAD`. It passes under any name and may leave out `Content-Type`. |

So a server opened by its IP address, on `localhost`, or through a proxy with https needs no setting. (Browsers that do not send `Sec-Fetch-Site`, such as Safari before 16.4, do need the name listed over https too.) **A server that browsers open by a name over plain HTTP needs `--allow-host <name>`**: the server cannot tell such a name from a website's. Until then the interface loads and shows what to do, and the IP address works. A program that reads `/api/events` by a name needs it too. A plain-HTTP proxy that replaces `Host` has to set `X-Forwarded-Host`: without it the server cannot see when a website's name was used to read `/api/events`.

### Threat model

A paired browser can do whatever the web command set allows: run agents, change settings, read project files. Pairing is the only thing between the network and that.

**Defended against**

- **Anyone who can reach the address.** Without a paired device's cookie they get the pairing page, `/api/health` and the exchange, and nothing else: no command, event, upload, media or frontend file.
- **Guessing the pairing code.** A code exists only after the person asks for one on the computer, lives 5 minutes, works once and dies after 5 wrong tries from anywhere, so each code shown can be guessed with a chance of at most 5 in a million. Lockouts per address and overall slow repeated attempts across codes.
- **A copied devices file.** It holds hashes of 256-bit random values and public keys, none of which sign in.
- **Another website acting through a paired browser.** The cookies are `SameSite=Strict`, so they are not sent on requests another site starts. Independently, a request that changes something must name this server's own address in `Origin` and use a body type a cross-site form cannot send; preflights are refused.
- **A website that points its own name at the computer (DNS rebinding).** Such a page passes the `Origin` check, but the browser holds the cookies and the key for the computer's real address, not for that name, so the page is an unpaired visitor.
- **Script reading the key.** On `https` the key cannot be read out, and the cookies are `HttpOnly`. On plain HTTP the key can be read by script of that address, and is not enough without the return cookie.
- **Other servers on the same computer.** What a browser sends to every port of a host only names the device. A session takes a signature for Iris's own address and a cookie that goes to one random path there, and whatever a program hears by answering at Iris's address while Iris is not running opens nothing once Iris is back.
- **A device that was removed.** Its key stops working at once and its open connections are cut.
- **A paired browser taking over access itself, or the computer.** Switching access, minting codes and managing devices are desktop commands with no web route, as are the terminal and the file manager. In the desktop app a browser also cannot set the command Iris runs to restart a gateway, or the folder it writes the bridge plugin to; local model start and stop commands were already desktop-only.
- **Timing.** Cookies and sessions are compared as hashes, in constant time, against every device.
- **Another website framing Iris.** The interface and the pairing page both forbid being framed; the pairing page also loads nothing from anywhere.

**Deliberately not defended against**

- **Someone reading the network, on the home-network address.** There the server speaks plain HTTP: anyone who can read the traffic between the device and the computer (an open or shared Wi-Fi, the router) can read the pairing code, the sessions and everything else, and can change what the device receives. A [private address](#a-private-address) is encrypted end to end by the provider and is the recommended way; the home-network address is for a network the person trusts.
- **A paired device.** It is trusted like the desktop window within the web command set. That includes running agents, which can run commands where their gateway allows it, and reading files on the computer through attachments and the Files tab, except [files that are never shown](workspace.md#path-safety-shared-by-artifacts-files-and-changes). The files in which Iris keeps its own keys, devices and pairing code cannot be attached either. There are no per-device permissions; a lost device has to be removed.
- **Other software running as the same user on the computer.** It can already read the config, the pending pairing code and the same files Iris can.
- **What remains with other programs on the same computer.** A program that answers at Iris's exact address while Iris is not running can show a page there, and such a page, left open, acts as one of Iris's once Iris is back. On Windows no program can take the port while Iris runs. A private address stays set up when Iris quits, so it leads to a port that is free until Iris starts again. On a home-network address the protection is weaker for a device that was away for more than five days. Do not run Iris or `iris-web` next to accounts you do not trust; on Linux a port below 1024 narrows it, since an ordinary account cannot take one.
- **A device that has not visited since keys came.** Until its first visit to this version its cookie alone lets it make the key, and for about a minute after that the return cookie is not asked for. Remove devices you no longer use.
- **Nuisance.** Someone on the network can use up a code or trigger the lockouts by guessing. Nobody gets in; pairing is delayed. The lockout counts reset when the app restarts; the 5-try limit of a code does not.
- **Per-client limits behind a proxy.** A connection from this computer itself (a forwarder such as the private address) is believed about the device it forwards for: the last entry of `X-Forwarded-For` is the address wrong codes count against, so one device's mistakes do not lock out the others. From any other address the header is ignored. A proxy on another computer still makes the per-address limit the overall one.
- **A moving address.** Cookies and key belong to the address the device paired at. On the home network, a device pairs again when the computer gets another address or Iris another port. A private address does not change.
- **The provider.** With a private address, the provider's software ends the encryption on the computer and its account decides which devices are "the person's own". A device signed in to the same account still has to pair.

## Frontend transport module

`src/lib/transport.ts` is the single switch between the two runtimes. Feature IPC modules (`ipc.ts`, `attachmentsIpc.ts`, `changesIpc.ts`, …) call `invokeCommand` and `listenEvent` and never import Tauri directly, except for the native file dialog.

- `isTauriRuntime()` is true when `window.__TAURI_INTERNALS__` exists. Outside Tauri, a page served over `http:` or `https:` with `EventSource` is a browser page: `isWebBackendRuntime()` is true for it unless it has switched to [standalone Preview mode](#standalone-preview-mode), in which case `isPreviewRuntime()` is true instead. `hasBackendRuntime()` is true in all three cases; in jsdom tests without mocks it is false, and the IPC modules return their own small fallbacks instead of calling anything.
- **Naming trap:** `ipc.ts` and `attachmentsIpc.ts` each define a local `isTauriRuntime()` that returns `hasBackendRuntime()`, so in those files it means "a backend exists", not "this is the desktop app". Use `transport.ts`'s own `isTauriRuntime` (imported as `isNativeTauriRuntime` in `attachmentsIpc.ts`) for desktop-only behaviour. Several fallback messages in `ipc.ts` still say "requires the native Iris desktop app" although they now only appear when there is no backend at all.
- `invokeCommand(cmd, args)` posts `args` as JSON to `/api/cmd/<cmd>` (in Preview mode it calls the sample backend and posts nothing). A non-2xx answer throws the server's `error` string (not an `Error`), matching what Tauri's `invoke` rejects with.
- **HTTP/1.1 per-host command queue.** Browsers cap HTTP/1.1 connections at 6 per origin and `/api/events` holds one permanently, leaving 5 for commands. When `GET /api/health` did not negotiate `h2`, `h2c`, or `h3*`, `invokeCommand` schedules gateway-bound web calls: each host (grouping sibling agents from `get_app_bootstrap`, `settings_*`, and `iris://config-changed`) is capped at 2 in-flight calls (at most 1 background probe, with identical in-flight background polls coalesced and `structuredClone`d), external connection tests at 1, multi-host fan-outs at 3 (1 background), and non-urgent gateway traffic at 4 globally so server-local commands and urgent controls (`stop_run`, `approve_run`, `respond_pending_approval`, `answer_run_question`, `steer_run`, `stop_subagent`, `steer_subagent`, `control_background_task`, `interrupt_gateway_restart`) always keep a free socket. Slots release in `finally` on network failures and aborts; desktop Tauri IPC and HTTP/2–3 origins bypass the queue.
- `listenEvent(name, handler)` shares one `EventSource` on `/api/events` across all listeners and attaches one DOM listener per event name. Payloads are parsed as JSON (raw text when that fails); a failing handler does not stop the others. The stream closes when the last listener unsubscribes.
- In Preview mode `listenEvent` opens no stream: listeners are kept in the same table and the sample backend delivers its events to them directly.
- **Dead-stream recovery.** A phone or tablet freezes a background page and kills its connections without telling it; the old `EventSource` can still read as open. On desktop browsers the background socket usually stays alive and keeps receiving 10 s `iris://heartbeat` (or live) events. On return from `visibilitychange` after at least `HIDDEN_RECONNECT_MS` (5 s), an `OPEN` stream that received an event while hidden is kept as-is; otherwise (suspended mobile socket, short gap between heartbeats, stale stream, or non-`OPEN` stream), on `resume`/`pageshow` when stale, and on `online`, the stream is replaced with `?after_seq=<seq>&epoch=<epoch>` so the server can prove zero-gap or replay missed events from its bounded ring. A 10 s watchdog replaces a stream that saw no event for `STREAM_STALE_MS` (35 s) while the page is on screen; the server's 10 s heartbeat is what makes "no event" meaningful. Timers do not run in a frozen page, so an idle device costs nothing.
- `onEventsMissed(handler)` fires whenever a reconnect cannot be proven caught up (server restarted with a new `epoch`, replay ring overflowed, `iris://sync` reported `caughtUp: false` or timed out against an older backend) and on every `iris://events-missed` event, never on the first connection, never when `iris://sync` confirms `caughtUp: true`, and never in the desktop app. See [Catching up after missed events](#catching-up-after-missed-events).

## Standalone Preview mode

A browser page whose origin has no Iris API (the Vite dev server of `pnpm run dev`, or the built files on a plain static host) cannot do anything real: every command would answer 404. Instead of failing at startup, the page runs on sample data so the interface can be inspected and exercised.

**How the page decides.** Before the first command or event listener, `transport.ts` sends one `GET /api/health` (`Accept: application/json`, 5 s limit) and reads it with `classifyHealthProbe`:

| Answer | Means | Then |
| --- | --- | --- |
| 2xx with a JSON object | `iris-web` | Web transport, remembered for the page |
| 404 or 405 with a JSON object | Some API is mounted here | Web transport, remembered |
| 404 or 405 otherwise | Nothing is mounted at `/api` | Preview mode, remembered |
| 2xx that is not JSON | A dev server or static host answered with its page | Preview mode, remembered |
| 401, 403, a redirect, 5xx, timeout, network failure | Something is there, but not answering | Web transport, remembered |

The last row is the important one: a server that is failing, starting, behind a sign-in wall or behind a proxy whose target is down is never mistaken for "no server". Its commands are sent and their real errors reach the interface. The request does not follow redirects (`redirect: 'manual'`), so a sign-in proxy that sends an expired session to its login page is seen as a redirect, not as that page. Every outcome is remembered, so the check runs once however many listeners and commands start together, and a page that has decided for the server cannot later switch to sample data. The desktop app does not probe at all. The choice lasts until the page is reloaded.

**What answers.** `src/lib/preview/backend.ts` holds one handler per command and the state they share (configuration, sessions with their stored messages, jobs, seen markers, notes). It is imported on first use. Reads return sample data from `src/lib/preview/fixtures.ts`; writes change the in-memory state and answer in the shape the Rust command would, including the `iris://config-changed` and `iris://sandboxes-changed` events. `send_turn` stores the message and plays a scripted reply as `iris://run-event` frames (`run.started`, `message.delta`, a tool call on the first of every three replies, `run.completed` with usage), so the live turn, the activity summary, the status bar and the reload of stored messages all run as they do against a gateway; `stop_run` cancels it. A command with no handler is rejected with `Preview mode: '<command>' has no sample data…` and named once in the console.

**What it does not do.** The sample backend keeps everything in the page's memory: it reads and writes no config file, credential store or browser storage, and after the one health check it sends nothing to the network. Tokens typed into a form are discarded. Desktop-only surfaces (terminal, native browser, file dialogs) stay unavailable exactly as in any browser. The interface marks the state with a **Preview mode** badge in the top bar (`isPreviewRuntime()` read by `App.svelte` once the bootstrap command has answered), and the configuration path in **Settings → About** reads `Preview mode: sample data only, nothing is saved`.

**Live backend under the dev server.** With `VITE_IRIS_API_TARGET` (or `IRIS_API_TARGET`) set to an `iris-web` address, `vite.config.ts` proxies `/api` to it, event stream included, so the health check answers JSON and the page uses the web transport with hot reload. The variable is read from the process environment or a `.env*` file. Start that server with `--no-pairing`: the pairing page is served by `iris-web`, not by Vite, so a page on the Vite address cannot pair. The proxy passes the address in the browser on (`xfwd`), which the server compares with the page a command comes from. Neither port then has any authentication (see [Security notes](#security-notes)), so do this only on a computer nobody else has an account on. While the variable is set, Vite's pages forbid being framed as those of `iris-web` do.

## Gateway client

`GatewayClient` (`src-tauri/src/gateway.rs`) is shared by both runtimes.

- **Base URL.** `IrisConfig::agent_base_url`: the host's `baseUrl` without a trailing slash, plus `/p/<profile>` when the agent names a profile. Switching agent or host is a URL prefix change; nothing is started or stopped.
- **Authentication.** `authed_request` resolves `secretRef` and adds bearer authorization in Rust. Without a stored token, normal gateway requests fail with `MissingSecret`. Health checks use `/health` without a key or `/health/detailed` with one; an authorization failure still proves reachability.
- **Ids in URLs.** Session, run and job ids go into a URL through `path_segment` (`native_gateway.rs`): an empty id, `.`, `..` or one with a slash is refused before any request, and everything special in the rest is percent-encoded.
- **Redirects.** Never followed, by neither client nor the Settings connection test: whoever answers would choose where the next request goes. A 3xx answer is an error like any other, so `baseUrl` must be the address the gateway itself answers on.
- **Two HTTP clients.** The general client has a 4 s connect and 20 s total timeout. The streaming client has a 5 s connect timeout and no total timeout, so SSE can stay open. File reads through the bridge (`agent_get_bytes`) use it too and give up after 20 s without any data, so a 25 MB file can take longer than 20 s. Individual calls set their own: `POST /v1/runs` 180 s (admission on a busy gateway can be slow, and a timeout must never strand an admitted run), run control and approval answers 45 s, the gateway-wide approval list 4 s per agent, model options up to 90 s. The Settings connection test uses its own 4 s / 8 s client.
- **Errors.** A non-2xx answer becomes `GatewayError::Api { status, message }` with the gateway's own message extracted from the body; feature modules test the status (404/405, sometimes 501) to tell "route missing" from a real failure. Connection and timeout errors name the URL and the root cause.
- **Size limits (`gateway_answers.rs`).** An answer is read up to 16 MB, a page of messages and a native answer up to 64 MB, a health answer up to 1 MB, an error up to 16 KB within 10 s, and the receipt of an upload up to 64 KB within 20 s. JSON may also hold only one value per 128 bytes of its limit, because small values take far more memory than text. Beyond a limit the call fails with status 413. Read a new kind of answer with `read_body`, `read_json_body` or `parse_json`, never with `Response::json`, `bytes` or `text`. A session is taken in through `RawSession::admit`, which cuts long titles and previews, leaves out overlong paths and model ids, and refuses an id over 512 bytes; a list keeps at most 2,000 rows more than were asked for.
- **Fan-out.** Lists across agents (sessions, jobs, health, pending approvals, running sessions) are requested in parallel with `join_all`; an agent that fails contributes an entry in `errors` (sessions, jobs) or nothing (approvals, running sessions), never a failure of the whole list.
- **Restarts.** The client is stateless between requests, so a gateway restart needs no Iris restart: requests fail until `/health` answers again, and the next refresh or poll succeeds.

## Run streaming and resume

A turn is a durable run on the gateway (`/v1/runs`), so it survives a closed chat, a lost stream and an Iris restart. This section describes turns sent over the HTTP API; turns of a gateway on this computer run over the [session connection](#session-connection-gateways-on-this-computer) and reach the interface as the same frames.

1. `send_turn` / `start_run` → `POST /v1/runs` with an optional `Idempotency-Key` header. Rust adds the session's chosen model to the body (`session_models.rs`).
2. `subscribe_run_events(agentId, runId, lastEventId?)` spawns a task that reads `GET /v1/runs/{id}/events` with `Accept: text/event-stream` and, when given, `Last-Event-ID`. The task is kept in `active_streams` under `<agentId>:<runId>`; subscribing again aborts the previous task for that key.
3. `SseParser` handles LF and CRLF, multi-line `data:`, `event:` and `id:` fields and ignores comments. Each frame is emitted as `iris://run-event` `{ agentId, runId, kind: "frame", frame: { event, id, data, json } }`. When the stream ends Rust emits `kind: "closed"`, or `kind: "error"` with a message. An event over 16 MB ends the stream with an error. One subscription delivers at most 128 MB (`MAX_STREAM_BYTES`) and then ends as `closed`; step 5 continues it from the last event.
4. `applyRunStreamPayload` (`src/lib/runs.ts`) reduces frames into `ActiveRunState`. The sequence number (`frame.id` or `data.seq`) is kept as `lastSeq`, and a frame at or below it is dropped, so a replay after `Last-Event-ID` never duplicates text.
5. On `closed` or `error` before a terminal status, `recoverStreamDisconnect` (`App.svelte`) polls `GET /v1/runs/{id}`, finalizes the run if it ended, and otherwise subscribes again from `lastSeq` with backoff (500 ms doubling to 4 s; on a failed poll 1 s steps up to 5 s), at most five attempts. A received frame resets the count.
6. A web page that missed events catches up as described below.

### Catching up after missed events

Events are gone for a web page when its stream was down or when it was too slow for the channel. `handleEventsMissed` (`App.svelte`) then does two things:

- **Unfinished runs.** The events of each are held from that moment on, because text shown after a gap would have a hole in it. `catchUpRun` asks `get_run` whether the run ended, and otherwise `missed_run_events(agentId, runId, lastEventId)` for the events after `lastSeq`, applies them and lets the held ones through; `lastSeq` drops what arrives twice. A failed request is repeated five times, then with the next event of the run.
- **Everything else** is read again: sessions, hosts and approvals (`refreshAll`), configuration and shared preferences, sandboxes, the restart notice, and turns whose `iris://session-turn` was missed (`list_announced_turns`). Rounds run one after another, never side by side. The Schedules view, the job chip, the Sandbox tab, and the hosts and sandboxes in Settings listen to `onEventsMissed` themselves.

`missed_run_events` ([`missed_events.rs`](../src-tauri/src/missed_events.rs)) answers `{ frames, complete, followed }` to the page that asked and emits nothing: old events sent through the shared channel once more would put every slow client further behind.

| Run | Where the events come from |
|---|---|
| Session connection | `session.events.since` on the gateway, translated like live events. The end of the turn is not included; `get_run` tells it. |
| HTTP API | A second `GET /v1/runs/{id}/events` with `Last-Event-ID`, read up to the last event Iris had sent on when it was asked (`run_position`). `followed: false` when Iris has no stream for the run (it was started again); the page then subscribes. |

`complete: false` means that the gateway no longer keeps all of them. The page then marks the place in the reply (`noteMissedPart`) and goes on after it; the stored turn has the whole text when the run ends. Both commands exist for web clients only.

`unsubscribe_run_events` aborts the task. In the web app tasks and keys are shared by all browser clients, so one client unsubscribing stops the stream for the others; they recover through step 5.

**Approvals.** A run waiting for approval is answered with `POST /v1/runs/{id}/approval` and `{ request_id, execution_generation, choice }`. Approvals of turns Iris did not start (another client, a scheduled job) come from the bridge: `GET /api/iris/approvals` is asked of every agent during each list refresh (`list_all_sessions` with a `hostId`) and when the waiting list opens (`list_pending_approvals`), and `respond_pending_approval` posts to `/api/iris/approvals/respond`. Without the plugin the list is empty. Each listed approval carries the prompt's `timeout_s` as `timeoutSeconds` when the gateway reports it. The gateway sends no event when an approval times out; Iris works the expiry out from the deadline and the run's later events ([approval expiry](conversation.md#approval-expiry)).

## Session connection (gateways on this computer)

A Hermes gateway offers two ways to run a turn, and they differ in who owns the next turn:

| | HTTP API (`POST /v1/runs`) | Session connection (`/api/ws`, protocol `hermes-gateway-v1`) |
|---|---|---|
| Who starts the next turn | The client, always | The gateway, when a background sub-agent or process of the session finishes |
| A result that arrives while no turn runs | Stored as a row; the agent says nothing until the next message | Starts a turn by itself, with or without a client attached |
| Reachable from | Any host Iris can reach over HTTP | The computer the gateway runs on (the ticket comes from the local `hermes` command) |

So Iris runs the conversations of agents **whose gateway is on this computer** over one shared session connection per host, using the same ticket channel and JSON-RPC protocol (`hermes-gateway-v1`) as Hermes's own terminal and desktop clients, and keeps the HTTP API for remote hosts and non-turn requests. The implementation lives in `src-tauri/src/session_link.rs`, `src-tauri/src/session_link/ticket_client.rs`, and the generated protocol types in `src-tauri/src/gateway_contract.rs`; nothing in the bridge plugin is involved.

**Native gateway client for local hosts (Phase 2).** For a gateway on this computer (unless switched to HTTP API in Settings), Iris operates as a full native Hermes gateway client (`src-tauri/src/native_gateway.rs` + `src-tauri/src/session_link.rs`) with zero `:8642` traffic required:

- **Shared WebSocket RPCs (`/api/ws`):** turns (`session.create`, `session.resume`, `prompt.submit`, `prompt.cancel`, `session.interrupt`, `session.steer`, `approval.respond`, `clarify.respond`, `image.attach_bytes`), session mutations (`session.mutate` for `sidebar` title/pin/archive, `delete`, `branch` / `through_message_id`, `model`, `reasoning`, `workspace`, `rewind`, `compress`), transcripts (`session.transcript`), metrics (`session.stats` + `session.context_breakdown`), models (`model.options`, and `model.save_key` with `slug` and `api_key`), and optional `plugin-rpc-v1` bridge extensions (`plugin.iris-gateway-bridge.*` for gateway-wide approvals, manual title generation, fallback model chains, and account pool edits, with a read-only `native-http` account list fallback when the bridge method is unavailable).
- **Authenticated `native-http` on `api_origin`:** single-use `native-http` tickets minted from the open `tickets --serve` channel authenticate loopback calls via `X-Hermes-Gateway-Ticket` (never sending an `Origin` header, retrying once on `401`) for host health (`/api/status`), full session listings including archived and older `api_server` chats (`/api/sessions?archived=include` with `ETag` / `If-None-Match` `304 Not Modified` caching), single-session metadata and stored transcripts (`/api/sessions/{id}`, `/api/sessions/{id}/messages`), skills (`/api/skills`), scheduled jobs (`/api/cron/jobs`), provider OAuth (`/api/providers/oauth`), and read-only credential pool snapshots (`/api/credentials/pool`).
- **Push events instead of polling:** `sessions.changed` / `session.title` invalidate `/api/sessions` ETags and emit `iris://sessions-changed` carrying per-profile `changes` deltas and `fullRefresh` so the UI fetches only changed sessions (plus scoped `list_pending_approvals` for changed agents) and falls back to a full reload on `full_refresh`, sequence gaps, bulk deltas, reconnects, or legacy empty payloads; `cron.changed` emits `iris://cron-changed`; connecting emits `iris://host-link-ready`.
- **Startup session cache (`session-cache.json`):** beside `config.json` (metadata only, zero secrets) so Iris paints local sessions immediately at launch while `tickets --serve` finishes opening in the background, then reconciles live data when `iris://host-link-ready` arrives.
- **Native turn events & mid-flight rebuild:** `translate_event` and `terminal_frame` emit Hermes's native gateway event names (`message.start`, `message.delta`, `tool.start`, `tool.complete`, `approval.settled`, `message.complete` with `status`) consumed directly by `src/lib/runs.ts` (which also keeps HTTP-API SSE names for remote hosts). Opening a session whose turn is already running replays `session.events.since(last_sequence: 0)` inside the attach hold barrier (falling back to `snapshot.inflight.assistant` if the event ring was truncated) so accumulated text and tools appear and stream live.
- **Older HTTP-API chats (`api_server`):** remain readable and writable over the local host's native connection without migration, and are marked with a subtle **Older chat** badge so they stay visually distinct from native sessions.

**Which hosts use native mode (`HostConfig::transport_mode`, `SessionLinks::target`).** Every host resolves to one authoritative `HostTransportMode` (`src-tauri/src/config.rs`):
- `HostTransportMode::Native`: a host with a loopback address (`is_local_base_url`) whose `sessionConnection` is not `api` (and `IRIS_SESSION_CONNECTION` is not `api`). All conversations, session lists, history, models, skills, crons, metrics, provider auth, approvals, and deploy/restart health checks run exclusively over the host's single shared `HostLink` (`/api/ws` + authenticated loopback `native-http`). Iris **never** silently falls back to `:8642` and **never** mixes native and HTTP-API traffic on the same host.
- `HostTransportMode::LegacyHttpApi`: a remote host, or a local host explicitly switched to **HTTP API — older mode (:8642)** in **Settings → Hosts & gateways → Edit → Connection mode** (stored as `sessionConnection: "api"`).

**Which sessions can be sent directly (`runsOverSessionConnection`).** On a native host, Hermes's own sessions (`local`, `tui`, `gui`) and older HTTP-API (`api_server`) chats all open and accept turns over the native connection without forking; `api_server` chats carry a subtle **Older chat** badge so they stay visually distinct. On a legacy HTTP-API host, only `api_server` and `bot_room` sessions accept direct turns over `POST /v1/runs`, and other sources use **Fork & Send**.

**Opening the host connection (`HostLink::dial`, `ticket_client.rs`).** Iris follows Hermes's local gateway client rules:

1. **Capability probe (once per host).** Iris runs `hermes --profile default gateway tickets --probe --json` (resolving `hermes` from `IRIS_HERMES_BIN`, the host's Hermes home, `PATH`, and default Hermes folders) and verifies `protocol == 1` and supported purposes (`interactive`, `native-http`). Once a host passes this probe, Iris treats it as session-capable: a later refusal surfaces as `refused` instead of silently falling back to the HTTP API.
2. **Endpoint attach.** Iris runs `hermes --profile default gateway attach --json`. If the gateway is not yet running and the probe did not report `windows_service_session: true`, Iris retries with `--start` (capped at 3 start attempts per 60 s via `OwnerRecoveryBudget`). Both `ready` and `draining` (with `restart_wait`) verdicts are accepted.
3. **Long-lived ticket channel.** Iris spawns one persistent `hermes --profile default gateway tickets --serve --json` child process per local host (with a 64 KiB line bound and clean stdin-close shutdown). On startup it validates that `hello.instance_id` matches the attach verdict and that `api_origin` is a loopback URL (`127.0.0.1`, `localhost`, or `[::1]` with a port). Each WebSocket dial or reconnect mints a fresh one-time `interactive` ticket over stdio in ~1 ms without re-spawning the CLI. If the channel reports `ticket_unavailable`, or if a WebSocket dial / `native-http` call fails with a connect, handshake, or `401` error (for example after a gateway restarts on a new loopback port), Iris invalidates the channel, re-attaches once, and restarts `tickets --serve`. On disconnect, Iris clears cached `ETag` entries and automatically reconnects even on idle windows so gateway push events (`sessions.changed`, `cron.changed`) stay live across gateway restarts and updates. Heartbeats monitor both monotonic and wall-clock time so sleep/wake (Modern Standby and S3/Hibernate) triggers an immediate bounded liveness probe.
4. **One multiplexed WebSocket per host.** Iris connects to `ws://<loopback-api-origin>/api/ws` with subprotocols `hermes-gateway-v1` and the minted ticket. Only loopback `ws://` addresses are dialed; anything else is refused. Every agent on the host shares this socket: named profiles are sent in the `profile` parameter of per-agent JSON-RPC calls (omitted for the root/`default` profile, and never sent on gateway-wide `runtime.describe`, `client.capabilities`, or `gateway.ping`). Because outbound gateway events carry `session_id` without a profile field, Iris routes them by `admission_id` → `replay_epoch` → `session_owners`.
5. **Handshake and contract check.** On connect, Iris calls `runtime.describe`, verifies a client session policy Iris can create (`tui`), and advertises `client.capabilities` (`server_requests: true` and client metadata). It then runs `gateway_contract::check_contract` against `runtime.describe` and the installed Hermes OpenRPC contract (`gateway-contract.openrpc.json`, overridable via `IRIS_HERMES_CONTRACT_PATH`). Any contract version change, missing required capability, missing method, or removed parameter surfaces a named warning in **Settings → Hosts & gateways**.
6. **Warmup at startup.** On initial cold start with a known local `hermes` binary, Iris runs the three read-only commands (`tickets --probe`, `attach` without `--start`, and `tickets --serve`) concurrently so steady-state startup pays one CLI boot instead of three, then evaluates the probe first (Rule 1) and checks `instance_id` equality before reusing the channel (falling back to `attach --start` only if the gateway is absent and `windows_service_session` is false). Desktop `App.svelte` triggers warmup right after the initial session list loads (deduplicated to one call per local host), with a delayed fallback in `lib.rs` so the initial UI paint has no CPU contention; `iris-web` warms local hosts immediately on headless startup. Any first message sent while the host link is still connecting waits on that same dial instead of opening a second connection.

**Rule: tickets are credentials.** Tickets are parsed from `tickets --serve` in Rust and passed only to the WebSocket handshake (or internal loopback requests). They are never logged, stored, returned to the interface or repeated in errors (`DialGrant` and `HttpTicketGrant` omit them from `Debug`, and unit tests verify errors never leak a ticket).

**When the native connection is unavailable or refused.** If `hermes` is missing or an older gateway does not support the ticket probe, the reason is kept for 30 s so actions do not repeatedly spawn the CLI, `SessionLinks::statuses` continues reporting `mode: "session"` with `state: "unavailable"`, and **Settings → Hosts & gateways** displays the reason with guidance to switch the host explicitly to **HTTP API — older mode (:8642)** if the gateway lacks native ticket support. Native hosts never silently fall back to `:8642`. Once a host has passed the probe, gateway refusals report `state: "refused"` (`refused: true`). A message into an existing session always fails cleanly with the reason rather than being sent twice or routed over a different transport.

**Gateway contract generation.** `src-tauri/src/gateway_contract.rs` is generated from Hermes's `gateway-contract.openrpc.json` by `python scripts/gen_gateway_contract.py`. Run `python scripts/gen_gateway_contract.py --check` to verify the checked-in Rust contract matches the installed Hermes contract.

**What each command does over the connection.**

| Iris command | Over the connection |
|---|---|
| `create_session` | `session.create` with `source: "tui"`, the folder, the title, the chosen model and a client label. The answer is then read back over `native-http`, so the interface gets the same record as for any session. |
| `send_turn` | `session.resume` (once per connection and session), then `prompt.submit` with the composed text and a `submission_id` (the idempotency key). Pictures are handed over first with `image.attach_bytes` and named in `attachments`. The run id is `adm_<admission id>`. |
| `set_session_model`, and the model chosen for a session at send | `session.mutate` (`model`, with the session's `revision` and `execution_generation`; one retry on a revision conflict). When the session cannot be changed right now, the next message carries `model_override` instead. The choice is also saved in `session-models.json` as for every session. |
| `subscribe_run_events` | Releases the frames held for the run. With a `lastEventId` it also brings the run up to date (`reconcile`). No HTTP stream is opened. |
| `get_run` | The run's state from memory, after bringing an unfinished run up to date, in the shape of `GET /v1/runs/{id}` (`status`, `output`, `usage`, `runtime`, `execution_generation`, `pending_controls`). |
| `approve_run` | `approval.respond` with `{ session_id, execution_generation, prompt_id, choice }`. |
| `answer_run_question` | `clarify.respond` with `{ session_id, execution_generation, prompt_id, answer }`; an empty answer skips the question. |
| `steer_run`, `stop_run` | `session.steer` with the text (`steer_text_of` refuses a body that names `items` or `attachments`, on both transports, rather than sending a steer that would drop them); `prompt.cancel` for a message that has not started, `session.interrupt` for a running turn. |
| `watch_session` | `session.resume` with `omit_messages`, so turns of the session in view are announced and streamed. Without a session id it only opens the connection. |
| `set_active_session_hint`, `get_restart_resume_state`, `run_restart_resume` | Pre-restart open-chat tracking and post-restart recovery (`src-tauri/src/restart_resume.rs`): re-attaches still-running turns via `session.resume` / `watch_session`, resolves `unknown` post-restart admissions with `prompt.resolve_unknown`, and idempotently continues interrupted turns when `ui.autoResumeAfterRestart` is enabled, telling each agent which of its [background tasks the gateway restart stopped](conversation.md#background-tasks). Emits `iris://restart-resume-updated`. |
| `list_running_sessions` | Adds the sessions an open connection reports as running (`session.list`, scope `live`); the bridge route does not count turns of this connection. |
| `get_session_links` | For Settings and for the send button: per agent `hostId`, `mode` (`session` or `api`), `state` (`connected`, `connecting`, `idle`, `unavailable`, `refused`, `off`), `refused`, the `reason` when unavailable/refused, and any `contractWarning`. Whether a steer can carry attachments is a host capability (`attachments_capabilities` → `steerAttachments`), not part of this answer. |

**Events → frames (`translate_event`, `on_event`).** Hermes's native event names are forwarded directly to the turn reducer (`message.start`, `message.delta`, `message.interim`, `reasoning.delta`, `reasoning.available`, `tool.start`, `tool.complete` with `is_error`, `subagent.start`, `subagent.complete`, `approval.request` with its `timeout_s` and `why`, `approval.settled`, `clarify.request`, `clarify.settled`, and `message.complete` with `status`: `completed`, `cancelled`, `failed`, or `interrupted`). `terminal_frame` reads `text` with `content` (and `warning` on completion) fallbacks, marks `persisted: true` when `persisted_turn` is present, and prefers `error` / `error_surface.message` / `text` over raw `failure_reason` codes on failures. Previews are capped at 4,000 characters. The frame id is the event's `seq`, and an event at or below the session's last sequence is dropped, so a replay is never applied twice; when a live event arrives with a rotated `replay_epoch` (for example after idle cache eviction), `last_seq` resets for the new epoch so subsequent turns and command replies are not dropped. `on_event` also captures fast `message.complete` and `error` frames that overtake `prompt.submit` while `expecting > 0`, handles `error` events carrying an `admission_id` cleanly, and `send_turn` reconciles immediately when `prompt.submit` returns `status: "terminal"`. The gateway reports token counters per session, not per turn, so a turn's `usage` is the counters at its end minus the counters at its start (`Counters::since`).

**Rule: a run's frames are held until the interface follows the run.** Between the gateway accepting a message and the interface calling `subscribe_run_events`, events already arrive. They are kept (up to 5,000 per run) and sent in order at the subscription, so nothing is lost and nothing is shown for a run the interface does not know yet.

**Turns Iris did not start (`iris://session-turn`).** When an event names an admission Iris has no run for, a run is created and announced with `{ agentId, sessionId, runId, origin, displayKind, displayText, text, inProgress }`:

- `origin: "automation"`: the gateway started the turn. Its `message.start` carries the notice that started it (`display_kind` such as `async_delegation_complete` or `process_complete`, and the text the model was given).
- `origin: "external"`: another client's message started it.
- `inProgress: true`: the turn was already under way when Iris attached (a session opened in the middle of a turn, or after Iris restarted). Its open approval or question is announced with it.

A turn of a message Iris itself just sent is not announced, even when its first event overtakes the receipt of `prompt.submit` (`expecting`).

**Liveness, reconnect, and replay (`on_disconnect`, `recover`).** Heartbeats run every 15 s with a 45 s silent-socket deadline (reset by any inbound frame). If a heartbeat tick fires ≥ 22.5 s late (such as after OS sleep), Iris sends a grace `gateway.ping` before declaring the socket dead. Pending RPCs run a 5 s stall probe: an idle socket closes immediately on a failed probe, while a busy socket requires two consecutive failed probes (with a 3 s re-probe) before force-closing. `approval.respond` allows a 300 s timeout. While a run is unfinished or a session is being watched, Iris reconnects with full-jitter exponential backoff (`300 ms` up to `15 s`, resetting only after 5 s of stable open state), minting a fresh ticket from the open ticket channel without re-running `attach`. During `session.resume`, a per-session replay barrier (`attach_holds`) queues live events behind replay so frames stay ordered. After reconnecting, Iris brings every unfinished run up to date via `session.events.since` and `prompt.receipt`. When the gateway restarted, a turn that was running is lost for good and holds the session's queue until a client acknowledges it: Iris ends the run with `run.interrupted` and calls `prompt.resolve_unknown`. When the restart was initiated through Iris (an app update, rebuild, or local gateway restart), `src-tauri/src/restart_resume.rs` also performs automatic post-restart recovery from `restart-resume.json`: on Iris-only restarts it reopens the active session (unless an `iris://` deep link takes precedence) and re-attaches active turns via `watch_session`; on gateway restarts it attaches via `session.resume`, re-attaches any turn already `inflight`, clears any `unknown` pending admissions with `prompt.resolve_unknown`, skips turns that already completed cleanly or were waiting for approval/user input (`needs_approval` / `needs_input`), and—when `ui.autoResumeAfterRestart` is enabled—submits a single continuation turn with deterministic `submission_id` (`iris-restart-resume-<restartId>-<sessionId>`) preserving the session's saved model and reasoning effort. Background tasks running on the restarting gateway are recorded in the same capture through the bridge plugin; a session that owned some gets their list in that one continuation turn, and a session whose turn had already finished gets one short turn with only the list ([background tasks after a restart](conversation.md#background-tasks)). Only restarts started from Iris are covered: a crash or a command-line restart leaves no journal. If the connection does not come back, each unfinished run gets a `kind: "error"` payload and the interface's own recovery keeps asking `get_run`.

**A question from the gateway Iris did not offer to answer** (a server request with an `id`, such as a password prompt) is declined at once with JSON-RPC error `-32601`, so the turn does not wait for it.

**Limits.**

- Local gateways only. A remote gateway's agents use the HTTP API, where a finished background sub-agent does not start a turn.
- A session created over the HTTP API stays there. It is not moved to the connection; only sessions created after the connection was in use, and the gateway's own sessions, run over it.
- A turn followed from the middle shows its state, its approval or question and **Stop**, and its transcript is re-read as steps finish; its text does not stream.
- Iris is told about a turn the gateway started only in sessions it is attached to (sessions it sent to or opened since the connection was made). In any other session the turn still runs, and shows as working through the running-sessions check.
- `iris-web` opens the connection from the computer it runs on, like every other "this computer" feature.

**Tests.** `src-tauri/src/session_link/tests.rs` runs the module against a scripted gateway on a loopback port: one shared host socket multiplexing two profiles, fast reconnect over the open ticket channel without re-attaching, no silent fallback to HTTP once the probe has succeeded, ticket-client parser rules and ticket secrecy, heartbeat/stall-probe/backoff policy rules, contract drift warning surfacing, event translation, usage, a streamed turn with held frames, an event overtaking its receipt, immediate gateway command replies without deltas, fast terminal receipts and `replay_epoch` rotation, admission-scoped errors, a turn the gateway starts, joining a running turn with an open approval, a question and its answer, the model change and its fallback, pictures, stop and steer, a turn lost to a restart, catching up after a gap, an unavailable gateway, a declined server question, and running sessions. The interface side is in `runs.test.ts`, `transcript.test.ts`, `gatewayCommands.svelte.test.ts`, `sessions.test.ts`, `sessionStatus.test.ts` and `settings/workspace.test.ts`.

## Secrets and credentials

- **Where tokens live.** Desktop: the OS credential store under service `dev.iris.desktop`, one entry per `secretRef`. A new host, and one whose address changes, gets `iris:host:<id>@<address>`; hosts from earlier versions keep `iris:host:<id>` until their address changes. A `baseUrl` edited in `config.json` counts as a change at the next start or the next saved setting, except for a host that still has such an older reference: give it a new `secretRef` as well. So a token is never sent to an address it was not entered for, whichever store holds it; the old entry is deleted from the store in use, and an `env:` reference is dropped as well. `iris-web`: `secrets.json` beside `config.json`, a plain JSON map written through a new temp file (mode `0600` on Unix) and rename. Where such a file would still be open to other accounts, saving a token is refused; deleting one always works. On Windows the folder's access list decides. Both stores also accept `env:VAR_NAME`, read from the backend process's environment and never written.
- **The two stores are separate.** A token saved in the desktop app is not visible to `iris-web` running on the same config file, and the reverse; set tokens in each, or use `env:` references.
- **Stored tokens are not sent back to the interface.** No command returns a token. The interface learns only whether one is set (`tokenSet`, `check_host_secret`). Tokens are written through `set_host_secret` and the `settings_*_host_token` commands, which in the web app means the token travels once from the browser to `iris-web` in a request body.
- **The bridge returns no secrets.** Provider sign-in and account-pool routes answer with status and display fields only; tokens from a sign-in are saved by Hermes on the gateway host.
- **Not implemented:** a "secret command" source for tokens. Only the credential store, `secrets.json` and `env:` exist.

## Gateway route map

Every gateway route Iris calls, with the backend command that calls it. Bridge routes are also served under `/p/<profile>`; "Without the bridge" is what Iris does when the route answers 404.

**Stock Hermes routes**

| Gateway route | Iris command | Notes |
|---|---|---|
| `GET /health`, `GET /health/detailed` | `get_hosts_health`, `get_host_health`, `settings_test_host_connection` | Status dots, version, active runs, failed platforms |
| `GET /api/sessions` | `list_all_sessions`, `list_agent_sessions` | `limit`, `offset`, `source`, `title`, `include_hidden`, `include_children`. `list_all_sessions` with a `hostId` asks [one host](sessions.md#one-host-at-a-time) and adds its `health` and `approvals` |
| `POST /api/sessions` | `create_session` | Sent with a new session's first message; carries `cwd` |
| `GET`/`PATCH`/`DELETE /api/sessions/{id}` | `get_session`, `patch_session`, `delete_session` | `PATCH` accepts `title`, `pinned`, `archived`, `hidden`, `unread`, `end_reason` |
| `POST /api/sessions/{id}/fork` | `fork_session` | |
| `GET /api/sessions/{id}/messages` | `get_session_messages` | Drops unused provider-internal and database-bookkeeping columns (`codex_reasoning_items`, `reasoning_details`, `api_content`, `codex_message_items`, `platform_message_id`, `effect_disposition`, `active`, `compacted`, `observed`); unknown new columns pass through |
| `GET /api/sessions/search` | `search_messages` | Session connection only; `q`, `limit`, `exclude_sources`, `profile`. `404`/`405` means not supported |
| `GET /v1/skills` | `list_skills` | `/` palette |
| `GET /api/model/options`, `POST /api/sessions/{id}/model` | `get_model_options`, `set_session_model` | |
| `POST /v1/runs`, `GET /v1/runs/{id}` | `start_run`, `send_turn`, `get_run` | |
| `GET /v1/runs/{id}/events` | `subscribe_run_events` | SSE, `Last-Event-ID` |
| `POST /v1/runs/{id}/approval`, `/steer`, `/stop` | `approve_run`, `steer_run`, `stop_run` | |
| `/api/jobs` and `/pause`, `/resume`, `/run`; on the session connection also `/api/cron/jobs/{id}/runs` | `list_all_jobs`, `list_agent_jobs`, `list_job_runs`, `create_job`, `patch_job`, `delete_job`, `pause_job`, `resume_job`, `run_job_now` | |

**Bridge routes** (`plugins/iris-gateway-bridge/`)

| Gateway route | Module | Iris command | Without the bridge |
|---|---|---|---|
| `POST /api/iris/sessions/{id}/fork-through` | `message_forks.py` | `fork_through_message` | No precise fork; [message-page revision](conversation.md#forking-at-a-saved-message) required. |
| `GET /api/sessions` rows, `POST /api/sessions` | `__init__.py` | session commands | No `cwd`/git fields; Iris keeps the requested folder in `session-folders.json` and marks it inferred |
| `GET /api/iris/sessions/running` | `running_sessions.py` | `list_running_sessions` | Turns started elsewhere appear on the next refresh |
| `GET /api/iris/sessions/{id}/metrics` | `session_metrics.py` | `get_session_metrics` | Context and cache show a dash |
| `GET /api/iris/system/gpu` | `system_gpu.py` | `get_host_gpus` | No GPU readings for that remote host |
| `GET`/`PUT /api/iris/model/fallback`, `GET /api/iris/sessions/{id}/model-events` | `model_chain.py` | `get_agent_fallback_chain`, `set_agent_fallback_chain`, `get_session_model_events` | Host keeps its own chain |
| `GET`/`POST /api/iris/titles` | `session_titles.py` | `get_title_capabilities`, `generate_session_title` | Hermes's own naming |
| `/api/iris/providers/…` | `provider_auth.py` | `get_provider_auth`, `start_provider_login`, `poll_provider_login`, `cancel_provider_login`, `set_provider_api_key` | Status from the model list and the command to run |
| `/api/iris/auth/pool/…` | `account_pool.py` | `get_account_pool`, `set_account_pool_priority`, `reset_account_pool_cooldowns`, `rename_account_pool_credential`, `reorder_account_pool_credentials` | Accounts shows connected providers only |
| `GET /api/iris/approvals`, `POST /api/iris/approvals/respond` | `approvals.py` | `list_pending_approvals`, `respond_pending_approval` | Only approvals of runs Iris streams |
| `GET /api/iris/fs/dirs` | `folders.py` | `inspect_folder`, `list_host_folders` | Remote folders are typed |
| `GET /api/iris/attachments/capabilities`, `PUT`/`DELETE /api/iris/attachments/uploads` | `attachments.py` | `attachments_capabilities`, `attachments_upload`, `send_turn` | Pictures and small text go inside the message; other files are refused |
| `GET /api/iris/fs/files` | `attachments.py` | `search_project_files` | No remote project picker or `@` references |
| `GET /api/iris/models/vision` | `attachments.py` | `attachments_model_vision` | Vision support unknown |
| `GET /api/iris/media` | `attachments.py` | `resolve_inline_media` | Remote inline media shows an unavailable badge |
| `GET /api/iris/fs/read` | `file_preview.py` | `preview_workspace_file`, `download_workspace_file` (`download=1`) | Artifacts tab explains |
| `GET /api/iris/fs/tree`, `GET /api/iris/fs/git-status` | `file_tree.py` | `list_workspace_dir`, `workspace_git_status` | Files tab explains |
| `GET /api/iris/git/changes`, `GET /api/iris/git/diff` | `git_changes.py` | `get_session_changes`, `get_session_change_diff` | Changes tab explains |
| `GET /api/iris/sessions/search` (and WS `session_search`) | `session_search.py` | `search_messages` | Falls back transparently to stock `GET /api/sessions/search` |

For agents on the computer Iris runs on, several of these features read the disk directly in Rust (`inline_media.rs`, `workspace_files.rs`, `project_files.rs`, `folders.rs`) and need no bridge.

## Bridge plugin core

`plugins/iris-gateway-bridge/__init__.py` is a native Hermes plugin (`plugin.yaml` plus `register(ctx)`). It patches the API server adapter at load time instead of forking Hermes.

- **Session fields.** `_session_row` and `APIServerAdapter._session_response` are wrapped to add `cwd`, `git_branch`, `git_repo_root`, `billing_provider`, `last_activity_at` and `title_source` when the stored session has them. Enum values are written as their plain value.
- **`cwd` on create.** The `POST /api/sessions` handler is wrapped twice over, by its known method names (`_handle_create_session`, `_handle_sessions_create`, `handle_create_session`) and by rewriting the `POST /api/sessions` row of `_http_route_table`, so any handler name is covered. After a 2xx answer the requested `cwd` (trimmed, non-empty) is written to the session store through the first method that exists: `update_session_cwd`, `set_session_cwd`, `update_session(cwd=…)`, a direct `UPDATE sessions SET cwd … WHERE cwd IS NULL OR blank`, or the store holder's `_execute_write`. The response gets the `cwd` only when the write happened, so Iris keeps its local fallback whenever persistence failed.
- **New routes.** Every other module appends `(method, path, handler)` rows to `_http_route_table`, skipping a method and path the table already has. The gateway registers each row at the root and under `/p/<profile>`, so one installation serves every profile of that gateway.
- **Idempotent.** Each wrapper marks itself (`_iris_bridge_patched`, `_iris_<module>_patched`), so a second `register` call changes nothing.
- **Fails open, per module.** Each module is installed in its own `try`; an import error or a renamed Hermes internal logs `iris-gateway-bridge: … unavailable` and leaves the rest working. If the adapter's layout changed, the session patches are skipped with a warning.
- **Authentication.** Routes call the adapter's own `_check_auth(request)`, so they accept exactly the gateway's API key. Most modules refuse (503) when the adapter has no `_check_auth`; `approvals.py` does not (see [Known gaps](#known-gaps)).
- **Answer envelope.** Most routes answer `bridge: { version: 1 }` and errors as `{ error: { message, type: "iris_bridge_error", code } }`; the `type` lets Iris tell a real "not found" from a gateway without the route. `account_pool.py` uses a top-level `bridge_api_version: 1` and `approvals.py` sends errors without `type`.
- **Version and code fingerprint.** `plugin.yaml` carries the plugin version (currently `0.14.0`). `bridge_info.py` captures that version and a SHA-256 fingerprint of all top-level non-hidden `.py` files (with CRLF/CR normalized to LF) once when the plugin loads, and embeds `"bridge": { "version": 1, "plugin_version": "<version>", "fingerprint": "<sha256>" }` in `GET /api/iris/approvals` (and `/p/<profile>/api/iris/approvals`) and WS `plugin.iris-gateway-bridge.approvals`. `build.rs` stamps the exact same version and code fingerprint from the repo's `plugins/iris-gateway-bridge` directory into every Iris binary (`IRIS_BUNDLED_PLUGIN_VERSION`, `IRIS_BUNDLED_PLUGIN_FINGERPRINT`), so comparisons need no network access. `bridge_plugin.rs` evaluates every profile Iris queries during existing host refreshes and health checks (no new polling loop): an older version or a missing `plugin_version` field is `behind`; a newer version is `current`; the same version with a different fingerprint is `behind` on the `main` update channel and `current` on `stable`; an absent route/RPC (`404`/`405`/`501` or `-32601`) is `not_installed`; and an offline, unreachable, connecting, or unauthenticated host is always `unknown`. On hosts with multiple profiles, any behind profile marks the host `behind` and names the behind agents. Both desktop and browser/phone clients receive `HostHealthStatus.bridgePlugin` from the same backend commands.

## Installing and syncing the bridge

The plugin is a directory plugin for the gateway's Hermes home (and each named profile under `<HERMES_HOME>/profiles/<name>` for native WebSocket `plugin-rpc-v1` methods):

1. Copy (or link) `plugins/iris-gateway-bridge` to `<HERMES_HOME>/plugins/iris-gateway-bridge` (and `<HERMES_HOME>/profiles/<name>/plugins/iris-gateway-bridge` for named profiles) on the gateway host. Hermes's default home is `~/.hermes`.
2. Enable it: `hermes plugins enable iris-gateway-bridge` (and `hermes -p <name> plugins enable iris-gateway-bridge` for named profiles), or add it to `plugins.enabled` in each profile's `config.yaml`. Hermes discovers user plugins but loads none until enabled.
3. Restart the gateway (`hermes gateway restart`).

**From Iris, for the gateway on the same computer** (`deploy.rs`): the local host is the first configured host whose address is `127.0.0.1`, `localhost` or `::1`, and its Hermes home is the host's `hermesHome`, else `~/.hermes`. Iris compares the installed copy with its checkout byte for byte over the files a sync copies (top-level, non-hidden files; `tests/` is never copied) across the root Hermes home and every non-disabled named profile under `<HERMES_HOME>/profiles/`, and checks that `iris-gateway-bridge` is enabled in each synced profile's `config.yaml`. A difference, missing profile copy, or unlisted config raises the gateway-restart prompt; **Sync & Restart Gateway** copies the files to the root home and all non-disabled named profiles, adds `iris-gateway-bridge` to `plugins.enabled` when unlisted (respecting `plugins.disabled`), runs the host's `gatewayRestartCommand` (default `hermes gateway restart`), and waits for `/health`. The sync does not delete files removed from the checkout, and does nothing for gateways on other computers; install those by hand.

## Web and PWA limitations

The web app is the same interface; what differs is what a browser and a headless server can do.

- **Installable.** `public/manifest.webmanifest` (standalone, icons 192 and 512) and `public/sw.js` make it installable. The manifest link in `index.html` carries `crossorigin="use-credentials"`: a browser asks for a manifest without cookies otherwise, and a server with [device pairing](#device-pairing) would answer that request with the pairing page, so a paired phone could not install Iris (`webManifest.test.ts`). The service worker keeps no cache: it answers navigations with a `no-cache` fetch and claims open windows; the page reloads once on `controllerchange` only when a new worker replaces an existing controller (`src/lib/serviceWorker.ts`), so an installed app moves off an old build without forcing a double load on a browser's first visit. It is registered only outside Tauri. There is no offline mode.
- **Needs the desktop app:** Terminal tab (module compiled out), opening sandbox windows (the interface opens a browser window instead), the native file dialog, reading the clipboard and screen capture (the server has no desktop), opening folders and files in the system, `iris://` deep links, and **Rebuild & Restart**.
- **Attachments from the device.** A browser sends its own files and pictures to `POST /api/attachments/upload` (the device's picker, paste and drop). **Paste from clipboard** and **Take a screenshot** are not offered, since they would read the clipboard and screen of the computer Iris runs on. Long pasted text is attached with `attachments_stage_text`.
- **Updating.** A browser served by the desktop app cannot apply an update; update Iris from its own window. With `iris-web` only a paired browser can.
- **Access itself.** Switching Web and mobile access, pairing a device and removing one are done on the computer; the browser client has no such section.
- **Paths are the server's.** Folder choosers, local file previews, project file search and "this computer" all mean the computer `iris-web` runs on, not the device in your hand. **Sync & Restart Gateway** restarts the gateway on the server; only a paired browser can do that.
- **Shared state.** All browsers share one backend: the same config, unread markers, staged attachments, run streams and events. The arrangement of each screen is the exception: a browser keeps it in its own storage ([per device or shared](workspace.md#saved-preferences-per-device-or-shared)).

## Security notes

- **`iris-web` lets in paired devices only, unless it is started with `--no-pairing`.** With that option, anyone who can reach its address, every other account on the computer included, can invoke the exposed web commands, including those that write host tokens and provider API keys, and read files the server can read (attachment staging and previews). Restarting the local gateway and applying an update always take a paired device. Use the option only behind a reverse proxy that adds authentication and TLS, and only where nothing but the proxy can reach the server's own port. It binds to `127.0.0.1` by default.
- **The desktop app's web access always requires a paired device** and is reachable from the computer's network. What that does and does not protect against is the [threat model](#threat-model). It speaks plain HTTP.
- **Browser requests from other sites.** With pairing on, requests that change something are checked against `Origin` and must be JSON or the upload type (see [device pairing](#device-pairing)). Without pairing the server checks `Host`, `Origin` and the body type against websites (see [without pairing](#without-pairing)). That is not a sign-in: enforce authenticated access at the trusted boundary.
- **Desktop app:** commands are limited to the main webview (above), and tokens stay in Rust.
- **Session connection:** short-lived tickets from `hermes gateway tickets --serve` are used once for the loopback WebSocket handshake and are never logged, stored or sent to the interface; only a loopback `ws://` address is dialed. Running that command needs no token: being able to run `hermes` as the gateway's user is the authorization, exactly as for Hermes's own clients.
- **Bridge routes** accept the gateway's API key only and return no credentials. The file routes refuse credential folders and files and are read-only; the inline media route accepts any absolute path on the host outside the refused folders and `.env` files, limited to image, audio and video types.

## Build, run and test

| What | Command |
|---|---|
| Desktop app, development | `pnpm run tauri dev` |
| Desktop release binary | `pnpm run tauri build --no-bundle` |
| Installer to publish | `python scripts/build_release.py` ([steps](../TECHNICAL-GUIDE.md#release-installer)) |
| Web interface bundle | `pnpm run build` (output `dist/`) |
| Web server | `cargo build --release --manifest-path src-tauri/Cargo.toml --no-default-features --features web --bin iris-web` |
| Rust tests (default features) | `cargo test --manifest-path src-tauri/Cargo.toml` |
| Web server HTTP test | `cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features --features web --lib --bin iris-web` |
| Frontend tests | `pnpm run test` |
| Bridge tests | `python -m pytest plugins/iris-gateway-bridge/tests` |
| Gateway contract drift check | `python scripts/gen_gateway_contract.py --check` |

What the tests cover:

- `src/lib/transport.test.ts`: runtime detection, `invokeCommand` over `POST /api/cmd/{name}` and its error surfacing, one shared `EventSource` closed with the last listener, and the reconnect notice firing only after a drop. For Preview mode: a browser page without an API enters it and loads the sample sessions without posting a command; 5xx, 401, 403, unknown-command and network errors of a real server surface unchanged; a redirect to a sign-in page and an inconclusive answer both stay on the server, with one health request for the whole startup; a page that has reached a server never switches; the desktop runtime neither probes nor uses sample data.
- `src/lib/preview/backend.test.ts`: the sample data is the same on every load, session and job changes apply in memory, a sent message streams a scripted reply and can be stopped, and a command without sample data is rejected by name.
- `src/lib/transportResume.test.ts`: replacement after background time, a short glance kept, the silent-stream watchdog, hidden pages left alone, `online`, `resume` with a stale stream, and teardown.
- `iris_web.rs` (without the `desktop` feature): pairing on by default at every address, which options and values of `IRIS_WEB_PAIRING` turn it off, and what `--allow-host` takes.
- `web_auth.rs` (all builds): a code being six digits, single use, replaced by the next, expiring, and dying after five wrong tries; its temporary file being private before anything is written to it (the mode on Unix only); the growing lockout per address, the overall lockout, its one-hour ceiling and its forgetting; a count of how many guesses one code can receive over its whole life; only the hash of a key on disk and the device surviving a restart; a key checked against every device and near misses refused; last-seen writes and cookie renewal; rename and remove; and, over HTTP, every route refusing without a key and answering with one, health and the exchange staying open, the pairing page being self-contained, 429 with a wait, cross-origin and wrong-content-type requests refused, removal cutting an open event stream and dropping commands that have not run yet, in this process and in another one with the same files, a code checked when the exchange is complete, an exchange without its body given up, two processes changing the devices at once, the cookie attributes, and pairing and commands through the headers a private-address provider sends. Without pairing: a website that points its name here, one that posts across sites, and every disguise its script can add refused; IP addresses, `localhost`, https proxies, listed names and programs answered.
- `web_auth/sign_in_tests.rs` (all builds): the cookie every port hears signing nobody in, nothing sent while signing in working twice, key and return cookie each useless alone, keys of another address or port refused, a device paired before there were keys and one whose storage was cleared while away going on without pairing, a program on the computer not passing for such a device, removal, and the devices file holding nothing to sign in with.
- `src/lib/deviceSignIn.test.ts`: the browser's side, with and without WebCrypto.
- `private_address.rs` (all builds, with a fake runner; no test starts the real tool): the tool missing, signed out or stopped, an account without https certificates, eight kinds of unexpected output, set-up on 443 and removal, an existing entry never replaced or removed, both ports taken, an address set up by hand recognised, refusals passed on in the tool's words, a request accepted without effect, a port that something may still lead to never given up, an address that cannot move put back, one taken away with access and the same when it returns, when the home network stays closed and when it opens again, the exact list of commands ever built, and the state JSON.
- `web_access.rs` (all builds): start, serve and stop with the port closed afterwards, double start and double stop, a taken port moving to the next free one unless devices look for it, a port taken beforehand being the one served on, no other program getting the port on one address (Linux; on Windows only when [asked for](../TECHNICAL-GUIDE.md#verification)), no free port failing with a plain reason and recovering, an open stream ended by stopping, a request held back until after stopping refused, commands still waiting for their turn dropped before the status says `off`, one that finishes in time left to finish, and the status JSON.
- `web_connections.rs` (all builds): the oldest stranger making room per address and overall, a paired connection never doing so until its device is removed, an unfinished head, an unused connection and a silent body given up while a slow answer and a stream go on, and a paired browser getting in past a peer that holds connections open.
- `config.rs`: `webAccess` absent in an older file, its round trip, and malformed values loading as off.
- `workspace_settings.rs`: a host edit told apart by whether it touches the restart command or the Hermes folder, checked and saved under one lock, and a change that changes nothing writing nothing.
- `lib.rs` (without the `desktop` feature): commands that replace the configuration never undoing what another part of Iris, or another process, saved meanwhile.
- `web_server.rs`: both host-saving commands checking that in every build (all builds), and over HTTP such an edit refused with the config file untouched while other edits are saved (without the `desktop` feature); the looked-up frontend (index fallback, cache headers, unsafe paths never reaching the lookup) and the access commands missing from the dispatcher's source, the clipboard and screen commands only in its desktop-only group, and every answer of the frontend forbidding to be framed (all builds); an update and a gateway restart refused to a browser that is not paired, and a cut-off upload leaving no file (without the `desktop` feature); the same commands answering 404 over HTTP with the config file untouched, and the real routes answering a paired device only when pairing is on (without the `desktop` feature); `static_cache_control` (all builds); `health_and_bootstrap_work_over_http` starts the router on a loopback port and checks `/api/health`, `get_app_bootstrap` and the 404 for an unknown command, but only without the `desktop` feature, so the default `cargo test` skips it.
- `gateway.rs`: a scripted local gateway covers the session, run, control and SSE paths, including `Last-Event-ID` replay and profile prefixes.
- `session_link/tests.rs`: a scripted gateway on a loopback WebSocket covers the session connection (see its section).
- `secrets.rs`: the memory and file stores, and `env:` references.
- `plugins/iris-gateway-bridge/tests/test_bridge.py`: session field enrichment, `cwd` persistence by handler name and by route table, blank `cwd` ignored, async or unusable store getters skipped. One test file per route module covers that module's routes.

## Known gaps

- `iris-web` with `--no-pairing` has no authentication (see [Security notes](#security-notes)).
- Without a [private address](#a-private-address), the desktop app's web access speaks plain HTTP and is tied to the computer's current network address: see what the [threat model](#threat-model) leaves open.
- While a private address is in use, the port cannot be changed when the provider refuses to move the address: the port stays, and `set_web_access` fails with the provider's own words.
- `iris-web` has no command to list or remove paired devices.
- One browser that uses two servers with the same configuration folder on one computer has one device cookie for both; it may have to pair once more at the second.
- Files looked up from the embedded frontend are sent whole on every request without `ETag` or `Last-Modified`; only `/assets/*` is cached by the browser.
- `approvals.py` serves its routes without a check when the gateway adapter lacks `_check_auth`; do not rely on this fallback for access control. Its tests cover a denied check but not a missing one.
- `SseParser` decodes each network chunk with `from_utf8_lossy`, so a multi-byte character split across two chunks becomes `U+FFFD` in streamed text.
- A browser client that lags more than 256 events (fewer when they are large) loses them without being told; only a stream drop triggers recovery.
- `dispatch_command` duplicates the desktop command list by hand; nothing checks that the two stay in step.
- The session connection is opened by running the `hermes` command, so it exists only for gateways on the computer Iris runs on; remote gateways keep the HTTP API and its rule that the client owns every next turn.
- The `cors` feature of `tower-http` is enabled but unused.
- `secrets.json` is plain text and, on Windows, readable by anything that can read the config folder.
