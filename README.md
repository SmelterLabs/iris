# Iris

Keep conversations with several [Hermes Agent](https://hermes-agent.nousresearch.com/docs) gateways in one workspace. Pick an agent and a project, send a file, then follow the reply and its tool calls. Switch chats without losing sight of approvals waiting elsewhere. Open a referenced file or inspect changes beside the conversation. On Windows, the [Browser tab](USER-GUIDE.md#browser) keeps sites signed in and lets you add your own extensions.

![Example Iris desktop workspace](docs/images/iris-hero.png)

Iris is a client, not a bundled model or agent server. Your gateways run the agents, tools and scheduled jobs. The desktop app uses the system webview. A separate `iris-web` server can serve the same interface to a browser, with [some differences](USER-GUIDE.md#using-iris-on-the-web).

## Start here

1. Have a running Hermes HTTP API, its base address and, if required, its access token. A model must be available on the gateway to get a reply.
2. On Windows, download the x64 setup executable from [Releases](https://github.com/SmelterLabs/iris/releases) and run it. Using a browser instead? Open the private address supplied by your Iris server operator.
3. In **Settings → Hosts & gateways**, edit **Local Gateway** or add a host. Test the connection and save it. In **Agents & projects**, check that an agent points at that host and the right profile.
4. Choose **Sessions → + New**, check the agent and folder, and send a message. See [First conversation](USER-GUIDE.md#first-conversation) for the full setup.

The guides describe this branch. A tagged installer can have fewer features; use the documentation at its tag for an exact match. In particular, the workspace rail and web server are newer than the 0.2.0 release.

## Build from source

With the [desktop prerequisites](TECHNICAL-GUIDE.md#build-and-run) installed, run from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run tauri dev
```

For an installable build, a web-only server or an isolated test instance, see the [technical guide](TECHNICAL-GUIDE.md). To enable capabilities such as remote folder browsing, see the optional [gateway bridge](plugins/iris-gateway-bridge/README.md).

[User guide](USER-GUIDE.md) · [Feature map](FEATURE-MAP.md) · [Technical guide](TECHNICAL-GUIDE.md) · [Changelog](CHANGELOG.md)
