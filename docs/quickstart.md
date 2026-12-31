# Iris Quickstart

Get from download to your first conversation in five minutes. For the full reference on every feature, see the [User Guide](../USER-GUIDE.md).

## Before you start

- **Platform:** Published desktop installers currently target **Windows (x64)**. You can open your desktop Iris from any phone, tablet, or browser via **Phone & web**, or run the headless `iris-web` server on Linux/macOS/Windows built from source.
- **Hermes Agent:** Iris is a client, not a bundled agent or model server. Have [Hermes Agent](https://hermes-agent.nousresearch.com/docs) installed and running locally or on a remote machine, with at least one model provider configured.

## 1. Install Iris

1. Download **Iris_\<version\>_x64-setup.exe** from [GitHub Releases](https://github.com/SmelterLabs/iris/releases/latest) and run it.
2. Launch **Iris**. A fresh installation starts with **Local Gateway** and a **Primary** agent already configured.

## 2. Connect a gateway

### Option A: Hermes on this computer (recommended)

1. Make sure your local Hermes gateway is running (`hermes gateway status` or `hermes gateway start`).
2. Iris connects automatically over Hermes's **Native gateway connection** — no gateway key or `:8642` HTTP API setup is required.
3. Check **Settings → Gateways** (`Ctrl+,`) if the top bar shows offline. If you run an older Hermes release without native ticket support, open **Local Gateway → Edit → Advanced → Connection mode** and select **HTTP API — older mode (:8642)**, then enter its gateway key.

### Option B: Remote Hermes gateway

1. Get the remote gateway's HTTPS base address (without `/p/<profile>`) and gateway key from the machine or its operator.
2. Open **Settings → Gateways → Add gateway**, enter the **Name**, **Gateway address**, and **Gateway key**, and click **Test connection** followed by **Add gateway**.
3. Open **Settings → Agents → Add agent**, pick the gateway, enter the **Hermes profile** name (leave blank for the root profile), and click **Add agent**.
4. *(Optional, recommended for remote file browsing, diffs, account pools, and gateway-wide approvals)* Install the companion [`iris-gateway-bridge`](../plugins/iris-gateway-bridge/README.md) plugin on the remote gateway using `iris-gateway-bridge.tar.gz` from [Releases](https://github.com/SmelterLabs/iris/releases/latest), then run `hermes plugins enable iris-gateway-bridge && hermes gateway restart`.

## 3. Start your first conversation

1. Close Settings (`Esc`) and click **+ New** (`Ctrl+N`).
2. Pick your **Agent**, optional **Project** folder, and **Model**, then send a message.
3. Use the right-hand workspace rail (`Ctrl+\` to split) to inspect **Files**, **Changes**, **Artifacts**, **Terminal**, and **Agents** beside the chat.
4. Press `Ctrl+Shift+A` anytime to jump straight to any waiting tool approval or agent question across all your gateways.

## 4. Open Iris on your phone or tablet (optional)

1. On your Windows desktop, open **Settings → Phone & web** and turn it on.
2. Click **Set up private address** (recommended if Tailscale is installed) or use your home Wi-Fi address.
3. Click **Pair a device**, scan the QR code or enter the six-digit code on your phone, and add the page to your Home Screen.

## Need help?

- **Gateway offline or refused:** Check **Settings → Gateways** for the exact status and error details.
- **Reporting a bug:** Open **Settings → Updates & about → Copy diagnostics** to copy a secret-free summary (version, platform, connection modes, and recent log lines — no URLs, keys, or paths) and paste it into a [GitHub issue](https://github.com/SmelterLabs/iris/issues/new/choose).
