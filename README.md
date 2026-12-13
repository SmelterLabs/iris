# Iris

A fast, low-memory native desktop workspace for operating one or more [Hermes Agent](https://hermes-agent.nousresearch.com/docs) gateways from one window. Pick an agent, project, model, and reasoning effort level; send files or screenshots; follow live tool calls and approvals across every host; and open artifacts, files, git diffs, terminals, or an isolated [Browser tab](USER-GUIDE.md#browser) (with extensions and sign-in import on Windows) right beside the chat.

![Example Iris desktop workspace](docs/images/iris-hero.png)

For gateways running on your own computer, Iris connects directly over Hermes's native gateway connection — sharing one multiplexed socket across all local agents with live push updates, automatic continuation when background sub-agents finish, and zero `:8642` HTTP API required. Remote hosts and local gateways set to **HTTP API — older mode** use HTTP/SSE. Desktop Iris stores saved gateway tokens in the OS credential manager. `iris-web` uses an unencrypted file beside its configuration; both support environment references. Keep the [web server](TECHNICAL-GUIDE.md#web-server) private and require authentication in front of it.

Iris is a client, not a bundled model or agent server. Your gateways run the agents, tools, and scheduled jobs. The desktop app uses your system webview (Tauri 2 + Svelte 5), and a companion `iris-web` server can serve the same interface to a phone, tablet, or browser with [a few desktop-only differences](USER-GUIDE.md#using-iris-on-the-web).

## Start here

1. Have a running local [Hermes Agent](https://hermes-agent.nousresearch.com/docs) gateway (native connection works out of the box), or a remote Hermes gateway's base address and access token. A model must be available on the gateway to get a reply.
2. On Windows, download **Iris_0.3.1_x64-setup.exe** from [Releases](https://github.com/SmelterLabs/iris/releases) and run it — or click **Update available** inside an existing Iris install. Using a browser instead? Open the private address supplied by your `iris-web` server.
3. In **Settings → Hosts & gateways**, check the native status on **Local Gateway**, or add a remote host, test its HTTP connection and save it. In **Agents & projects**, verify your agents and project folders.
4. Choose **Sessions → + New**, pick the agent, folder, model, and effort level, and send a message. See [First conversation](USER-GUIDE.md#first-conversation) for the full setup.

The guides describe this branch; use the documentation at a release tag for an exact match to an older installer.

## Build from source

With the [desktop prerequisites](TECHNICAL-GUIDE.md#build-and-run) installed, run from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run tauri dev
```

For an installable build, a web-only server, or an isolated test instance, see the [technical guide](TECHNICAL-GUIDE.md). For remote folder browsing, account pool switching, and bridge-assisted capabilities, see the optional [gateway bridge](plugins/iris-gateway-bridge/README.md).

[User guide](USER-GUIDE.md) · [Feature map](FEATURE-MAP.md) · [Technical guide](TECHNICAL-GUIDE.md) · [Changelog](CHANGELOG.md)
