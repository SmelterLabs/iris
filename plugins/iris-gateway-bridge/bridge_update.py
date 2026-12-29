"""Self-update routes, archive verification, and detached restart worker for ``iris-gateway-bridge``.

Security contract:
- Iris never sends code, URLs, paths, commands, or commit IDs to a gateway.
- Callers may specify ONLY ``channel`` (``"stable"`` or ``"main"``) and optional
  ``interrupt`` (boolean, default ``false``). Every other key is refused (HTTP 400).
- ``stable`` downloads ``iris-gateway-bridge.tar.gz`` and ``iris-gateway-bridge.tar.gz.sha256``
  from the latest release of the hardcoded official GitHub repository over HTTPS and verifies
  the SHA-256 digest in constant time (plus GitHub's asset digest when present).
- ``main`` queries the official ``branches/main`` commit SHA over HTTPS, downloads the official
  ``refs/heads/main`` tarball from ``codeload.github.com``, and verifies the PAX ``comment``
  commit SHA matches ``branches/main``.
- Refuses version downgrades, symlinks, hardlinks, device/FIFO entries, absolute paths, ``..``,
  unexpected filenames, oversize files, and Python syntax errors before touching any file.
- Writes ONLY inside each target plugin's own ``iris-gateway-bridge`` folder (root home and
  named profiles that already have the plugin and have not disabled it). Never touches
  ``config.yaml``.
- Runs the swap, gateway restart, health verification, and automatic rollback in a detached
  worker process that outlives the gateway restart and Iris closing.
"""

from __future__ import annotations

import asyncio
import functools
import hashlib
import hmac
import importlib.util
import io
import json
import logging
import os
import re
import shutil
import ssl
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

