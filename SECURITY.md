# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch and shipped in the next tagged release on [GitHub Releases](https://github.com/SmelterLabs/iris/releases). Please stay on the latest Stable release.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report them privately using [GitHub Security Advisories](https://github.com/SmelterLabs/iris/security/advisories/new) on this repository. Include:

- A clear description of the issue and affected component (desktop app, `iris-web`, or `iris-gateway-bridge`).
- Steps to reproduce or a minimal proof of concept.
- The Iris version, OS, and Hermes version (you can use **Settings → Updates & about → Copy diagnostics** — it omits gateway URLs, keys, and file paths).

## Security Architecture Notes

- Gateway bearer tokens are stored in your OS credential store (Windows Credential Manager, macOS Keychain, or Linux Secret Service) in desktop Iris and injected only by Rust; tokens are never exposed to the frontend webview or `localStorage`.
- Paired browsers and phones authenticate with device-bound keys and cannot invoke desktop-only local commands (such as the local Terminal).
- Previewing, diffing, listing, and downloading workspace files enforces a strict sensitive-file blocklist (`.env`, SSH/cloud keys, credential stores, `.git`, and network shares) in both Rust and the companion bridge plugin.
- In-app Windows installer updates verify the downloaded binary's SHA-256 digest against the GitHub Release metadata before launching.
