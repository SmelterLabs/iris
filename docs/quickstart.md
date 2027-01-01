# Iris Quickstart

Get from download to your first conversation in five minutes. For the full reference on every feature, see the [User Guide](../USER-GUIDE.md).

## Before you start

- **Platform:** Windows (x64), or the beta for **Mac** (Apple Silicon, macOS 13.3 or later) and **Linux** (x64, Ubuntu 24.04 or Debian 13 and later). You can open your desktop Iris from any phone, tablet, or browser via **Phone & web**, or run the headless `iris-web` server on Linux/macOS/Windows built from source.
- **Hermes Agent:** Iris is a client, not a bundled agent or model server. Have [Hermes Agent](https://hermes-agent.nousresearch.com/docs) installed and running locally or on a remote machine, with at least one model provider configured.

## 1. Install Iris

Download the file for your computer from [GitHub Releases](https://github.com/SmelterLabs/iris/releases/latest). Iris is not registered with Microsoft or Apple, so Windows and macOS ask you to confirm the first start.

**Windows** — `Iris_<version>_x64-setup.exe`

1. Run it. If Windows shows **Windows protected your PC**, choose **More info**, then **Run anyway**.

**Mac (beta)** — `Iris_<version>_aarch64.dmg`

1. Open the `.dmg` and drag **Iris** to **Applications**.
2. Open Iris. macOS says it could not verify it: choose **Done**, not **Move to Trash**.
3. Open **System Settings → Privacy & Security**, scroll down to **Security**, choose **Open Anyway** and enter your password. You do this once per download.

**Linux (beta)** — one of two files

- `Iris_<version>_amd64.deb`: install it with `sudo apt install ./Iris_<version>_amd64.deb`.
- `Iris_<version>_amd64.AppImage`: make it executable (`chmod +x`) and run it.

A fresh installation starts with **Local Gateway** and a **Primary** agent already configured.

## 2. Connect a gateway

### Option A: Hermes on this computer (recommended)

1. Make sure your local Hermes gateway is running (`hermes gateway status` or `hermes gateway start`).
2. Iris connects automatically over Hermes's **Native gateway connection** — no gateway key or `:8642` HTTP API setup is required.
3. Check **Settings → Gateways** (`Ctrl+,`) if the top bar shows offline. If you run an older Hermes release without native ticket support, open **Local Gateway → Edit → Advanced → Connection mode** and select **HTTP API — older mode (:8642)**, then enter its gateway key.

### Option B: Remote Hermes gateway

1. Open **Settings → Gateways → Add gateway** and enter a **Name** and the **Gateway address** (without `/p/<profile>`).
2. Choose the **Connection mode**:
   - **Native gateway connection (HTTPS) — recommended:** for a current Hermes with `webapp.enabled: true`, at an `https://` address. Enter the **Session token** from `~/.hermes/webapp/session-token` on that machine.
   - **HTTP API — older mode (:8642):** for a gateway that runs only the older API. Enter its **Gateway key**.
3. Click **Test connection**, then **Add gateway**. Iris offers **Use default profile** to add its agent in one click, or **Add named profile**.
4. *(Optional, recommended for remote file browsing, diffs, account pools, and gateway-wide approvals)* Install the companion [`iris-gateway-bridge`](../plugins/iris-gateway-bridge/README.md) plugin on the remote gateway. The gateway's card under **Settings → Gateways** shows the command.

## 3. Start your first conversation

1. Close Settings (`Esc`) and click **+ New** (`Ctrl+N`).
2. Pick your **Agent**, optional **Project** folder, and **Model**, then send a message.
3. Use the right-hand workspace rail (`Ctrl+\` to split) to inspect **Files**, **Changes**, **Artifacts**, **Terminal**, and **Agents** beside the chat.
4. Press `Ctrl+Shift+A` anytime to jump straight to any waiting tool approval or agent question across all your gateways.

## 4. Open Iris on your phone or tablet (optional)

1. On your computer, open **Settings → Phone & web** and turn it on.
2. Click **Set up private address** (recommended if Tailscale is installed) or use your home Wi-Fi address.
3. Click **Pair a device**, scan the QR code or enter the six-digit code on your phone, and add the page to your Home Screen.

## Need help?

- **Gateway offline or refused:** Check **Settings → Gateways** for the exact status and error details.
- **Reporting a bug:** Open **Settings → Updates & about → Copy diagnostics** to copy a secret-free summary (version, platform, connection modes, and recent log lines — no URLs, keys, or paths) and paste it into a [GitHub issue](https://github.com/SmelterLabs/iris/issues/new/choose).