OFFICIAL_GITHUB_REPO = "SmelterLabs/iris"
OFFICIAL_API_BASE = f"https://api.github.com/repos/{OFFICIAL_GITHUB_REPO}"
OFFICIAL_MAIN_TARBALL_URL = f"https://codeload.github.com/{OFFICIAL_GITHUB_REPO}/tar.gz/refs/heads/main"
ALLOWED_DOWNLOAD_HOSTS = frozenset(
    {
        "api.github.com",
        "github.com",
        "codeload.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    }
)
ALLOWED_CHANNELS = frozenset({"stable", "main"})
ALLOWED_START_KEYS = frozenset({"channel", "interrupt"})

ARCHIVE_ASSET_NAME = "iris-gateway-bridge.tar.gz"
CHECKSUM_ASSET_NAME = f"{ARCHIVE_ASSET_NAME}.sha256"

MAX_API_JSON_BYTES = 1 * 1024 * 1024
MAX_CHECKSUM_BYTES = 4096
MAX_STABLE_ARCHIVE_BYTES = 5 * 1024 * 1024
MAX_MAIN_ARCHIVE_BYTES = 25 * 1024 * 1024
MAX_FILE_BYTES = 1 * 1024 * 1024
MAX_TOTAL_EXTRACTED_BYTES = 10 * 1024 * 1024
MAX_FILE_COUNT = 100
MAX_REDIRECTS = 5
DOWNLOAD_TIMEOUT_SECS = 30.0

ALLOWED_PY_NAME_RE = re.compile(r"^[A-Za-z0-9_]+\.py$")
ALLOWED_STATIC_FILES = frozenset({"plugin.yaml", "README.md"})
REQUIRED_PLUGIN_FILES = frozenset({"plugin.yaml", "__init__.py", "bridge_info.py", "bridge_update.py"})
HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
HEX40_RE = re.compile(r"^[0-9a-fA-F]{40}$")

PLUGIN_NAME = "iris-gateway-bridge"
STATE_DIR_NAME = ".iris-update"
STATE_FILE_NAME = "state.json"
STAGING_DIR_NAME = "staging"
BACKUP_DIR_NAME = "backup"
INTERRUPT_FLAG_NAME = "interrupt"
LOCK_FILE_NAME = "lock"

ROUTE_PREFIX = "/api/iris/bridge/update"
RESTART_REFUSAL_MARKER = "Refusing to restart the gateway:"
IDLE_RETRY_SECS = 5.0
IDLE_WAIT_MAX_SECS = 30 * 60.0
HEALTH_VERIFY_TIMEOUT_SECS = 90.0
HEALTH_POLL_INTERVAL_SECS = 1.0
RESTORE_VERIFY_TIMEOUT_SECS = 30.0
RESTART_COMMAND_TIMEOUT_SECS = 120.0

ACTIVE_STATUSES = frozenset({"queued", "waiting_for_idle", "restarting", "verifying", "restoring"})
PLUGIN_DIR = Path(__file__).resolve().parent


def _load_bridge_info() -> Any:
    try:
        from . import bridge_info

        return bridge_info
    except ImportError:
        path = Path(__file__).resolve().parent / "bridge_info.py"
        spec = importlib.util.spec_from_file_location("_iris_bridge_info_for_update", path)
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod


_BRIDGE_INFO = _load_bridge_info()


class UpdateError(Exception):
    """Structured refusal or operational failure surfaced in plain words."""

    def __init__(self, code: str, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


@dataclass(frozen=True)
class VerifiedPackage:
    channel: str
    version: str
    fingerprint: str
    files: dict[str, bytes]
    source_ref: str


# ---------------------------------------------------------------------------
# Version & request validation
# ---------------------------------------------------------------------------


def parse_semver(raw: Optional[str]) -> Optional[tuple[int, int, int]]:
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if trimmed.startswith(("v", "V")):
        trimmed = trimmed[1:]
    core = trimmed.split("-", 1)[0].split("+", 1)[0].strip()
    parts = core.split(".")
    if len(parts) != 3:
        return None
    try:
        return (int(parts[0]), int(parts[1]), int(parts[2]))
    except ValueError:
        return None


def parse_start_request(payload: Any) -> tuple[str, bool]:
    """Validate start-update params: allow ONLY ``channel`` and optional bool ``interrupt``."""
    if not isinstance(payload, dict):
        raise UpdateError("invalid_params", "Expected a JSON object with 'channel'.", 400)
    extra = sorted(str(k) for k in payload.keys() if k not in ALLOWED_START_KEYS)
    if extra:
        raise UpdateError(
            "unexpected_params",
            f"Refusing request with unexpected parameter(s): {', '.join(extra)}. Only 'channel' and 'interrupt' are allowed.",
            400,
        )
    raw_channel = payload.get("channel")
    if not isinstance(raw_channel, str):
        raise UpdateError("invalid_channel", "Channel must be 'stable' or 'main'.", 400)
    channel = raw_channel.strip().lower()
    if channel not in ALLOWED_CHANNELS:
        raise UpdateError("invalid_channel", "Channel must be 'stable' or 'main'.", 400)
    raw_interrupt = payload.get("interrupt", False)
    if not isinstance(raw_interrupt, bool):
        raise UpdateError("invalid_params", "'interrupt' must be a boolean.", 400)
    return channel, raw_interrupt


def parse_live_session_refusal(output: str) -> Optional[int]:
    """Extract the live-session count from ``hermes gateway restart`` refusal output."""
    for line in output.splitlines():
        idx = line.find(RESTART_REFUSAL_MARKER)
        if idx >= 0:
            rest = line[idx + len(RESTART_REFUSAL_MARKER) :].strip()
            first = rest.split()[0] if rest.split() else ""
            try:
                return max(1, int(first))
            except ValueError:
                return 1
    return None


def live_session_phrase(count: int) -> str:
    return "1 running chat" if count == 1 else f"{count} running chats"


# ---------------------------------------------------------------------------
# Strict HTTPS fetching (official GitHub hosts only, verified TLS & redirects)
# ---------------------------------------------------------------------------


def validate_official_url(url: str) -> str:
    """Allow ONLY HTTPS URLs on official GitHub download/API hosts without credentials."""
    if not isinstance(url, str) or not url.strip():
        raise UpdateError("unsafe_url", "Download URL is empty.", 400)
    parsed = urllib.parse.urlsplit(url.strip())
    if parsed.scheme.lower() != "https":
        raise UpdateError("unsafe_url", f"Refusing non-HTTPS download URL ({parsed.scheme or 'missing scheme'}).", 400)
    if parsed.username or parsed.password:
        raise UpdateError("unsafe_url", "Refusing download URL with embedded credentials.", 400)
    host = (parsed.hostname or "").rstrip(".").lower()
    if host not in ALLOWED_DOWNLOAD_HOSTS:
        raise UpdateError("unsafe_url", f"Refusing download from non-official host '{host}'.", 400)
    return url.strip()


class _StrictOfficialRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self) -> None:
        super().__init__()
        self._count = 0

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self._count += 1
        if self._count > MAX_REDIRECTS:
            raise UpdateError("too_many_redirects", "Too many redirects while fetching update.", 502)
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        validate_official_url(resolved)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


def fetch_official_bytes(url: str, max_bytes: int, timeout: float = DOWNLOAD_TIMEOUT_SECS) -> bytes:
    """Download up to ``max_bytes`` over verified HTTPS from an official GitHub host."""
    checked = validate_official_url(url)
    ctx = ssl.create_default_context()
    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=ctx),
        _StrictOfficialRedirectHandler(),
    )
    req = urllib.request.Request(
        checked,
        headers={
            "User-Agent": "iris-gateway-bridge-updater/1",
            "Accept": "application/vnd.github+json, application/octet-stream, */*",
        },
        method="GET",
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            final_url = resp.geturl()
            if final_url:
                validate_official_url(final_url)
            chunks: list[bytes] = []
            total = 0
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise UpdateError(
                        "download_too_large",
                        f"Downloaded file exceeded the {max_bytes // (1024 * 1024)} MB safety limit.",
                        502,
                    )
                chunks.append(chunk)
            return b"".join(chunks)
    except UpdateError:
        raise
    except urllib.error.HTTPError as exc:
        raise UpdateError(
            "download_failed",
            f"Official GitHub source answered HTTP {exc.code} while fetching the bridge plugin update.",
            502,
        ) from exc
    except Exception as exc:
        raise UpdateError(
            "download_failed",
            f"Could not reach GitHub over HTTPS to fetch the bridge plugin update: {exc}",
            502,
        ) from exc


def parse_sha256_checksum(text: str, expected_filename: str = ARCHIVE_ASSET_NAME) -> str:
    """Extract and validate a 64-hex SHA-256 digest from a ``.sha256`` checksum file."""
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if not parts:
            continue
        digest = parts[0].lower()
        if not HEX64_RE.match(digest):
            continue
        if len(parts) >= 2:
            name = parts[-1].lstrip("*").strip()
            if name != expected_filename:
                continue
        return digest
    raise UpdateError("invalid_checksum", "Release checksum file did not contain a valid SHA-256 digest.", 502)


# ---------------------------------------------------------------------------
# Strict archive validation & extraction
# ---------------------------------------------------------------------------


def _assert_safe_member_name(name: str) -> list[str]:
    if not name or "\x00" in name:
        raise UpdateError("unsafe_archive", "Refusing archive with empty or NUL-containing path.", 400)
    if name.startswith(("/", "\\")):
        raise UpdateError("unsafe_archive", f"Refusing archive with absolute path: {name}", 400)
    if "\\" in name:
        raise UpdateError("unsafe_archive", f"Refusing archive with backslash path: {name}", 400)
    if len(name) >= 2 and name[1] == ":" and name[0].isalpha():
        raise UpdateError("unsafe_archive", f"Refusing archive with drive-prefixed path: {name}", 400)
    parts = [p for p in name.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise UpdateError("unsafe_archive", f"Refusing archive with parent-directory traversal: {name}", 400)
    return parts


def _is_allowed_plugin_filename(filename: str) -> bool:
    if filename in ALLOWED_STATIC_FILES:
        return True
    return bool(ALLOWED_PY_NAME_RE.match(filename))


def _fingerprint_from_file_map(files: dict[str, bytes]) -> str:
    py_names = sorted(n for n in files if not n.startswith(".") and n.endswith(".py"))
    hasher = hashlib.sha256()
    for name in py_names:
        raw = files[name]
        norm = raw.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        hasher.update(name.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(str(len(norm)).encode("ascii"))
        hasher.update(b"\x00")
        hasher.update(norm)
        hasher.update(b"\x00")
    return hasher.hexdigest()


def _parse_version_from_yaml_bytes(raw: bytes) -> Optional[str]:
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    for raw_line in text.splitlines():
        if not raw_line or raw_line[0].isspace():
            continue
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("version:"):
            value = line[len("version:") :].split("#", 1)[0].strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1].strip()
            return value or None
    return None


def extract_and_verify_archive(
    archive_bytes: bytes,
    *,
    channel: str,
    expected_sha256: Optional[str] = None,
    expected_main_sha: Optional[str] = None,
    source_ref: str = "",
) -> VerifiedPackage:
    """Verify checksum/commit, reject any unsafe archive entry, syntax-check code, and return files."""
    if expected_sha256 is not None:
        actual = hashlib.sha256(archive_bytes).hexdigest()
        if not hmac.compare_digest(actual.lower(), expected_sha256.lower()):
            raise UpdateError(
                "checksum_mismatch",
                "Downloaded bridge plugin archive failed SHA-256 verification.",
                502,
            )

    try:
        tar = tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:gz")
    except Exception as exc:
        raise UpdateError("invalid_archive", f"Downloaded archive is not a valid .tar.gz file: {exc}", 502) from exc

    files: dict[str, bytes] = {}
    total_bytes = 0

    with tar:
        if channel == "main" and expected_main_sha:
            pax_comment = str(tar.pax_headers.get("comment") or "").strip().lower()
            if not pax_comment or not hmac.compare_digest(pax_comment, expected_main_sha.lower()):
                raise UpdateError(
                    "commit_mismatch",
                    "Downloaded main archive did not match the official main branch commit.",
                    502,
                )

        members = tar.getmembers()
        if not members:
            raise UpdateError("invalid_archive", "Downloaded archive is empty.", 502)

        main_root: Optional[str] = None
        for member in members:
            parts = _assert_safe_member_name(member.name)

            if channel == "stable":
                if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                    raise UpdateError("unsafe_archive", f"Refusing link or special entry in archive: {member.name}", 400)
                if not parts:
                    continue
                if member.isdir():
                    if len(parts) == 1 and parts[0] == PLUGIN_NAME:
                        continue
                    raise UpdateError("unsafe_archive", f"Refusing unexpected directory in plugin archive: {member.name}", 400)
                if not member.isfile():
                    raise UpdateError("unsafe_archive", f"Refusing non-regular entry in plugin archive: {member.name}", 400)
                if len(parts) == 2 and parts[0] == PLUGIN_NAME:
                    filename = parts[1]
                elif len(parts) == 1:
                    filename = parts[0]
                else:
                    raise UpdateError("unsafe_archive", f"Refusing nested file in plugin archive: {member.name}", 400)
            else:
                if not parts:
                    continue
                if main_root is None:
                    main_root = parts[0]
                elif parts[0] != main_root:
                    raise UpdateError("unsafe_archive", "Refusing archive with multiple root directories.", 400)
                # Inspect only entries under <root>/plugins/iris-gateway-bridge/
                if len(parts) < 3 or parts[1] != "plugins" or parts[2] != PLUGIN_NAME:
                    continue
                subparts = parts[3:]
                if not subparts:
                    if member.isdir():
                        continue
                    raise UpdateError("unsafe_archive", f"Refusing non-directory plugin root: {member.name}", 400)
                if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                    raise UpdateError("unsafe_archive", f"Refusing link or special entry in plugin directory: {member.name}", 400)
                if subparts[0] == "tests":
                    continue
                if member.isdir():
                    raise UpdateError("unsafe_archive", f"Refusing unexpected subdirectory in plugin directory: {member.name}", 400)
                if not member.isfile() or len(subparts) != 1:
                    raise UpdateError("unsafe_archive", f"Refusing nested or non-regular entry in plugin directory: {member.name}", 400)
                filename = subparts[0]

            if not _is_allowed_plugin_filename(filename):
                raise UpdateError("unsafe_archive", f"Refusing unexpected file in plugin archive: {filename}", 400)
            if filename in files:
                raise UpdateError("unsafe_archive", f"Refusing duplicate file in plugin archive: {filename}", 400)
            if len(files) >= MAX_FILE_COUNT:
                raise UpdateError("unsafe_archive", "Refusing archive with too many files.", 400)
            if member.size < 0 or member.size > MAX_FILE_BYTES:
                raise UpdateError("unsafe_archive", f"Refusing oversize file '{filename}' in plugin archive.", 400)
            extracted = tar.extractfile(member)
            if extracted is None:
                raise UpdateError("invalid_archive", f"Could not read '{filename}' from archive.", 502)
            content = extracted.read(MAX_FILE_BYTES + 1)
            if len(content) > MAX_FILE_BYTES:
                raise UpdateError("unsafe_archive", f"Refusing oversize file '{filename}' in plugin archive.", 400)
            total_bytes += len(content)
            if total_bytes > MAX_TOTAL_EXTRACTED_BYTES:
                raise UpdateError("unsafe_archive", "Refusing plugin archive exceeding total extracted size limit.", 400)
            files[filename] = content

    missing = sorted(REQUIRED_PLUGIN_FILES - set(files.keys()))
    if missing:
        raise UpdateError(
            "invalid_archive",
            f"Plugin archive is missing required file(s): {', '.join(missing)}.",
            502,
        )

    # Syntax-check every Python module before writing anything to disk.
    for filename, raw in files.items():
        if not filename.endswith(".py"):
            continue
        try:
            source = raw.decode("utf-8")
            compile(source, filename, "exec")
        except (UnicodeDecodeError, SyntaxError) as exc:
            raise UpdateError(
                "invalid_plugin_code",
                f"Downloaded plugin file '{filename}' failed syntax verification: {exc}",
                502,
            ) from exc

    version = _parse_version_from_yaml_bytes(files["plugin.yaml"])
    if not version or parse_semver(version) is None:
        raise UpdateError("invalid_archive", "Downloaded plugin.yaml has no valid semantic version.", 502)

    fingerprint = _fingerprint_from_file_map(files)
    return VerifiedPackage(
        channel=channel,
        version=version,
        fingerprint=fingerprint,
        files=files,
        source_ref=source_ref,
    )


def download_verified_package(
    channel: str,
    *,
    fetcher: Callable[[str, int], bytes] = fetch_official_bytes,
) -> VerifiedPackage:
    """Fetch and cryptographically verify the official bridge plugin package for ``channel``."""
    if channel == "stable":
        release_raw = fetcher(f"{OFFICIAL_API_BASE}/releases/latest", MAX_API_JSON_BYTES)
        try:
            release = json.loads(release_raw.decode("utf-8"))
        except Exception as exc:
            raise UpdateError("download_failed", f"Could not read GitHub release metadata: {exc}", 502) from exc
        if not isinstance(release, dict):
            raise UpdateError("download_failed", "Unexpected GitHub release metadata.", 502)
        assets = release.get("assets")
        if not isinstance(assets, list):
            assets = []
        archive_asset = next(
            (a for a in assets if isinstance(a, dict) and a.get("name") == ARCHIVE_ASSET_NAME),
            None,
        )
        checksum_asset = next(
            (a for a in assets if isinstance(a, dict) and a.get("name") == CHECKSUM_ASSET_NAME),
            None,
        )
        if archive_asset is None or checksum_asset is None:
            raise UpdateError(
                "release_asset_missing",
                "The latest published release does not include a verified iris-gateway-bridge archive and checksum yet. Update the plugin manually.",
                409,
            )
        archive_url = validate_official_url(str(archive_asset.get("browser_download_url") or ""))
        checksum_url = validate_official_url(str(checksum_asset.get("browser_download_url") or ""))

        checksum_bytes = fetcher(checksum_url, MAX_CHECKSUM_BYTES)
        expected_sha256 = parse_sha256_checksum(
            checksum_bytes.decode("utf-8", errors="replace"), ARCHIVE_ASSET_NAME
        )

        # Also cross-check GitHub's own immutable asset digest when present.
        gh_digest = archive_asset.get("digest")
        if isinstance(gh_digest, str) and gh_digest.lower().startswith("sha256:"):
            gh_hex = gh_digest.split(":", 1)[1].strip().lower()
            if not HEX64_RE.match(gh_hex) or not hmac.compare_digest(gh_hex, expected_sha256):
                raise UpdateError(
                    "checksum_mismatch",
                    "Release checksum file disagrees with GitHub's asset digest.",
                    502,
                )

        archive_bytes = fetcher(archive_url, MAX_STABLE_ARCHIVE_BYTES)
        tag = str(release.get("tag_name") or "").strip()
        return extract_and_verify_archive(
            archive_bytes,
            channel="stable",
            expected_sha256=expected_sha256,
            source_ref=tag or "latest",
        )

    if channel == "main":
        branch_raw = fetcher(f"{OFFICIAL_API_BASE}/branches/main", MAX_API_JSON_BYTES)
        try:
            branch = json.loads(branch_raw.decode("utf-8"))
        except Exception as exc:
            raise UpdateError("download_failed", f"Could not read GitHub main branch metadata: {exc}", 502) from exc
        commit = branch.get("commit") if isinstance(branch, dict) else None
        sha = str(commit.get("sha") or "").strip().lower() if isinstance(commit, dict) else ""
        if not HEX40_RE.match(sha):
            raise UpdateError("download_failed", "Official main branch metadata did not include a valid commit SHA.", 502)
        archive_bytes = fetcher(OFFICIAL_MAIN_TARBALL_URL, MAX_MAIN_ARCHIVE_BYTES)
        return extract_and_verify_archive(
            archive_bytes,
            channel="main",
            expected_main_sha=sha,
            source_ref=f"main@{sha[:12]}",
        )

    raise UpdateError("invalid_channel", "Channel must be 'stable' or 'main'.", 400)


# ---------------------------------------------------------------------------
# Hermes home & profile target discovery (read-only config.yaml inspection)
# ---------------------------------------------------------------------------


def _strip_yaml_comment(s: str) -> str:
    idx = s.find("#")
    return s[:idx].strip() if idx >= 0 else s.strip()


def _unquote_yaml_scalar(s: str) -> str:
    t = s.strip()
    if len(t) >= 2 and ((t[0] == '"' and t[-1] == '"') or (t[0] == "'" and t[-1] == "'")):
        return t[1:-1]
    return t


def _flow_list_contains(flow: str, plugin_name: str) -> bool:
    t = flow.strip()
    if not (t.startswith("[") and t.endswith("]")):
        return False
    inner = t[1:-1]
    return any(_unquote_yaml_scalar(item) == plugin_name for item in inner.split(","))


def is_plugin_disabled_in_config_text(config_text: str, plugin_name: str = PLUGIN_NAME) -> bool:
    """Return True iff ``plugins.disabled`` explicitly lists ``plugin_name``."""
    in_plugins = False
    plugins_child_indent: Optional[int] = None
    in_disabled_list = False
    disabled_indent = 0

    for raw_line in config_text.splitlines():
        trimmed = raw_line.strip()
        if not trimmed or trimmed.startswith("#"):
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        if indent == 0:
            in_disabled_list = False
            plugins_child_indent = None
            clean = _strip_yaml_comment(trimmed)
            in_plugins = clean == "plugins:" or clean.startswith("plugins: ")
            continue
        if not in_plugins:
            continue
        if plugins_child_indent is None:
            plugins_child_indent = indent
        if in_disabled_list:
            if (indent > disabled_indent or (indent == disabled_indent and trimmed.startswith("- "))) and trimmed.startswith("- "):
                item = _unquote_yaml_scalar(_strip_yaml_comment(trimmed[2:]))
                if item == plugin_name:
                    return True
                continue
            if indent <= disabled_indent:
                in_disabled_list = False
        if indent != plugins_child_indent:
            continue
        if trimmed.startswith("disabled:"):
            val = _strip_yaml_comment(trimmed[len("disabled:") :])
            if val.startswith("["):
                if _flow_list_contains(val, plugin_name):
                    return True
                in_disabled_list = False
            else:
                in_disabled_list = True
                disabled_indent = indent
    return False


def is_plugin_disabled_in_home(home_dir: Path, plugin_name: str = PLUGIN_NAME) -> bool:
    config_path = home_dir / "config.yaml"
    try:
        if config_path.is_symlink() or not config_path.is_file():
            return False
        text = config_path.read_text(encoding="utf-8")
    except OSError:
        return False
    return is_plugin_disabled_in_config_text(text, plugin_name)


def resolve_hermes_home_from_plugin_dir(plugin_dir: Path) -> Path:
    """Resolve the root Hermes home from either the root plugin dir or a profile plugin dir."""
    if plugin_dir.name != PLUGIN_NAME or plugin_dir.parent.name != "plugins":
        raise UpdateError(
            "invalid_plugin_layout",
            "Bridge plugin is not installed in a standard plugins/iris-gateway-bridge folder.",
            409,
        )
    owner_home = plugin_dir.parent.parent
    # If invoked from <HERMES_HOME>/profiles/<name>/plugins/iris-gateway-bridge, walk up to root.
    if owner_home.parent.name == "profiles" and (owner_home.parent.parent / "plugins" / PLUGIN_NAME).is_dir():
        return owner_home.parent.parent
    return owner_home


def _is_safe_real_plugin_dir(plugin_dir: Path) -> bool:
    """True only when ``plugins`` and ``iris-gateway-bridge`` are real directories, never symlinks."""
    plugins_dir = plugin_dir.parent
    if plugins_dir.is_symlink() or not plugins_dir.is_dir():
        return False
    if plugin_dir.is_symlink() or not plugin_dir.is_dir():
        return False
    return plugin_dir.name == PLUGIN_NAME and plugins_dir.name == "plugins"


def discover_target_plugin_dirs(plugin_dir: Path) -> list[Path]:
    """Return every plugin directory eligible for self-update under the Hermes home.

    Includes ONLY:
    - the root ``<HERMES_HOME>/plugins/iris-gateway-bridge`` when it exists and is not disabled;
    - each ``<HERMES_HOME>/profiles/<name>/plugins/iris-gateway-bridge`` that ALREADY exists
      and has not disabled the plugin.

    Never creates plugin folders in profiles that don't have one, never follows symlinks,
    and never modifies ``config.yaml``.
    """
    hermes_home = resolve_hermes_home_from_plugin_dir(plugin_dir)
    targets: list[Path] = []

    root_target = hermes_home / "plugins" / PLUGIN_NAME
    if _is_safe_real_plugin_dir(root_target) and not is_plugin_disabled_in_home(hermes_home):
        targets.append(root_target)

    profiles_dir = hermes_home / "profiles"
    if profiles_dir.is_dir() and not profiles_dir.is_symlink():
        for entry in sorted(profiles_dir.iterdir(), key=lambda p: p.name):
            if entry.name.startswith(".") or entry.is_symlink() or not entry.is_dir():
                continue
            profile_target = entry / "plugins" / PLUGIN_NAME
            if _is_safe_real_plugin_dir(profile_target) and not is_plugin_disabled_in_home(entry):
                targets.append(profile_target)

    # If invoked from an isolated profile without a root copy, include it if safe & not disabled.
    if not targets and _is_safe_real_plugin_dir(plugin_dir) and not is_plugin_disabled_in_home(plugin_dir.parent.parent):
        targets.append(plugin_dir)

    return targets


def check_version_progression(
    pkg: VerifiedPackage,
    targets: list[Path],
    loaded_version: Optional[str] = None,
    loaded_fingerprint: Optional[str] = None,
) -> tuple[bool, Optional[str]]:
    """Verify no target would be downgraded. Returns ``(already_up_to_date, oldest_installed_version)``."""
    new_sv = parse_semver(pkg.version)
    assert new_sv is not None

    installed_versions: list[tuple[tuple[int, int, int], str]] = []
    all_match = True

    if loaded_version:
        lsv = parse_semver(loaded_version)
        if lsv is not None:
            if new_sv < lsv:
                raise UpdateError(
                    "version_downgrade",
                    f"Refusing to install older bridge plugin v{pkg.version} over running v{loaded_version}.",
                    409,
                )
            installed_versions.append((lsv, loaded_version))
        if loaded_version != pkg.version or loaded_fingerprint != pkg.fingerprint:
            all_match = False

    for target in targets:
        t_ver = _BRIDGE_INFO.read_plugin_version(target) if _BRIDGE_INFO else None
        t_fp = _BRIDGE_INFO.compute_code_fingerprint(target) if _BRIDGE_INFO else None
        if t_ver:
            tsv = parse_semver(t_ver)
            if tsv is not None:
                if new_sv < tsv:
                    raise UpdateError(
                        "version_downgrade",
                        f"Refusing to install older bridge plugin v{pkg.version} over installed v{t_ver}.",
                        409,
                    )
                installed_versions.append((tsv, t_ver))
        if t_ver != pkg.version or t_fp != pkg.fingerprint:
            all_match = False

    oldest = min(installed_versions, key=lambda pair: pair[0])[1] if installed_versions else loaded_version
    return all_match, oldest


# ---------------------------------------------------------------------------
# Restart capability detection
# ---------------------------------------------------------------------------


def find_hermes_cli() -> Optional[str]:
    """Locate the ``hermes`` CLI executable used to restart the gateway safely."""
    found = shutil.which("hermes")
    if found:
        return found
    exe_name = "hermes.exe" if os.name == "nt" else "hermes"
    candidates = [
        Path(sys.executable).resolve().parent / exe_name,
        Path.home() / ".local" / "bin" / exe_name,
        Path.home() / ".hermes" / "hermes-agent" / ".venv" / ("Scripts" if os.name == "nt" else "bin") / exe_name,
    ]
    for cand in candidates:
        try:
            if cand.is_file():
                return str(cand)
        except OSError:
            continue
    return None


def restart_capability(hermes_finder: Callable[[], Optional[str]] = find_hermes_cli) -> tuple[bool, Optional[str]]:
    """Return ``(can_restart, reason_if_not)``."""
    if hermes_finder() is None:
        return (
            False,
            "Cannot restart this gateway automatically (the hermes command was not found on this host).",
        )
    return True, None


# ---------------------------------------------------------------------------
# Durable state, staging, atomic swap & rollback (strictly inside .iris-update/)
# ---------------------------------------------------------------------------


def _state_dir(plugin_dir: Path) -> Path:
    return plugin_dir / STATE_DIR_NAME


def _state_file(plugin_dir: Path) -> Path:
    return _state_dir(plugin_dir) / STATE_FILE_NAME


def _interrupt_flag(plugin_dir: Path) -> Path:
    return _state_dir(plugin_dir) / INTERRUPT_FLAG_NAME


def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2, sort_keys=True), encoding="utf-8")
    os.replace(tmp, path)


def _pid_alive(pid: Any) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes

            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return False
            try:
                exit_code = ctypes.c_ulong()
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                    return False
                return exit_code.value == STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _sanitize_public_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Build the client-safe update status payload (no host paths, no commands)."""
    status = str(raw.get("status") or "idle")
    out: dict[str, Any] = {
        "status": status,
        "job_id": raw.get("job_id"),
        "channel": raw.get("channel"),
        "from_version": raw.get("from_version"),
        "to_version": raw.get("to_version"),
        "message": raw.get("message"),
        "live_sessions": raw.get("live_sessions"),
        "can_interrupt": status == "waiting_for_idle",
        "updated_at": raw.get("updated_at"),
    }
    return out


def read_update_state(plugin_dir: Path = PLUGIN_DIR) -> Optional[dict[str, Any]]:
    """Read durable update state from ``<root_plugin_dir>/.iris-update/state.json``."""
    try:
        hermes_home = resolve_hermes_home_from_plugin_dir(plugin_dir)
        root_dir = hermes_home / "plugins" / PLUGIN_NAME
        if not root_dir.is_dir():
            root_dir = plugin_dir
    except UpdateError:
        root_dir = plugin_dir
    path = _state_file(root_dir)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None

    status = data.get("status")
    worker_pid = data.get("worker_pid")
    started_at = float(data.get("started_at") or 0)
    # If a worker died unexpectedly after starting, surface a clear failure instead of wedging forever.
    if status in ACTIVE_STATUSES and worker_pid and not _pid_alive(worker_pid):
        # Give a short grace window right after spawn before declaring dead.
        if time.time() - started_at > 5.0:
            data["status"] = "failed_restored"
            data["message"] = (
                "The bridge plugin update worker stopped unexpectedly. Check the gateway and try again."
            )
            data["updated_at"] = int(time.time())
            try:
                _write_json_atomic(path, data)
            except OSError:
                pass

    return data


def public_capability_and_state(
    plugin_dir: Path = PLUGIN_DIR,
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
) -> dict[str, Any]:
    """Summary embedded in ``bridge_info.bridge_meta()`` for approvals and status calls."""
    can_restart, reason = restart_capability(hermes_finder)
    info: dict[str, Any] = {"self_update": can_restart}
    if not can_restart and reason:
        info["self_update_reason"] = reason
    state = read_update_state(plugin_dir)
    if state is not None:
        info["update_state"] = _sanitize_public_state(state)
    return info


def stage_verified_package(root_plugin_dir: Path, pkg: VerifiedPackage) -> Path:
    """Write verified package files into ``<root_plugin_dir>/.iris-update/staging/``."""
    staging_dir = _state_dir(root_plugin_dir) / STAGING_DIR_NAME
    if staging_dir.exists():
        shutil.rmtree(staging_dir)
    staging_dir.mkdir(parents=True, exist_ok=True)
    for name, content in pkg.files.items():
        if not _is_allowed_plugin_filename(name):
            raise UpdateError("unsafe_archive", f"Refusing unexpected staged filename: {name}", 400)
        (staging_dir / name).write_bytes(content)
    return staging_dir


def _top_level_plugin_files(target_dir: Path) -> list[str]:
    names: list[str] = []
    for entry in sorted(target_dir.iterdir(), key=lambda p: p.name):
        if entry.name.startswith(".") or entry.is_symlink() or not entry.is_file():
            continue
        if _is_allowed_plugin_filename(entry.name):
            names.append(entry.name)
    return names


def backup_plugin_dir(target_dir: Path) -> Path:
    """Copy every current top-level plugin file into ``<target_dir>/.iris-update/backup/``."""
    if not _is_safe_real_plugin_dir(target_dir):
        raise UpdateError("invalid_target", "Target plugin directory is not a safe directory.", 409)
    backup_dir = _state_dir(target_dir) / BACKUP_DIR_NAME
    if backup_dir.exists():
        shutil.rmtree(backup_dir)
    backup_dir.mkdir(parents=True, exist_ok=True)
    originals = _top_level_plugin_files(target_dir)
    for name in originals:
        shutil.copy2(target_dir / name, backup_dir / name)
    _write_json_atomic(backup_dir / "manifest.json", {"files": originals})
    return backup_dir


def apply_staged_to_target(staging_dir: Path, target_dir: Path) -> None:
    """Replace top-level plugin files in ``target_dir`` from ``staging_dir`` using atomic renames."""
    if not _is_safe_real_plugin_dir(target_dir):
        raise UpdateError("invalid_target", "Target plugin directory is not a safe directory.", 409)
    staged_names = sorted(
        entry.name
        for entry in staging_dir.iterdir()
        if entry.is_file() and not entry.is_symlink() and _is_allowed_plugin_filename(entry.name)
    )
    staged_set = set(staged_names)
    work_dir = _state_dir(target_dir)
    work_dir.mkdir(parents=True, exist_ok=True)

    for name in staged_names:
        tmp = work_dir / f".swap-{name}.tmp"
        shutil.copyfile(staging_dir / name, tmp)
        os.replace(tmp, target_dir / name)

    # Remove old top-level .py files no longer present in the new version (kept in backup).
    for existing in _top_level_plugin_files(target_dir):
        if existing not in staged_set:
            try:
                (target_dir / existing).unlink()
            except FileNotFoundError:
                pass


def restore_plugin_dir(target_dir: Path) -> bool:
    """Restore ``target_dir`` from ``<target_dir>/.iris-update/backup/``."""
    backup_dir = _state_dir(target_dir) / BACKUP_DIR_NAME
    manifest_path = backup_dir / "manifest.json"
    if not backup_dir.is_dir() or not manifest_path.is_file():
        return False
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        original_files = [
            n for n in manifest.get("files", []) if isinstance(n, str) and _is_allowed_plugin_filename(n)
        ]
    except Exception:
        return False

    original_set = set(original_files)
    work_dir = _state_dir(target_dir)
    work_dir.mkdir(parents=True, exist_ok=True)

    # Remove files added by the failed update.
    for current in _top_level_plugin_files(target_dir):
        if current not in original_set:
            try:
                (target_dir / current).unlink()
            except FileNotFoundError:
                pass

    # Put back every original file.
    for name in original_files:
        src = backup_dir / name
        if src.is_file():
            tmp = work_dir / f".restore-{name}.tmp"
            shutil.copyfile(src, tmp)
            os.replace(tmp, target_dir / name)
    return True


def _cleanup_work_artifacts(root_plugin_dir: Path, targets: list[Path]) -> None:
    for target in targets:
        shutil.rmtree(_state_dir(target) / BACKUP_DIR_NAME, ignore_errors=True)
    shutil.rmtree(_state_dir(root_plugin_dir) / STAGING_DIR_NAME, ignore_errors=True)
    try:
        _interrupt_flag(root_plugin_dir).unlink()
    except FileNotFoundError:
        pass


# ---------------------------------------------------------------------------
# Detached worker execution (outlives gateway restart & Iris closing)
# ---------------------------------------------------------------------------


def _default_run_restart(hermes_bin: str, interrupt: bool) -> tuple[int, str]:
    cmd = [hermes_bin, "gateway", "restart"]
    if interrupt:
        cmd.append("--yes")
    kwargs: dict[str, Any] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.STDOUT,
        "text": True,
        "timeout": RESTART_COMMAND_TIMEOUT_SECS,
    }
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    try:
        proc = subprocess.run(cmd, **kwargs)
        return proc.returncode, (proc.stdout or "").strip()
    except subprocess.TimeoutExpired:
        return 1, "Gateway restart command timed out."
    except Exception as exc:
        return 1, f"Could not run gateway restart command: {exc}"


def _is_loopback_http_url(url: Optional[str]) -> bool:
    if not isinstance(url, str) or not url.strip():
        return False
    parsed = urllib.parse.urlsplit(url.strip())
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1")


def _default_check_health(
    hermes_bin: str,
    health_url: Optional[str],
    expected_version: Optional[str],
    expected_fingerprint: Optional[str],
    root_plugin_dir: Path,
) -> tuple[bool, Optional[str]]:
    """Verify the restarted gateway is healthy and serving the expected plugin copy."""
    # 1. If a loopback health URL is known, probe `/health` directly (never through an HTTP proxy).
    if health_url and _is_loopback_http_url(health_url):
        try:
            req = urllib.request.Request(health_url, method="GET")
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(req, timeout=4.0) as resp:
                if resp.status != 200:
                    return False, f"Gateway health endpoint returned HTTP {resp.status}."
                body = resp.read(65536).decode("utf-8", errors="replace")
                data = json.loads(body)
                status = str(data.get("status") or "").strip().lower()
                if status in ("error", "failed", "unhealthy", "offline"):
                    return False, f"Gateway reported unhealthy status '{status}'."
        except Exception as exc:
            return False, f"Gateway health endpoint is not answering yet: {exc}"
    else:
        # 2. Fall back to `hermes gateway status` when no loopback HTTP health URL was captured.
        kwargs: dict[str, Any] = {
            "stdout": subprocess.PIPE,
            "stderr": subprocess.STDOUT,
            "text": True,
            "timeout": 10.0,
        }
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        try:
            proc = subprocess.run([hermes_bin, "gateway", "status"], **kwargs)
            if proc.returncode != 0:
                return False, f"Gateway status check failed: {(proc.stdout or '').strip()[:200]}"
        except Exception as exc:
            return False, f"Gateway status check failed: {exc}"

    # 3. Verify the installed plugin files on disk match the expected version & fingerprint.
    if expected_version and _BRIDGE_INFO:
        actual_ver = _BRIDGE_INFO.read_plugin_version(root_plugin_dir)
        actual_fp = _BRIDGE_INFO.compute_code_fingerprint(root_plugin_dir)
        if actual_ver != expected_version or (expected_fingerprint and actual_fp != expected_fingerprint):
            return False, "Installed plugin files do not match the expected version."
    return True, None


def run_worker(
    state_file_path: Path,
    *,
    run_restart: Optional[Callable[[str, bool], tuple[int, str]]] = None,
    check_health: Optional[
        Callable[[str, Optional[str], Optional[str], Optional[str], Path], tuple[bool, Optional[str]]]
    ] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    clock_fn: Callable[[], float] = time.monotonic,
    idle_retry_secs: float = IDLE_RETRY_SECS,
    idle_wait_max_secs: float = IDLE_WAIT_MAX_SECS,
    health_timeout_secs: float = HEALTH_VERIFY_TIMEOUT_SECS,
    health_poll_secs: float = HEALTH_POLL_INTERVAL_SECS,
) -> dict[str, Any]:
    """Execute the staged update: backup, swap, wait-for-idle/restart, verify health, rollback on failure."""
    raw = json.loads(state_file_path.read_text(encoding="utf-8"))
    root_plugin_dir = Path(raw["root_plugin_dir"])
    targets = [Path(p) for p in raw["targets"]]
    staging_dir = _state_dir(root_plugin_dir) / STAGING_DIR_NAME
    hermes_bin = str(raw["hermes_bin"])
    health_url = raw.get("health_url")
    from_version = raw.get("from_version")
    to_version = raw["to_version"]
    to_fingerprint = raw.get("to_fingerprint")
    interrupt = bool(raw.get("interrupt", False))

    restart_fn = run_restart or _default_run_restart
    health_fn = check_health or _default_check_health

    def save(status: str, message: str, *, live_sessions: Optional[int] = None) -> dict[str, Any]:
        raw["status"] = status
        raw["message"] = message
        raw["live_sessions"] = live_sessions
        raw["worker_pid"] = os.getpid()
        raw["updated_at"] = int(time.time())
        _write_json_atomic(state_file_path, raw)
        return raw

    def restore_all() -> None:
        for target in targets:
            try:
                restore_plugin_dir(target)
            except Exception:
                logger.exception("iris-gateway-bridge: failed restoring %s", target)

    # Back up every target once before touching any file.
    try:
        for target in targets:
            backup_plugin_dir(target)
    except Exception as exc:
        return save(
            "failed_restored",
            f"Could not back up the installed bridge plugin before updating: {exc}. No files were changed.",
        )

    waiting_since: Optional[float] = None
    swapped = False

    while True:
        if _interrupt_flag(root_plugin_dir).is_file():
            interrupt = True

        # Swap staged files into every target right before invoking restart.
        if not swapped:
            try:
                for target in targets:
                    apply_staged_to_target(staging_dir, target)
                swapped = True
            except Exception as exc:
                restore_all()
                _cleanup_work_artifacts(root_plugin_dir, targets)
                return save(
                    "failed_restored",
                    f"Could not write the new bridge plugin files: {exc}. The previous copy was restored.",
                )

        save("restarting", f"Restarting gateway to apply bridge plugin v{to_version}…")
        code, output = restart_fn(hermes_bin, interrupt)
        if code == 0:
            break

        # Live-session refusal: Hermes stopped nothing. Restore disk files while waiting so
        # the running gateway stays consistent, then retry until idle or interrupted.
        live = parse_live_session_refusal(output)
        if live is not None and not interrupt:
            restore_all()
            swapped = False
            now = clock_fn()
            if waiting_since is None:
                waiting_since = now
            if now - waiting_since >= idle_wait_max_secs:
                _cleanup_work_artifacts(root_plugin_dir, targets)
                return save(
                    "failed_restored",
                    f"The gateway stayed busy with {live_session_phrase(live)} and did not restart in time. Nothing was stopped and the previous bridge plugin was kept.",
                )
            save(
                "waiting_for_idle",
                f"Waiting for {live_session_phrase(live)} to finish before restarting the gateway…",
                live_sessions=live,
            )
            waited = 0.0
            step = min(0.25, idle_retry_secs)
            while waited < idle_retry_secs:
                if _interrupt_flag(root_plugin_dir).is_file():
                    interrupt = True
                    break
                sleep_fn(step)
                waited += step
            continue

        # Any other restart failure: restore old files immediately and leave gateway alone.
        restore_all()
        _cleanup_work_artifacts(root_plugin_dir, targets)
        first_line = (output.splitlines()[0].strip() if output.splitlines() else "").strip()
        detail = f" ({first_line[:180]})" if first_line else ""
        prev_label = f"v{from_version}" if from_version else "previous version"
        return save(
            "failed_restored",
            f"Could not restart this gateway automatically{detail}. The {prev_label} bridge plugin was restored.",
        )

    # Restart command succeeded — now verify the gateway comes back healthy with the new plugin.
    save("verifying", f"Waiting for gateway health check on bridge plugin v{to_version}…")
    deadline = clock_fn() + health_timeout_secs
    last_reason: Optional[str] = None
    healthy = False
    while True:
        ok, reason = health_fn(hermes_bin, health_url, to_version, to_fingerprint, root_plugin_dir)
        if ok:
            healthy = True
            break
        last_reason = reason
        if clock_fn() >= deadline:
            break
        sleep_fn(health_poll_secs)

    if healthy:
        _cleanup_work_artifacts(root_plugin_dir, targets)
        prev_label = f" from v{from_version}" if from_version else ""
        return save("updated", f"Updated bridge plugin{prev_label} to v{to_version}.")

    # Health check failed — restore previous plugin copy and restart gateway back onto it.
    prev_label = f"v{from_version}" if from_version else "previous version"
    save("restoring", f"Gateway did not come back healthy; restoring {prev_label}…")
    restore_all()
    restart_fn(hermes_bin, True)
    restore_deadline = clock_fn() + RESTORE_VERIFY_TIMEOUT_SECS
    restored_healthy = False
    while True:
        ok, _ = health_fn(hermes_bin, health_url, from_version, None, root_plugin_dir)
        if ok:
            restored_healthy = True
            break
        if clock_fn() >= restore_deadline:
            break
        sleep_fn(health_poll_secs)

    _cleanup_work_artifacts(root_plugin_dir, targets)
    reason_tail = f" ({last_reason})" if last_reason else ""
    if restored_healthy:
        msg = (
            f"The gateway did not come back healthy after updating to v{to_version}{reason_tail}. "
            f"The {prev_label} bridge plugin was restored and the gateway is running again."
        )
    else:
        msg = (
            f"The gateway did not come back healthy after updating to v{to_version}{reason_tail}. "
            f"The {prev_label} bridge plugin files were restored; check the gateway on its host."
        )
    return save("failed_restored", msg)


def spawn_detached_worker(state_file_path: Path, script_path: Path = Path(__file__).resolve()) -> int:
    """Spawn ``bridge_update.py --worker <state_file>`` detached from the gateway process group."""
    log_path = state_file_path.parent / "worker.log"
    log_fh = open(log_path, "ab")
    cmd = [sys.executable, str(script_path), "--worker", str(state_file_path)]
    try:
        if os.name == "nt":
            DETACHED_PROCESS = 0x00000008
            CREATE_NEW_PROCESS_GROUP = 0x00000200
            CREATE_BREAKAWAY_FROM_JOB = 0x01000000
            CREATE_NO_WINDOW = 0x08000000
            flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW
            try:
                proc = subprocess.Popen(
                    cmd,
                    stdin=subprocess.DEVNULL,
                    stdout=log_fh,
                    stderr=log_fh,
                    close_fds=True,
                    creationflags=flags,
                )
            except OSError:
                # Some Windows job objects forbid breakaway; retry without that flag.
                proc = subprocess.Popen(
                    cmd,
                    stdin=subprocess.DEVNULL,
                    stdout=log_fh,
                    stderr=log_fh,
                    close_fds=True,
                    creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW,
                )
        else:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=log_fh,
                close_fds=True,
                start_new_session=True,
            )
        return proc.pid
    finally:
        log_fh.close()


# ---------------------------------------------------------------------------
# Entry points shared by HTTP routes and WS plugin-rpc-v1
# ---------------------------------------------------------------------------


def _detect_adapter_health_url(adapter: Any) -> Optional[str]:
    if adapter is None:
        return None
    port = getattr(adapter, "port", None) or getattr(adapter, "_port", None)
    if isinstance(port, int) and 1 <= port <= 65535:
        return f"http://127.0.0.1:{port}/health"
    return None


def get_update_status(
    *,
    plugin_dir: Path = PLUGIN_DIR,
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
) -> dict[str, Any]:
    can_restart, reason = restart_capability(hermes_finder)
    state = read_update_state(plugin_dir)
    return {
        "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
        "supported": True,
        "can_restart": can_restart,
        "reason": reason,
        "update": _sanitize_public_state(state) if state is not None else {"status": "idle"},
    }


def start_bridge_update(
    payload: Any,
    *,
    plugin_dir: Path = PLUGIN_DIR,
    health_url: Optional[str] = None,
    fetcher: Callable[[str, int], bytes] = fetch_official_bytes,
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
    worker_spawner: Callable[[Path], int] = spawn_detached_worker,
) -> tuple[int, dict[str, Any]]:
    """Validate, verify, stage, and start a detached bridge plugin update.

    Returns ``(http_status, response_dict)``.
    A repeated request while an update is already active returns ``200`` with the
    existing job state and changes nothing.
    """
    channel, interrupt = parse_start_request(payload)

    hermes_home = resolve_hermes_home_from_plugin_dir(plugin_dir)
    root_plugin_dir = hermes_home / "plugins" / PLUGIN_NAME
    if not root_plugin_dir.is_dir():
        root_plugin_dir = plugin_dir

    # Idempotency: a second request while one is active/waiting changes nothing.
    existing = read_update_state(root_plugin_dir)
    if existing is not None and existing.get("status") in ACTIVE_STATUSES:
        return 200, {
            "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
            "already_in_progress": True,
            "update": _sanitize_public_state(existing),
        }

    hermes_bin = hermes_finder()
    if hermes_bin is None:
        raise UpdateError(
            "cannot_restart",
            "Cannot restart this gateway automatically (the hermes command was not found on this host). Update the plugin manually and restart the gateway service.",
            501,
        )

    targets = discover_target_plugin_dirs(plugin_dir)
    if not targets:
        raise UpdateError(
            "no_targets",
            "No enabled iris-gateway-bridge plugin folder was found to update.",
            409,
        )

    pkg = download_verified_package(channel, fetcher=fetcher)
    loaded_ver = _BRIDGE_INFO.read_plugin_version(root_plugin_dir) if _BRIDGE_INFO else None
    loaded_fp = _BRIDGE_INFO.compute_code_fingerprint(root_plugin_dir) if _BRIDGE_INFO else None
    already_current, oldest_ver = check_version_progression(
        pkg, targets, loaded_version=loaded_ver, loaded_fingerprint=loaded_fp
    )
    if already_current:
        return 200, {
            "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
            "already_up_to_date": True,
            "update": {
                "status": "updated",
                "job_id": None,
                "channel": channel,
                "from_version": oldest_ver,
                "to_version": pkg.version,
                "message": f"Bridge plugin is already up to date (v{pkg.version}).",
                "live_sessions": None,
                "can_interrupt": False,
                "updated_at": int(time.time()),
            },
        }

    stage_verified_package(root_plugin_dir, pkg)
    try:
        _interrupt_flag(root_plugin_dir).unlink()
    except FileNotFoundError:
        pass

    job_id = uuid.uuid4().hex
    now = int(time.time())
    state_path = _state_file(root_plugin_dir)
    state_record: dict[str, Any] = {
        "job_id": job_id,
        "status": "restarting" if interrupt else "queued",
        "channel": channel,
        "interrupt": interrupt,
        "from_version": oldest_ver,
        "to_version": pkg.version,
        "to_fingerprint": pkg.fingerprint,
        "source_ref": pkg.source_ref,
        "root_plugin_dir": str(root_plugin_dir),
        "targets": [str(t) for t in targets],
        "hermes_bin": hermes_bin,
        "health_url": health_url if _is_loopback_http_url(health_url) else None,
        "live_sessions": None,
        "message": f"Starting bridge plugin update to v{pkg.version}…",
        "started_at": now,
        "updated_at": now,
        "worker_pid": None,
    }
    _write_json_atomic(state_path, state_record)
    pid = worker_spawner(state_path)
    state_record["worker_pid"] = pid
    _write_json_atomic(state_path, state_record)

    return 202, {
        "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
        "update": _sanitize_public_state(state_record),
    }


def interrupt_bridge_update(
    payload: Any = None,
    *,
    plugin_dir: Path = PLUGIN_DIR,
) -> dict[str, Any]:
    """Signal a waiting update worker to interrupt live sessions and restart now."""
    if payload is not None and payload != {}:
        if not isinstance(payload, dict) or payload:
            raise UpdateError("invalid_params", "Interrupt accepts no parameters.", 400)
    hermes_home = resolve_hermes_home_from_plugin_dir(plugin_dir)
    root_plugin_dir = hermes_home / "plugins" / PLUGIN_NAME
    if not root_plugin_dir.is_dir():
        root_plugin_dir = plugin_dir
    existing = read_update_state(root_plugin_dir)
    if existing is None or existing.get("status") != "waiting_for_idle":
        raise UpdateError("not_waiting", "No bridge plugin update is currently waiting for running chats.", 409)
    flag = _interrupt_flag(root_plugin_dir)
    flag.parent.mkdir(parents=True, exist_ok=True)
    flag.write_text("interrupt\n", encoding="utf-8")
    return {
        "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
        "update": _sanitize_public_state(existing),
    }


# ---------------------------------------------------------------------------
# HTTP route handlers (APIServerAdapter)
# ---------------------------------------------------------------------------


def _json(data: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(data, status=status)
    except ImportError:
        return SimpleNamespace(status=status, text=json.dumps(data), body=json.dumps(data).encode("utf-8"))


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status=status)


def _denied(adapter: Any, request: Any) -> Any:
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway authentication check is unavailable.", 503, "auth_check_unavailable")
    return check(request)


async def handle_update_status(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    data = await asyncio.to_thread(get_update_status)
    return _json(data, status=200)


async def handle_update_start(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return _error("Invalid JSON body.", 400, "invalid_json")
    health_url = _detect_adapter_health_url(adapter)
    try:
        status, data = await asyncio.to_thread(start_bridge_update, body, health_url=health_url)
    except UpdateError as exc:
        return _error(exc.message, exc.status, exc.code)
    return _json(data, status=status)


async def handle_update_interrupt(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    body: Any = {}
    json_fn = getattr(request, "json", None)
    if callable(json_fn):
        try:
            body = await json_fn()
        except Exception:
            body = {}
    try:
        data = await asyncio.to_thread(interrupt_bridge_update, body)
    except UpdateError as exc:
        return _error(exc.message, exc.status, exc.code)
    return _json(data, status=200)


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", ROUTE_PREFIX, handle_update_status),
    ("POST", ROUTE_PREFIX, handle_update_start),
    ("POST", f"{ROUTE_PREFIX}/interrupt", handle_update_interrupt),
)


def _bind(handler: Callable[..., Any], adapter: Any) -> Callable[[Any], Any]:
    async def _route(request: Any) -> Any:
        return await handler(adapter, request)

    _route.__name__ = f"iris_{handler.__name__}"
    return _route


def install_routes(adapter_cls: Any) -> bool:
    """Extend the adapter's route table idempotently with bridge self-update routes."""
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; update routes skipped")
        return False
    if getattr(orig, "_iris_bridge_update_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self)))
        return routes

    _wrapped_route_table._iris_bridge_update_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True


def _main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[0] == "--worker":
        state_path = Path(argv[1])
        result = run_worker(state_path)
        return 0 if result.get("status") == "updated" else 1
    sys.stderr.write("Usage: bridge_update.py --worker <state.json>\n")
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
