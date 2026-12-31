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
import ipaddress
import json
import logging
import os
import re
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import sys
import tarfile
import threading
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
CANCEL_FLAG_NAME = "cancel"
LOCK_FILE_NAME = "lock"
BUSY_FILE_NAME = "busy.json"
LOADED_MARKER_NAME = "loaded.json"

ROUTE_PREFIX = "/api/iris/bridge/update"
RESTART_REFUSAL_MARKER = "Refusing to restart the gateway:"
IDLE_RETRY_SECS = 5.0
IDLE_WAIT_MAX_SECS = 24 * 60 * 60.0
BUSY_SNAPSHOT_MAX_AGE_SECS = 15.0
HEALTH_VERIFY_TIMEOUT_SECS = 90.0
HEALTH_POLL_INTERVAL_SECS = 1.0
PLUGIN_LOAD_AFTER_HEALTH_GRACE_SECS = 10.0
INBAND_EXIT_TIMEOUT_SECS = 45.0
RESTORE_VERIFY_TIMEOUT_SECS = 30.0
RESTART_COMMAND_TIMEOUT_SECS = 120.0
CONTROL_SOCKET_TIMEOUT_SECS = 2.0
CONTROL_SOCKET_MAX_RESPONSE_BYTES = 512 * 1024
USER_MANAGER_PROBE_TTL_SECS = 30.0
CAPABILITY_PROBE_TTL_SECS = 30.0

UNIT_NAME_RE = re.compile(r"^[A-Za-z0-9_.@:-]+\.service$")
USER_MANAGER_UNIT_RE = re.compile(r"^user@\d+\.service$")
SYSTEMD_SHOW_PROPERTIES: tuple[str, ...] = (
    "Id",
    "LoadState",
    "ActiveState",
    "SubState",
    "Result",
    "MainPID",
    "Restart",
    "RestartPreventExitStatus",
    "RestartForceExitStatus",
    "SuccessExitStatus",
    "NRestarts",
    "StartLimitBurst",
    "FragmentPath",
)

ACTIVE_STATUSES = frozenset({"downloading", "queued", "waiting_for_idle", "restarting", "verifying", "restoring"})
CANCELLABLE_STATUSES = frozenset({"queued", "waiting_for_idle"})
PLUGIN_DIR = Path(__file__).resolve().parent

_START_THREAD_LOCK = threading.Lock()
_BUSY_MONITOR_LOCK = threading.Lock()
_ACTIVE_BUSY_MONITOR_JOBS: set[str] = set()
_USER_MANAGER_PROBE_LOCK = threading.Lock()
_USER_MANAGER_PROBE_CACHE: tuple[float, bool, Optional[str]] = (0.0, False, None)
_CAPABILITY_PROBE_LOCK = threading.Lock()
_CAPABILITY_PROBE_CACHE: dict[tuple[str, int, str], tuple[float, bool, Optional[str]]] = {}


def _find_systemd_run() -> Optional[str]:
    return shutil.which("systemd-run")


def clear_capability_cache() -> None:
    """Clear the cached self-update capability probe results (mainly for tests)."""
    with _CAPABILITY_PROBE_LOCK:
        _CAPABILITY_PROBE_CACHE.clear()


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


def is_profile_standalone_in_config_text(config_text: str) -> bool:
    """Return True iff ``gateway.standalone`` is explicitly truthy in ``config.yaml``."""
    in_gateway = False
    gateway_child_indent: Optional[int] = None
    for raw_line in config_text.splitlines():
        trimmed = raw_line.strip()
        if not trimmed or trimmed.startswith("#"):
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        if indent == 0:
            gateway_child_indent = None
            clean = _strip_yaml_comment(trimmed)
            in_gateway = clean == "gateway:" or clean.startswith("gateway: ")
            continue
        if not in_gateway:
            continue
        if gateway_child_indent is None:
            gateway_child_indent = indent
        if indent != gateway_child_indent:
            continue
        if trimmed.startswith("standalone:"):
            val = _unquote_yaml_scalar(_strip_yaml_comment(trimmed[len("standalone:") :])).lower()
            return val in ("true", "yes", "on", "1")
    return False


def is_profile_standalone_in_home(home_dir: Path) -> bool:
    config_path = home_dir / "config.yaml"
    try:
        if config_path.is_symlink() or not config_path.is_file():
            return False
        text = config_path.read_text(encoding="utf-8")
    except OSError:
        return False
    return is_profile_standalone_in_config_text(text)


def _same_path(a: Path, b: Path) -> bool:
    try:
        return os.path.normcase(str(a.resolve())) == os.path.normcase(str(b.resolve()))
    except OSError:
        return os.path.normcase(str(a)) == os.path.normcase(str(b))


def _resolve_control_socket_path(home: Path) -> Optional[Path]:
    """Locate Hermes's Unix control socket for ``home`` without following pointer symlinks."""
    if os.name == "nt":
        return None
    direct = home / "gateway.sock"
    try:
        if direct.exists() and stat.S_ISSOCK(direct.lstat().st_mode):
            return direct
    except OSError:
        pass
    pointer = home / "gateway.sock.path"
    try:
        if not pointer.is_symlink() and pointer.is_file():
            target_str = pointer.read_text(encoding="utf-8-sig").strip()
            if target_str:
                target = Path(target_str)
                if target.is_absolute() and target.exists() and stat.S_ISSOCK(target.lstat().st_mode):
                    return target
    except OSError:
        pass
    return None


def query_control_socket(
    home: Path,
    verb: str,
    *,
    params: Optional[dict[str, Any]] = None,
    timeout: float = CONTROL_SOCKET_TIMEOUT_SECS,
) -> Optional[dict[str, Any]]:
    """Query Hermes's local Unix control socket using stdlib only. Returns result dict or None."""
    sock_path = _resolve_control_socket_path(home)
    if sock_path is None:
        return None
    af_unix = getattr(socket, "AF_UNIX", None)
    if af_unix is None:
        return None
    payload: dict[str, Any] = {"verb": verb, "id": 1, "protocol": 1}
    if params is not None:
        payload["params"] = params
    request = json.dumps(payload).encode("utf-8") + b"\n"
    try:
        with socket.socket(af_unix, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(str(sock_path))
            sock.sendall(request)
            chunks: list[bytes] = []
            total = 0
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
                if b"\n" in chunk or total > CONTROL_SOCKET_MAX_RESPONSE_BYTES:
                    break
            raw = b"".join(chunks).partition(b"\n")[0]
            if not raw:
                return None
            resp = json.loads(raw.decode("utf-8"))
            if isinstance(resp, dict) and resp.get("ok") is True and isinstance(resp.get("result"), dict):
                return resp["result"]
    except Exception:
        return None
    return None


def _read_gateway_pid_file(home_dir: Path) -> Optional[int]:
    """Read a live PID from ``gateway.pid`` (plain integer or JSON) if present."""
    pid_path = home_dir / "gateway.pid"
    try:
        if pid_path.is_symlink() or not pid_path.is_file():
            return None
        text = pid_path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None
    if not text:
        return None
    if text.startswith("{"):
        try:
            data = json.loads(text)
            if isinstance(data, dict) and isinstance(data.get("pid"), int) and data["pid"] > 0:
                return data["pid"]
        except Exception:
            return None
        return None
    try:
        pid = int(text.splitlines()[0].strip())
        return pid if pid > 0 else None
    except ValueError:
        return None


def _read_gateway_state_json(home_dir: Path) -> Optional[dict[str, Any]]:
    path = home_dir / "gateway_state.json"
    try:
        if path.is_symlink() or not path.is_file():
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _profile_has_separate_live_gateway(profile_dir: Path, own_pid: int) -> bool:
    """Return True if ``profile_dir`` appears to have its own running gateway process."""
    ident = query_control_socket(profile_dir, "identify")
    if isinstance(ident, dict):
        pid = ident.get("pid")
        if isinstance(pid, int) and pid > 0 and pid != own_pid and _pid_alive(pid):
            return True
    pid = _read_gateway_pid_file(profile_dir)
    if pid is not None and pid != own_pid and _pid_alive(pid):
        return True
    st = _read_gateway_state_json(profile_dir)
    if isinstance(st, dict):
        st_pid = st.get("pid")
        if isinstance(st_pid, int) and st_pid > 0 and st_pid != own_pid and _pid_alive(st_pid):
            return True
    return False


def _detect_process_hermes_home_for_plugin(plugin_dir: Path) -> Optional[Path]:
    """Return this gateway process's known launch ``HERMES_HOME``, or ``None`` if unknown.

    Prefers ``hermes_constants.get_process_hermes_home()`` (the immutable launch home of the
    gateway process) and falls back to ``HERMES_HOME`` from the environment. Never discards a
    known process home that disagrees with ``plugin_dir`` so :func:`resolve_own_hermes_home`
    refuses mismatched layouts instead of adopting another gateway's root folder.
    """
    _ = plugin_dir
    try:
        hc = sys.modules.get("hermes_constants")
        if hc is not None:
            getter = getattr(hc, "get_process_hermes_home", None)
            if callable(getter):
                val = getter()
                if val:
                    return Path(val)
    except Exception:
        pass
    env_home = os.environ.get("HERMES_HOME", "").strip()
    if env_home:
        return Path(os.path.expanduser(env_home))
    return None


def _resolve_state_plugin_dir(plugin_dir: Path, resolved_home: Path) -> Path:
    """Return the active plugin folder that holds ``.iris-update/`` state for this gateway.

    Uses ``<resolved_home>/plugins/iris-gateway-bridge`` only when that folder exists AND is
    enabled for ``resolved_home``; when the root copy is absent or disabled (for example, only a
    served profile enables the plugin), keeps state in ``plugin_dir`` so the worker reads and
    writes state inside a copy the gateway actually loads.
    """
    root_dir = resolved_home / "plugins" / PLUGIN_NAME
    if _is_safe_real_plugin_dir(root_dir) and not is_plugin_disabled_in_home(resolved_home):
        return root_dir
    return plugin_dir


def _running_plugin_code(plugin_dir: Path) -> tuple[Optional[str], Optional[str]]:
    """Version and fingerprint of the bridge code this gateway is running.

    Files can be newer than the running code: someone copied them there, or a restart never
    happened. Reading the files would then call an update finished that has not taken effect.
    """
    if _BRIDGE_INFO is None:
        return None, None
    if _same_path(plugin_dir, PLUGIN_DIR):
        return _BRIDGE_INFO._LOADED_VERSION, _BRIDGE_INFO._LOADED_FINGERPRINT
    return _BRIDGE_INFO.read_plugin_version(plugin_dir), _BRIDGE_INFO.compute_code_fingerprint(plugin_dir)


def _marker_candidate_dirs(root_plugin_dir: Path, targets: Optional[list[Path]] = None) -> list[Path]:
    """Return the deduplicated plugin directories whose ``loaded.json`` markers should be checked."""
    raw = list(targets) if targets else [root_plugin_dir]
    result: list[Path] = []
    for d in raw:
        if not any(_same_path(d, existing) for existing in result):
            result.append(d)
    return result or [root_plugin_dir]


def resolve_own_hermes_home(plugin_dir: Path, *, process_home: Optional[Path] = None) -> Path:
    """Resolve THIS gateway's own Hermes home without ever silently walking up to a parent root.

    - If ``process_home`` (or the process's ``HERMES_HOME``) matches ``plugin_dir``'s home (even
      when that home is ``<root>/profiles/<name>``), returns that exact home.
    - If ``process_home`` is the parent root and ``plugin_dir`` is under ``<process_home>/profiles/<name>``,
      returns ``process_home`` (caller verifies the profile is actually served by this gateway).
    - Never walks up from ``profiles/<name>`` to a parent root when process ownership is unknown;
      refuses as ambiguous instead so a profile gateway can never overwrite another gateway's files.
    """
    if plugin_dir.name != PLUGIN_NAME or plugin_dir.parent.name != "plugins":
        raise UpdateError(
            "invalid_plugin_layout",
            "Bridge plugin is not installed in a standard plugins/iris-gateway-bridge folder.",
            409,
        )
    plugin_owner_home = plugin_dir.parent.parent
    detected = Path(process_home) if process_home is not None else _detect_process_hermes_home_for_plugin(plugin_dir)

    if detected is not None:
        if _same_path(plugin_owner_home, detected):
            return detected
        if plugin_owner_home.parent.name == "profiles" and _same_path(plugin_owner_home.parent.parent, detected):
            return detected
        raise UpdateError(
            "ambiguous_targets",
            "This bridge plugin directory does not match this gateway's own Hermes home. Update the plugin manually on this host.",
            409,
        )

    if plugin_owner_home.parent.name == "profiles" and (plugin_owner_home.parent.parent / "plugins" / PLUGIN_NAME).is_dir():
        raise UpdateError(
            "ambiguous_targets",
            "This bridge plugin sits inside a profile folder alongside a root plugin copy, and this gateway cannot confirm which home it owns. Update the plugin manually on this host.",
            409,
        )
    return plugin_owner_home


def resolve_hermes_home_from_plugin_dir(plugin_dir: Path, *, process_home: Optional[Path] = None) -> Path:
    """Backwards-compatible alias for :func:`resolve_own_hermes_home`."""
    return resolve_own_hermes_home(plugin_dir, process_home=process_home)


def detect_served_profiles(
    own_home: Path,
    *,
    gateway_pid: Optional[int] = None,
    runner: Any = None,
    control_querier: Optional[Callable[[Path, str], Optional[dict[str, Any]]]] = None,
) -> Optional[set[str]]:
    """Return the authoritative set of secondary profile names served by THIS gateway, or None if unknown.

    Returns ``set()`` when this gateway is proven standalone (serves only its own home),
    a set of profile names when multiplexing, or ``None`` when no authoritative source reports
    which profiles this gateway serves.
    """
    pid = os.getpid() if gateway_pid is None else gateway_pid

    # 1. Live in-process Hermes runner (`gateway.run_api._ACTIVE_RUNNER`).
    active_runner = runner
    if active_runner is None:
        try:
            run_api = sys.modules.get("gateway.run_api")
            if run_api is not None:
                active_runner = getattr(run_api, "_ACTIVE_RUNNER", None)
        except Exception:
            active_runner = None
    if active_runner is not None:
        cfg = getattr(active_runner, "config", None)
        multiplex_fn = getattr(active_runner, "_multiplex_on", None)
        if callable(multiplex_fn):
            try:
                is_multiplex = bool(multiplex_fn())
            except Exception:
                is_multiplex = bool(getattr(cfg, "multiplex_profiles", False))
        else:
            is_multiplex = bool(getattr(cfg, "multiplex_profiles", False))
        if not is_multiplex:
            return set()
        served_map = getattr(active_runner, "_served_profile_homes", None)
        if isinstance(served_map, dict):
            return {str(k).strip() for k in served_map.keys() if isinstance(k, str) and k.strip() and k.strip() != "default"}

    # 2. Control socket `identify` for THIS gateway PID.
    querier = control_querier or (lambda h, v: query_control_socket(h, v))
    ident = querier(own_home, "identify")
    if isinstance(ident, dict) and ident.get("pid") == pid:
        served = ident.get("served_profiles")
        if isinstance(served, list):
            return {str(p).strip() for p in served if isinstance(p, str) and p.strip() and p.strip() != "default"}

    # 3. Runtime state file (`<own_home>/gateway_state.json`) stamped by THIS gateway PID.
    st = _read_gateway_state_json(own_home)
    if isinstance(st, dict) and st.get("pid") == pid and "served_profiles" in st and isinstance(st["served_profiles"], list):
        return {str(p).strip() for p in st["served_profiles"] if isinstance(p, str) and p.strip() and p.strip() != "default"}

    return None


def _is_safe_real_plugin_dir(plugin_dir: Path) -> bool:
    """True only when ``plugins`` and ``iris-gateway-bridge`` are real directories, never symlinks."""
    plugins_dir = plugin_dir.parent
    if plugins_dir.is_symlink() or not plugins_dir.is_dir():
        return False
    if plugin_dir.is_symlink() or not plugin_dir.is_dir():
        return False
    return plugin_dir.name == PLUGIN_NAME and plugins_dir.name == "plugins"


def discover_target_plugin_dirs(
    plugin_dir: Path,
    *,
    own_home: Optional[Path] = None,
    served_profiles: Optional[Any] = None,
    gateway_pid: Optional[int] = None,
    runner: Any = None,
    control_querier: Optional[Callable[[Path, str], Optional[dict[str, Any]]]] = None,
) -> list[Path]:
    """Return ONLY the plugin directories this gateway loads itself.

    Includes:
    - this gateway's own ``<own_home>/plugins/iris-gateway-bridge`` when it exists and is not disabled;
    - each ``<own_home>/profiles/<name>/plugins/iris-gateway-bridge`` that ALREADY exists, is not
      disabled, AND is authoritatively confirmed to be served by this gateway (and not owned by a
      separate gateway process).

    Never walks up from a profile gateway to the parent root, never writes to another gateway's
    profile, never creates plugin folders, never follows symlinks, and never modifies ``config.yaml``.
    Raises ``UpdateError("ambiguous_targets", ...)`` when profile plugin folders exist and this
    gateway cannot confirm which copies are its own.
    """
    resolved_home = resolve_own_hermes_home(plugin_dir, process_home=own_home)
    pid = os.getpid() if gateway_pid is None else gateway_pid
    targets: list[Path] = []

    own_target = resolved_home / "plugins" / PLUGIN_NAME
    if _is_safe_real_plugin_dir(own_target) and not is_plugin_disabled_in_home(resolved_home):
        targets.append(own_target)

    # A gateway whose own home is a named profile (`.../profiles/<name>`) owns ONLY its own copy.
    if resolved_home.parent.name == "profiles":
        return targets

    # Collect existing, non-disabled profile plugin folders under `<own_home>/profiles/`.
    candidate_profiles: list[tuple[str, Path, Path]] = []
    profiles_dir = resolved_home / "profiles"
    if profiles_dir.is_dir() and not profiles_dir.is_symlink():
        for entry in sorted(profiles_dir.iterdir(), key=lambda p: p.name):
            if entry.name.startswith(".") or entry.is_symlink() or not entry.is_dir():
                continue
            profile_target = entry / "plugins" / PLUGIN_NAME
            if _is_safe_real_plugin_dir(profile_target) and not is_plugin_disabled_in_home(entry):
                candidate_profiles.append((entry.name, entry, profile_target))

    plugin_owner_home = plugin_dir.parent.parent
    invoked_from_profile = (
        plugin_owner_home.parent.name == "profiles"
        and _same_path(plugin_owner_home.parent.parent, resolved_home)
    )

    if candidate_profiles or invoked_from_profile:
        if served_profiles is not None:
            served: Optional[set[str]] = {
                str(p).strip()
                for p in served_profiles
                if isinstance(p, str) and p.strip() and p.strip() != "default"
            }
        else:
            served = detect_served_profiles(
                resolved_home,
                gateway_pid=pid,
                runner=runner,
                control_querier=control_querier,
            )

        if served is None:
            raise UpdateError(
                "ambiguous_targets",
                "This Hermes home contains profile plugin folders and this gateway cannot confirm which profiles it serves. Update the plugin manually on this host.",
                409,
            )

        if invoked_from_profile and plugin_owner_home.name not in served:
            raise UpdateError(
                "ambiguous_targets",
                f"Profile '{plugin_owner_home.name}' is not listed among the profiles served by this gateway. Update the plugin manually on this host.",
                409,
            )

        for prof_name, prof_dir, profile_target in candidate_profiles:
            if prof_name not in served:
                continue
            if is_profile_standalone_in_home(prof_dir) or _profile_has_separate_live_gateway(prof_dir, pid):
                raise UpdateError(
                    "ambiguous_targets",
                    f"Profile '{prof_name}' appears to run its own separate gateway, so this gateway refuses to modify its plugin files. Update the plugin manually on this host.",
                    409,
                )
            targets.append(profile_target)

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


@dataclass(frozen=True)
class ActiveWorkCounts:
    chats: int = 0
    background_tasks: int = 0
    cron_jobs: int = 0
    delegations: int = 0

    @property
    def is_busy(self) -> bool:
        return (self.chats + self.background_tasks + self.cron_jobs + self.delegations) > 0

    @property
    def live_sessions_total(self) -> int:
        return self.chats + self.cron_jobs

    @property
    def background_tasks_total(self) -> int:
        return self.background_tasks + self.delegations

    def phrase(self) -> str:
        parts: list[str] = []
        if self.chats > 0:
            parts.append(live_session_phrase(self.chats))
        if self.cron_jobs > 0:
            parts.append("1 scheduled job" if self.cron_jobs == 1 else f"{self.cron_jobs} scheduled jobs")
        if self.delegations > 0:
            parts.append(
                "1 background delegation" if self.delegations == 1 else f"{self.delegations} background delegations"
            )
        if self.background_tasks > 0:
            parts.append(
                "1 background task" if self.background_tasks == 1 else f"{self.background_tasks} background tasks"
            )
        if not parts:
            return "running work"
        if len(parts) == 1:
            return parts[0]
        return ", ".join(parts[:-1]) + " and " + parts[-1]


def busy_work_phrase(
    live_sessions: int,
    background_tasks: int,
    *,
    cron_jobs: int = 0,
    delegations: int = 0,
) -> str:
    """Plain-English phrase describing running chats, scheduled jobs, delegations, and background tasks."""
    return ActiveWorkCounts(
        chats=max(0, int(live_sessions)),
        background_tasks=max(0, int(background_tasks)),
        cron_jobs=max(0, int(cron_jobs)),
        delegations=max(0, int(delegations)),
    ).phrase()


def classify_active_work_units(
    units: Any,
    *,
    active_agents_total: int = 0,
) -> ActiveWorkCounts:
    """Classify Hermes ``active-work`` / ``_describe_active_work()`` entries into work counts."""
    chats = 0
    bg = 0
    crons = 0
    delegations = 0
    if isinstance(units, (list, tuple)):
        for unit in units:
            if not isinstance(unit, dict):
                chats += 1
                continue
            kind = str(unit.get("kind") or "").strip().lower()
            if kind == "cron":
                crons += 1
            elif kind in ("delegation", "notice"):
                delegations += 1
            elif kind == "process":
                bg += 1
            else:
                chats += 1
    classified = chats + bg + crons + delegations
    if active_agents_total > classified:
        chats += active_agents_total - classified
    return ActiveWorkCounts(chats=chats, background_tasks=bg, cron_jobs=crons, delegations=delegations)


def _count_runner_active_work() -> ActiveWorkCounts:
    """Inspect Hermes's live ``_ACTIVE_RUNNER`` for turns, cron jobs, delegations, and processes."""
    try:
        run_api = sys.modules.get("gateway.run_api")
        runner = getattr(run_api, "_ACTIVE_RUNNER", None) if run_api is not None else None
        if runner is None:
            return ActiveWorkCounts()
        desc_fn = getattr(runner, "_describe_active_work", None)
        units = list(desc_fn()) if callable(desc_fn) else []
        count_fn = getattr(runner, "_active_work_count", None)
        total = int(count_fn()) if callable(count_fn) else len(units)
        return classify_active_work_units(units, active_agents_total=total)
    except Exception:
        return ActiveWorkCounts()


def _query_control_socket_active_work(
    own_home: Path,
    *,
    expected_pid: Optional[int] = None,
    control_querier: Optional[Callable[[Path, str], Optional[dict[str, Any]]]] = None,
) -> Optional[ActiveWorkCounts]:
    """Query Hermes's ``active-work`` control verb directly from the detached worker."""
    querier = control_querier or (lambda h, v: query_control_socket(h, v))
    res = querier(own_home, "active-work")
    if not isinstance(res, dict):
        return None
    if expected_pid is not None and isinstance(res.get("pid"), int) and res["pid"] != expected_pid:
        return None
    units = res.get("active_work")
    total = int(res.get("active_agents") or 0) if isinstance(res.get("active_agents"), int) else 0
    return classify_active_work_units(units, active_agents_total=total)


_SIBLING_MODULES = frozenset({"background_processes", "running_sessions", "session_metrics"})


def _load_sibling_module(name: str) -> Any:
    if name not in _SIBLING_MODULES:
        return None
    if __package__:
        try:
            if name == "background_processes":
                from . import background_processes as sibling

                return sibling
            if name == "running_sessions":
                from . import running_sessions as sibling

                return sibling
            from . import session_metrics as sibling

            return sibling
        except Exception:
            pass
    mod_name = f"_iris_bridge_{name}_for_update"
    cached = sys.modules.get(mod_name)
    if cached is not None:
        return cached
    path = PLUGIN_DIR / f"{name}.py"
    if not path.is_file():
        return None
    try:
        spec = importlib.util.spec_from_file_location(mod_name, path)
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[mod_name] = mod
        spec.loader.exec_module(mod)
        return mod
    except Exception:
        sys.modules.pop(mod_name, None)
        return None


def count_active_background_tasks(
    *,
    registry: Any = None,
    background_processes_mod: Any = None,
) -> int:
    """Count running or paused background processes in Hermes's process registry (0 when absent).

    Hermes's ``ProcessRegistry.list_sessions()`` returns summary dicts
    (``{"session_id": ..., "command": ...}``), so each entry is resolved via
    ``registry.get(session_id)`` to inspect its real ``exited`` state (or
    ``background_processes._status``). Exited/killed tasks kept for ~30 minutes
    are never counted as running.
    """
    bp = background_processes_mod if background_processes_mod is not None else _load_sibling_module("background_processes")
    reg = registry
    if reg is None:
        if bp is None or not callable(getattr(bp, "load_registry", None)):
            return 0
        try:
            reg = bp.load_registry()
        except Exception:
            return 0
    if reg is None or not callable(getattr(reg, "list_sessions", None)):
        return 0
    try:
        entries = list(reg.list_sessions() or ())
    except Exception:
        return 0
    if not entries:
        return 0

    get_proc = getattr(reg, "get", None)
    status_fn = getattr(bp, "_status", None) if bp is not None else None
    active = 0
    for entry in entries:
        proc: Any = None
        if isinstance(entry, dict):
            proc_id = entry.get("session_id") or entry.get("id")
            if isinstance(proc_id, str) and proc_id and callable(get_proc):
                try:
                    proc = get_proc(proc_id)
                except Exception:
                    proc = None
                if proc is None:
                    continue
            else:
                exited_val = entry.get("exited")
                if isinstance(exited_val, bool):
                    if not exited_val:
                        active += 1
                    continue
                st = str(entry.get("status") or "").strip().lower()
                if st in ("running", "paused"):
                    active += 1
                continue
        else:
            proc = entry

        if callable(status_fn):
            try:
                if status_fn(proc) in ("running", "paused"):
                    active += 1
                continue
            except Exception:
                pass

        exited = getattr(proc, "exited", None)
        if isinstance(exited, bool):
            if not exited:
                active += 1
            continue
        st = str(getattr(proc, "status", "") or "").strip().lower()
        if st in ("running", "paused"):
            active += 1
    return active


def count_running_api_sessions() -> int:
    """Count turns currently tracked as running inside the gateway (0 when absent)."""
    api_count = 0
    rs = _load_sibling_module("running_sessions")
    if rs is not None:
        reg = getattr(rs, "_DEFAULT_REGISTRY", None) or getattr(rs, "default_registry", None)
        if reg is not None and callable(getattr(reg, "running", None)):
            try:
                api_count = len(reg.running())
            except Exception:
                api_count = 0

    metrics_count = 0
    sm = _load_sibling_module("session_metrics")
    if sm is not None:
        mreg = getattr(sm, "_DEFAULT_REGISTRY", None)
        if mreg is not None and callable(getattr(mreg, "live_count", None)):
            try:
                metrics_count = int(mreg.live_count())
            except Exception:
                metrics_count = 0

    return max(api_count, metrics_count)


def _busy_file(plugin_dir: Path) -> Path:
    return _state_dir(plugin_dir) / BUSY_FILE_NAME


def _loaded_marker_file(plugin_dir: Path) -> Path:
    return _state_dir(plugin_dir) / LOADED_MARKER_NAME


def _lock_file(plugin_dir: Path) -> Path:
    return _state_dir(plugin_dir) / LOCK_FILE_NAME


def _cancel_flag(plugin_dir: Path) -> Path:
    return _state_dir(plugin_dir) / CANCEL_FLAG_NAME


def write_busy_snapshot(
    root_plugin_dir: Path,
    *,
    running_sessions: Optional[int] = None,
    background_tasks: Optional[int] = None,
    cron_jobs: Optional[int] = None,
    delegations: Optional[int] = None,
) -> dict[str, Any]:
    """Write current in-gateway active work counts so the detached worker can wait without swapping."""
    runner_work = (
        _count_runner_active_work()
        if (running_sessions is None and background_tasks is None and cron_jobs is None and delegations is None)
        else ActiveWorkCounts()
    )
    rs_count = (
        max(count_running_api_sessions(), runner_work.chats)
        if running_sessions is None
        else max(0, int(running_sessions))
    )
    bg_count = (
        max(count_active_background_tasks(), runner_work.background_tasks)
        if background_tasks is None
        else max(0, int(background_tasks))
    )
    cron_count = runner_work.cron_jobs if cron_jobs is None else max(0, int(cron_jobs))
    deleg_count = runner_work.delegations if delegations is None else max(0, int(delegations))
    payload = {
        "pid": os.getpid(),
        "updated_at": time.time(),
        "running_sessions": rs_count,
        "background_tasks": bg_count,
        "cron_jobs": cron_count,
        "delegations": deleg_count,
    }
    try:
        _write_json_atomic(_busy_file(root_plugin_dir), payload)
    except OSError:
        pass
    return payload


def _read_busy_snapshot_detailed(root_plugin_dir: Path) -> ActiveWorkCounts:
    """Read fresh in-gateway active work counts from ``busy.json`` if available."""
    path = _busy_file(root_plugin_dir)
    if not path.is_file():
        return ActiveWorkCounts()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return ActiveWorkCounts()
    if not isinstance(data, dict):
        return ActiveWorkCounts()
    updated_at = float(data.get("updated_at") or 0)
    if time.time() - updated_at > BUSY_SNAPSHOT_MAX_AGE_SECS:
        return ActiveWorkCounts()
    pid = data.get("pid")
    if isinstance(pid, int) and pid > 0 and not _pid_alive(pid):
        return ActiveWorkCounts()
    return ActiveWorkCounts(
        chats=max(0, int(data.get("running_sessions") or 0)),
        background_tasks=max(0, int(data.get("background_tasks") or 0)),
        cron_jobs=max(0, int(data.get("cron_jobs") or 0)),
        delegations=max(0, int(data.get("delegations") or 0)),
    )


def _read_busy_snapshot(root_plugin_dir: Path) -> tuple[int, int]:
    """Read fresh in-gateway busy counts ``(running_sessions, background_tasks)`` if available."""
    counts = _read_busy_snapshot_detailed(root_plugin_dir)
    return counts.live_sessions_total, counts.background_tasks_total


def _probe_combined_busy(
    own_home: Path,
    own_plugin_dir: Path,
    *,
    expected_pid: Optional[int] = None,
    control_querier: Optional[Callable[[Path, str], Optional[dict[str, Any]]]] = None,
) -> ActiveWorkCounts:
    """Combine Hermes control-socket ``active-work`` (turns, crons, delegations, processes) with ``busy.json``."""
    from_file = _read_busy_snapshot_detailed(own_plugin_dir)
    from_sock = _query_control_socket_active_work(
        own_home,
        expected_pid=expected_pid,
        control_querier=control_querier,
    )
    if from_sock is None:
        return from_file
    return ActiveWorkCounts(
        chats=max(from_file.chats, from_sock.chats),
        background_tasks=max(from_file.background_tasks, from_sock.background_tasks),
        cron_jobs=max(from_file.cron_jobs, from_sock.cron_jobs),
        delegations=max(from_file.delegations, from_sock.delegations),
    )


def _start_busy_monitor(
    root_plugin_dir: Path,
    *,
    job_id: str,
    interval_secs: float = 1.5,
) -> Optional[threading.Thread]:
    """Keep ``busy.json`` fresh inside the running gateway for every non-final status of ``job_id``."""
    with _BUSY_MONITOR_LOCK:
        if job_id in _ACTIVE_BUSY_MONITOR_JOBS:
            return None
        _ACTIVE_BUSY_MONITOR_JOBS.add(job_id)

    def _loop() -> None:
        try:
            while True:
                time.sleep(interval_secs)
                st = _read_raw_state_file(root_plugin_dir)
                if (
                    not isinstance(st, dict)
                    or st.get("job_id") != job_id
                    or st.get("status") not in ACTIVE_STATUSES
                ):
                    return
                write_busy_snapshot(root_plugin_dir)
        finally:
            with _BUSY_MONITOR_LOCK:
                _ACTIVE_BUSY_MONITOR_JOBS.discard(job_id)

    thread = threading.Thread(target=_loop, name="iris-bridge-update-busy-monitor", daemon=True)
    thread.start()
    return thread


def resume_busy_monitor_if_updating(
    plugin_dir: Path = PLUGIN_DIR,
    *,
    own_home: Optional[Path] = None,
) -> bool:
    """Resume refreshing ``busy.json`` in a newly started gateway while an update worker is still active."""
    try:
        hermes_home = resolve_own_hermes_home(plugin_dir, process_home=own_home)
        root_dir = _resolve_state_plugin_dir(plugin_dir, hermes_home)
    except UpdateError:
        root_dir = plugin_dir
    data = _read_raw_state_file(root_dir)
    if not isinstance(data, dict) or data.get("status") not in ACTIVE_STATUSES:
        return False
    job_id = data.get("job_id")
    if not isinstance(job_id, str) or not job_id:
        return False
    if not _is_worker_alive(data):
        return False
    write_busy_snapshot(root_dir)
    _start_busy_monitor(root_dir, job_id=job_id)
    return True


def record_plugin_loaded(
    plugin_dir: Path = PLUGIN_DIR,
    *,
    version: Optional[str] = None,
    fingerprint: Optional[str] = None,
    loaded_at: Optional[float] = None,
) -> Optional[Path]:
    """Write ``<plugin_dir>/.iris-update/loaded.json`` once ``register()`` completes successfully.

    Writes strictly inside ``plugin_dir`` (never walking up to a parent root) so separate gateways
    sharing one Hermes folder never overwrite each other's load markers.
    """
    target_dir = plugin_dir
    use_loaded_globals = False
    try:
        use_loaded_globals = target_dir.resolve() == PLUGIN_DIR.resolve()
    except OSError:
        pass
    ver = version
    fp = fingerprint
    if ver is None and use_loaded_globals and _BRIDGE_INFO:
        ver = getattr(_BRIDGE_INFO, "_LOADED_VERSION", None)
    if fp is None and use_loaded_globals and _BRIDGE_INFO:
        fp = getattr(_BRIDGE_INFO, "_LOADED_FINGERPRINT", None)
    if not ver and _BRIDGE_INFO:
        ver = _BRIDGE_INFO.read_plugin_version(target_dir)
    if not fp and _BRIDGE_INFO:
        fp = _BRIDGE_INFO.compute_code_fingerprint(target_dir)

    marker_path = _loaded_marker_file(target_dir)
    payload = {
        "version": ver,
        "fingerprint": fp,
        "pid": os.getpid(),
        "loaded_at": float(time.time() if loaded_at is None else loaded_at),
    }
    try:
        _write_json_atomic(marker_path, payload)
        return marker_path
    except OSError:
        return None


def _read_loaded_marker(root_plugin_dir: Path) -> Optional[dict[str, Any]]:
    path = _loaded_marker_file(root_plugin_dir)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _read_latest_loaded_marker(candidate_dirs: list[Path]) -> Optional[dict[str, Any]]:
    """Return the most recently written loaded marker across ``candidate_dirs``."""
    best: Optional[dict[str, Any]] = None
    best_time = -1.0
    for d in candidate_dirs:
        marker = _read_loaded_marker(d)
        if marker is None:
            continue
        t = float(marker.get("loaded_at") or 0.0)
        if best is None or t >= best_time:
            best = marker
            best_time = t
    return best


# ---------------------------------------------------------------------------
# Restart & detach capability detection (systemd / Windows Job / launchd)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SystemdUnitInfo:
    unit_name: str
    scope: str  # "system" | "user"
    main_pid: Optional[int]
    active_state: str
    sub_state: str
    load_state: str
    restart_policy: str
    restart_prevent_exit_status: str
    restart_force_exit_status: str
    success_exit_status: str
    n_restarts: int = 0
    start_limit_burst: Optional[int] = None
    fragment_path: str = ""
    result: str = ""


@dataclass(frozen=True)
class RestartPlan:
    can_restart: bool
    strategy: Optional[str] = None  # "systemd_inband" | "hermes_cli"
    reason: Optional[str] = None
    hermes_bin: Optional[str] = None
    unit_name: Optional[str] = None
    unit_scope: Optional[str] = None  # "system" | "user"
    detach_mode: str = "direct"  # "systemd_user_service" | "systemd_system_service" | "direct"
    main_pid: Optional[int] = None
    n_restarts: int = 0


def parse_systemd_cgroup_unit(cgroup_text: Optional[str] = None) -> Optional[tuple[str, str]]:
    """Parse ``/proc/self/cgroup`` and return ``(scope, unit_name)`` if inside a systemd ``.service``.

    - User services (e.g. ``.../user@1000.service/app.slice/my-gateway.service``) return
      ``("user", "my-gateway.service")``.
    - System services (e.g. ``/system.slice/my-gateway.service``) return
      ``("system", "my-gateway.service")``.
    - Non-service scopes (e.g. ``.../user@1000.service/session-2.scope``) return ``None``.
    """
    if cgroup_text is None:
        if not sys.platform.startswith("linux"):
            return None
        try:
            cgroup_text = Path("/proc/self/cgroup").read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None

    # Prefer unified cgroup v2 (`0::...`), then `name=systemd:...`, then any `.service` line.
    ordered_paths: list[str] = []
    fallback_paths: list[str] = []
    for line in cgroup_text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        parts = stripped.split(":", 2)
        if len(parts) == 3:
            hier, ctrl, path = parts[0], parts[1], parts[2].strip()
            if hier == "0" and ctrl == "":
                ordered_paths.insert(0, path)
            elif "systemd" in ctrl:
                ordered_paths.append(path)
            else:
                fallback_paths.append(path)
        else:
            fallback_paths.append(stripped)

    for path in ordered_paths + fallback_paths:
        segments = [seg for seg in path.split("/") if seg]
        user_mgr_idx: Optional[int] = None
        for idx, seg in enumerate(segments):
            if USER_MANAGER_UNIT_RE.match(seg):
                user_mgr_idx = idx
                break
        if user_mgr_idx is not None:
            after = [seg for seg in segments[user_mgr_idx + 1 :] if seg.endswith(".service")]
            if not after:
                continue
            unit_name = after[-1]
            if UNIT_NAME_RE.match(unit_name):
                return ("user", unit_name)
            continue
        service_segs = [seg for seg in segments if seg.endswith(".service")]
        if service_segs:
            unit_name = service_segs[-1]
            if UNIT_NAME_RE.match(unit_name):
                return ("system", unit_name)
    return None


def _linux_systemd_service_scope(cgroup_text: Optional[str] = None) -> Optional[str]:
    """Return ``"user"`` or ``"system"`` if running inside a Linux systemd ``.service`` cgroup."""
    parsed = parse_systemd_cgroup_unit(cgroup_text)
    return parsed[0] if parsed is not None else None


def _secure_user_runtime_dir(path: Path, uid: int) -> bool:
    """True only when ``path`` is a real absolute directory owned by ``uid`` and not group/world-writable."""
    try:
        st = path.lstat()
        return (
            path.is_absolute()
            and stat.S_ISDIR(st.st_mode)
            and st.st_uid == uid
            and (st.st_mode & 0o022) == 0
        )
    except OSError:
        return False


def systemd_user_bus_env(
    base_env: Optional[dict[str, str]] = None,
    *,
    uid: Optional[int] = None,
    runtime_dir_override: Optional[Path] = None,
) -> Optional[dict[str, str]]:
    """Build an environment pointing at this user's running ``user@<uid>.service`` D-Bus socket.

    System services with ``User=<someone>`` do not inherit ``XDG_RUNTIME_DIR`` or
    ``DBUS_SESSION_BUS_ADDRESS``. When lingering is enabled and ``/run/user/<uid>/bus`` is present
    and owned by this user, deriving both variables lets ``systemd-run --user --collect`` spawn a
    transient service under ``user@<uid>.service`` without root. Returns ``None`` when the user
    runtime directory or bus socket is absent or untrusted.
    """
    env = dict(os.environ if base_env is None else base_env)
    if runtime_dir_override is None:
        if not sys.platform.startswith("linux") or not hasattr(os, "getuid"):
            return None
        eff_uid = os.getuid() if uid is None else uid
        configured = env.get("XDG_RUNTIME_DIR", "").strip()
        if configured and _secure_user_runtime_dir(Path(configured), eff_uid):
            runtime_dir = Path(configured)
        else:
            runtime_dir = Path(f"/run/user/{eff_uid}")
            if not _secure_user_runtime_dir(runtime_dir, eff_uid):
                return None
    else:
        eff_uid = (os.getuid() if hasattr(os, "getuid") else 0) if uid is None else uid
        runtime_dir = Path(runtime_dir_override)
        if not runtime_dir.is_dir() or runtime_dir.is_symlink():
            return None

    bus_path = runtime_dir / "bus"
    try:
        bus_st = bus_path.lstat()
    except OSError:
        return None
    if runtime_dir_override is None:
        if not stat.S_ISSOCK(bus_st.st_mode) or bus_st.st_uid != eff_uid:
            return None
    env["XDG_RUNTIME_DIR"] = str(runtime_dir)
    env["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path={bus_path}"
    return env


def systemd_user_manager_available(
    *,
    env_provider: Callable[[], Optional[dict[str, str]]] = systemd_user_bus_env,
    systemctl_finder: Callable[[], Optional[str]] = lambda: shutil.which("systemctl"),
    runner: Optional[Callable[..., Any]] = None,
    use_cache: bool = True,
) -> tuple[bool, Optional[str]]:
    """Verify the user's systemd service manager (``user@<uid>.service``) is running and reachable."""
    global _USER_MANAGER_PROBE_CACHE
    use_default = (
        use_cache
        and env_provider is systemd_user_bus_env
        and runner is None
    )
    if use_default:
        with _USER_MANAGER_PROBE_LOCK:
            cached_at, cached_ok, cached_reason = _USER_MANAGER_PROBE_CACHE
            if cached_at > 0.0 and (time.monotonic() - cached_at) < USER_MANAGER_PROBE_TTL_SECS:
                return cached_ok, cached_reason

    user_env = env_provider()
    if user_env is None:
        reason = (
            "This gateway runs under systemd, but no running user systemd manager was found "
            "(the user runtime bus under /run/user/<uid>/bus is absent). Enable lingering for "
            "this user (for example: sudo loginctl enable-linger <user>) or update the plugin manually on this host."
        )
        if use_default:
            with _USER_MANAGER_PROBE_LOCK:
                _USER_MANAGER_PROBE_CACHE = (time.monotonic(), False, reason)
        return False, reason

    systemctl_bin = systemctl_finder()
    if systemctl_bin:
        run_fn = runner or subprocess.run
        try:
            proc = run_fn(
                [systemctl_bin, "--user", "show", "--property=Version"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=5.0,
                env=user_env,
                check=False,
            )
            if getattr(proc, "returncode", 1) != 0:
                err = (getattr(proc, "stderr", "") or "").strip()
                detail = f" ({err[:140]})" if err else ""
                reason = (
                    f"The user systemd manager is not reachable{detail}. "
                    "Enable lingering for this user or update the plugin manually on this host."
                )
                if use_default:
                    with _USER_MANAGER_PROBE_LOCK:
                        _USER_MANAGER_PROBE_CACHE = (time.monotonic(), False, reason)
                return False, reason
        except Exception as exc:
            reason = f"Could not reach the user systemd manager ({exc}). Update the plugin manually on this host."
            if use_default:
                with _USER_MANAGER_PROBE_LOCK:
                    _USER_MANAGER_PROBE_CACHE = (time.monotonic(), False, reason)
            return False, reason

    if use_default:
        with _USER_MANAGER_PROBE_LOCK:
            _USER_MANAGER_PROBE_CACHE = (time.monotonic(), True, None)
    return True, None


def parse_systemctl_show_output(text: str, *, unit_name: str, scope: str) -> SystemdUnitInfo:
    """Parse ``systemctl show`` ``Key=Value`` output into :class:`SystemdUnitInfo`."""
    props: dict[str, str] = {}
    for raw_line in text.splitlines():
        if "=" not in raw_line:
            continue
        key, val = raw_line.split("=", 1)
        props[key.strip()] = val.strip()

    def _opt_int(key: str) -> Optional[int]:
        raw = props.get(key, "").strip()
        if not raw or not raw.isdigit():
            return None
        val = int(raw)
        return val if val > 0 else None

    raw_nrestarts = props.get("NRestarts", "0").strip()
    n_restarts = int(raw_nrestarts) if raw_nrestarts.isdigit() else 0

    return SystemdUnitInfo(
        unit_name=props.get("Id") or unit_name,
        scope=scope,
        main_pid=_opt_int("MainPID"),
        active_state=props.get("ActiveState", ""),
        sub_state=props.get("SubState", ""),
        load_state=props.get("LoadState", ""),
        restart_policy=props.get("Restart", ""),
        restart_prevent_exit_status=props.get("RestartPreventExitStatus", ""),
        restart_force_exit_status=props.get("RestartForceExitStatus", ""),
        success_exit_status=props.get("SuccessExitStatus", ""),
        n_restarts=n_restarts,
        start_limit_burst=_opt_int("StartLimitBurst"),
        fragment_path=props.get("FragmentPath", ""),
        result=props.get("Result", ""),
    )


def inspect_systemd_unit(
    unit_name: str,
    scope: str,
    *,
    systemctl_finder: Callable[[], Optional[str]] = lambda: shutil.which("systemctl"),
    user_env_provider: Callable[[], Optional[dict[str, str]]] = systemd_user_bus_env,
    runner: Optional[Callable[..., Any]] = None,
) -> Optional[SystemdUnitInfo]:
    """Read-only ``systemctl show`` for ``unit_name`` in ``scope`` (never uses ``sudo``)."""
    if not UNIT_NAME_RE.match(unit_name) or scope not in ("system", "user"):
        return None
    systemctl_bin = systemctl_finder()
    if not systemctl_bin:
        return None
    cmd = [systemctl_bin]
    env: Optional[dict[str, str]] = None
    if scope == "user":
        env = user_env_provider()
        if env is None:
            return None
        cmd.append("--user")
    cmd.extend(["show", unit_name, "--no-pager", f"--property={','.join(SYSTEMD_SHOW_PROPERTIES)}"])
    run_fn = runner or subprocess.run
    try:
        proc = run_fn(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=5.0,
            env=env,
            check=False,
        )
    except Exception:
        return None
    if getattr(proc, "returncode", 1) != 0:
        return None
    return parse_systemctl_show_output(getattr(proc, "stdout", "") or "", unit_name=unit_name, scope=scope)


def _parse_exit_status_tokens(raw: str) -> set[str]:
    tokens: set[str] = set()
    for part in (raw or "").split():
        tok = part.strip().upper()
        if tok:
            tokens.add(tok)
    return tokens


def unit_restarts_on_exit_75(info: SystemdUnitInfo) -> bool:
    """Return True iff systemd will restart ``info`` when its main process exits with code 75 (EX_TEMPFAIL)."""
    prevent = _parse_exit_status_tokens(info.restart_prevent_exit_status)
    if "75" in prevent or "TEMPFAIL" in prevent or "EX_TEMPFAIL" in prevent:
        return False
    force = _parse_exit_status_tokens(info.restart_force_exit_status)
    if "75" in force or "TEMPFAIL" in force or "EX_TEMPFAIL" in force:
        return True
    restart = (info.restart_policy or "").strip().lower()
    success = _parse_exit_status_tokens(info.success_exit_status)
    is_success_75 = "75" in success or "TEMPFAIL" in success or "EX_TEMPFAIL" in success
    if restart == "always":
        return True
    if restart == "on-failure":
        return not is_success_75
    if restart == "on-success":
        return is_success_75
    return False


def read_process_start_time(pid: int, *, proc_stat_reader: Optional[Callable[[int], Optional[str]]] = None) -> Optional[int]:
    """Read kernel ``starttime`` (field 22 of ``/proc/<pid>/stat``) to detect PID reuse on Linux."""
    if not isinstance(pid, int) or pid <= 0:
        return None
    if proc_stat_reader is not None:
        raw = proc_stat_reader(pid)
    else:
        if not sys.platform.startswith("linux"):
            return None
        try:
            raw = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None
    if not raw:
        return None
    rparen = raw.rfind(")")
    if rparen < 0:
        return None
    fields = raw[rparen + 1 :].split()
    # Field 3 is fields[0] (state); field 22 is fields[19] (starttime in clock ticks since boot).
    if len(fields) <= 19:
        return None
    try:
        return int(fields[19])
    except ValueError:
        return None


def verify_gateway_process_identity(
    expected_pid: int,
    expected_start_time: Optional[int],
    *,
    unit_name: Optional[str] = None,
    unit_scope: Optional[str] = None,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    start_time_reader: Callable[[int], Optional[int]] = read_process_start_time,
    pid_alive_fn: Optional[Callable[[Any], bool]] = None,
) -> tuple[bool, Optional[str]]:
    """Verify ``expected_pid`` is STILL the exact gateway process before sending any signal."""
    alive_fn = pid_alive_fn or _pid_alive
    if not isinstance(expected_pid, int) or expected_pid <= 1:
        return False, "No valid gateway process id was recorded."
    if not alive_fn(expected_pid):
        return False, f"Gateway process {expected_pid} is no longer running."
    if expected_start_time is not None:
        actual_start = start_time_reader(expected_pid)
        if actual_start is None or actual_start != expected_start_time:
            return (
                False,
                f"Process id {expected_pid} no longer belongs to the original gateway (start time changed).",
            )
    if unit_name and unit_scope:
        info = unit_inspector(unit_name, unit_scope)
        if info is None:
            return False, f"Could not inspect systemd unit '{unit_name}' before signalling."
        if info.main_pid != expected_pid:
            return (
                False,
                f"Systemd unit '{unit_name}' MainPID changed (expected {expected_pid}, found {info.main_pid}).",
            )
    return True, None


def _is_hermes_recognized_systemd_unit(unit_name: str, scope: str, own_home: Optional[Path] = None) -> bool:
    """Return True only when Hermes itself recognises ``unit_name`` at ``scope`` as its installed service."""
    _ = own_home
    if scope == "system" and hasattr(os, "geteuid") and os.geteuid() != 0:
        return False
    try:
        import hermes_cli.gateway as hg

        svc_name = hg.get_service_name()
        if f"{svc_name}.service" != unit_name:
            return False
        unit_path = hg.get_systemd_unit_path(system=(scope == "system"))
        if not unit_path.is_file():
            return False
        installed_fn = getattr(hg, "_systemd_unit_installed", None)
        if callable(installed_fn) and not installed_fn():
            return False
        return True
    except Exception:
        pass
    # Conservative fallback when hermes_cli is not importable: only the default canonical unit file.
    if unit_name != "hermes-gateway.service":
        return False
    if scope == "system":
        return Path("/etc/systemd/system/hermes-gateway.service").is_file()
    xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
    base = Path(xdg) if xdg else (Path.home() / ".config")
    return (base / "systemd" / "user" / "hermes-gateway.service").is_file()


def _windows_job_blocks_breakaway() -> bool:
    """Return True on Windows if inside a kill-on-close Job Object that forbids breakaway."""
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.argtypes = []
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.IsProcessInJob.argtypes = [wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)]
        kernel32.IsProcessInJob.restype = wintypes.BOOL
        kernel32.QueryInformationJobObject.argtypes = [
            wintypes.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
        ]
        kernel32.QueryInformationJobObject.restype = wintypes.BOOL

        proc = kernel32.GetCurrentProcess()
        in_job = wintypes.BOOL(0)
        if not kernel32.IsProcessInJob(proc, None, ctypes.byref(in_job)) or not in_job.value:
            return False

        # JOBOBJECT_BASIC_LIMIT_INFORMATION + IO_COUNTERS + extended fields.
        class _BasicLimit(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class _IoCounters(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_uint64),
                ("WriteOperationCount", ctypes.c_uint64),
                ("OtherOperationCount", ctypes.c_uint64),
                ("ReadTransferCount", ctypes.c_uint64),
                ("WriteTransferCount", ctypes.c_uint64),
                ("OtherTransferCount", ctypes.c_uint64),
            ]

        class _ExtendedLimit(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", _BasicLimit),
                ("IoInfo", _IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        JobObjectExtendedLimitInformation = 9
        JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800
        JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK = 0x00001000
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000

        info = _ExtendedLimit()
        ret_len = wintypes.DWORD(0)
        ok = kernel32.QueryInformationJobObject(
            None,
            JobObjectExtendedLimitInformation,
            ctypes.byref(info),
            ctypes.sizeof(info),
            ctypes.byref(ret_len),
        )
        if not ok:
            return False
        flags = int(info.BasicLimitInformation.LimitFlags)
        kill_on_close = bool(flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)
        can_breakaway = bool(flags & (JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK))
        return kill_on_close and not can_breakaway
    except Exception:
        return False


def _detach_capability(
    *,
    systemd_scope_fn: Callable[[], Optional[str]] = _linux_systemd_service_scope,
    systemd_run_finder: Callable[[], Optional[str]] = lambda: shutil.which("systemd-run"),
    user_manager_checker: Callable[[], tuple[bool, Optional[str]]] = systemd_user_manager_available,
    windows_blocked_fn: Callable[[], bool] = _windows_job_blocks_breakaway,
    euid_fn: Optional[Callable[[], int]] = None,
) -> tuple[bool, Optional[str]]:
    """Verify the worker can outlive the gateway under the active service manager."""
    scope = systemd_scope_fn()
    if scope is not None:
        if systemd_run_finder() is None:
            return (
                False,
                "This gateway runs inside a systemd service and systemd-run was not found to launch an independent update worker. Update the plugin manually on this host.",
            )
        euid = euid_fn() if euid_fn is not None else (os.geteuid() if hasattr(os, "geteuid") else 0)
        if scope == "user" or (scope == "system" and euid != 0):
            mgr_ok, mgr_reason = user_manager_checker()
            if not mgr_ok:
                return False, mgr_reason
    if windows_blocked_fn():
        return (
            False,
            "This gateway runs inside a Windows service job that blocks detached update workers. Update the plugin manually on this host.",
        )
    return True, None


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


def resolve_restart_plan(
    *,
    own_home: Optional[Path] = None,
    gateway_pid: Optional[int] = None,
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
    cgroup_unit_fn: Callable[[], Optional[tuple[str, str]]] = parse_systemd_cgroup_unit,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    systemd_run_finder: Callable[[], Optional[str]] = _find_systemd_run,
    user_manager_checker: Callable[[], tuple[bool, Optional[str]]] = systemd_user_manager_available,
    hermes_unit_recognizer: Callable[[str, str, Optional[Path]], bool] = _is_hermes_recognized_systemd_unit,
    windows_blocked_fn: Callable[[], bool] = _windows_job_blocks_breakaway,
    detach_checker: Optional[Callable[[], tuple[bool, Optional[str]]]] = None,
    euid_fn: Optional[Callable[[], int]] = None,
) -> RestartPlan:
    """Determine how this gateway can safely detach its update worker and restart under its supervisor."""
    pid = os.getpid() if gateway_pid is None else gateway_pid
    euid = euid_fn() if euid_fn is not None else (os.geteuid() if hasattr(os, "geteuid") else 0)
    cgroup_unit = cgroup_unit_fn()

    if cgroup_unit is not None:
        scope, unit_name = cgroup_unit
        if detach_checker is not None:
            can_detach, detach_reason = detach_checker()
            if not can_detach:
                return RestartPlan(can_restart=False, reason=detach_reason, unit_name=unit_name, unit_scope=scope)
            detach_mode = "systemd_system_service" if (scope == "system" and euid == 0) else "systemd_user_service"
        else:
            if systemd_run_finder() is None:
                return RestartPlan(
                    can_restart=False,
                    reason=(
                        "This gateway runs inside a systemd service and systemd-run was not found to launch "
                        "an independent update worker. Update the plugin manually on this host."
                    ),
                    unit_name=unit_name,
                    unit_scope=scope,
                )
            if scope == "user" or (scope == "system" and euid != 0):
                mgr_ok, mgr_reason = user_manager_checker()
                if not mgr_ok:
                    return RestartPlan(can_restart=False, reason=mgr_reason, unit_name=unit_name, unit_scope=scope)
                detach_mode = "systemd_user_service"
            else:
                detach_mode = "systemd_system_service"

        info = unit_inspector(unit_name, scope)
        if info is None or (info.load_state and info.load_state != "loaded"):
            return RestartPlan(
                can_restart=False,
                reason=(
                    f"Could not inspect systemd unit '{unit_name}' to verify how this gateway is supervised. "
                    "Update the plugin manually on this host."
                ),
                unit_name=unit_name,
                unit_scope=scope,
            )
        if info.main_pid != pid:
            return RestartPlan(
                can_restart=False,
                reason=(
                    f"This gateway (PID {pid}) is not the MainPID of systemd unit '{unit_name}' "
                    f"(MainPID={info.main_pid or 'none'}), so it cannot safely restart itself. "
                    "Update the plugin manually on this host."
                ),
                unit_name=unit_name,
                unit_scope=scope,
            )

        hermes_bin = hermes_finder()
        # Keep `hermes gateway restart` ONLY when Hermes itself recognises this exact unit and can operate it.
        if (
            hermes_bin is not None
            and not (scope == "system" and euid != 0)
            and hermes_unit_recognizer(unit_name, scope, own_home)
        ):
            return RestartPlan(
                can_restart=True,
                strategy="hermes_cli",
                hermes_bin=hermes_bin,
                unit_name=unit_name,
                unit_scope=scope,
                detach_mode=detach_mode,
                main_pid=info.main_pid,
                n_restarts=info.n_restarts,
            )

        # Custom systemd unit (Case 1 non-root system service, Case 2 custom user unit, etc.):
        # never use `hermes gateway restart`; use Hermes's in-band restart (control socket / SIGUSR1 -> exit 75).
        if not unit_restarts_on_exit_75(info):
            return RestartPlan(
                can_restart=False,
                reason=(
                    f"Systemd unit '{unit_name}' is not configured to restart automatically after exit code 75 "
                    f"(Restart={info.restart_policy or 'no'}). Update the plugin manually on this host."
                ),
                unit_name=unit_name,
                unit_scope=scope,
            )
        return RestartPlan(
            can_restart=True,
            strategy="systemd_inband",
            hermes_bin=hermes_bin,
            unit_name=unit_name,
            unit_scope=scope,
            detach_mode=detach_mode,
            main_pid=info.main_pid,
            n_restarts=info.n_restarts,
        )

    # Non-systemd environments (Windows, macOS launchd, manual Linux): keep `hermes gateway restart`.
    hermes_bin = hermes_finder()
    if hermes_bin is None:
        return RestartPlan(
            can_restart=False,
            reason="Cannot restart this gateway automatically (the hermes command was not found on this host).",
        )
    if detach_checker is not None:
        can_detach, detach_reason = detach_checker()
        if not can_detach:
            return RestartPlan(can_restart=False, reason=detach_reason)
    elif windows_blocked_fn():
        return RestartPlan(
            can_restart=False,
            reason="This gateway runs inside a Windows service job that blocks detached update workers. Update the plugin manually on this host.",
        )
    return RestartPlan(can_restart=True, strategy="hermes_cli", hermes_bin=hermes_bin, detach_mode="direct")


def restart_capability(
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
    *,
    detach_checker: Optional[Callable[[], tuple[bool, Optional[str]]]] = None,
    cgroup_unit_fn: Callable[[], Optional[tuple[str, str]]] = parse_systemd_cgroup_unit,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    systemd_run_finder: Callable[[], Optional[str]] = lambda: shutil.which("systemd-run"),
    user_manager_checker: Callable[[], tuple[bool, Optional[str]]] = systemd_user_manager_available,
    hermes_unit_recognizer: Callable[[str, str, Optional[Path]], bool] = _is_hermes_recognized_systemd_unit,
    windows_blocked_fn: Callable[[], bool] = _windows_job_blocks_breakaway,
    euid_fn: Optional[Callable[[], int]] = None,
) -> tuple[bool, Optional[str]]:
    """Return ``(can_restart, reason_if_not)``."""
    plan = resolve_restart_plan(
        hermes_finder=hermes_finder,
        detach_checker=detach_checker,
        cgroup_unit_fn=cgroup_unit_fn,
        unit_inspector=unit_inspector,
        systemd_run_finder=systemd_run_finder,
        user_manager_checker=user_manager_checker,
        hermes_unit_recognizer=hermes_unit_recognizer,
        windows_blocked_fn=windows_blocked_fn,
        euid_fn=euid_fn,
    )
    return plan.can_restart, plan.reason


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
            from ctypes import wintypes

            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
            kernel32.GetExitCodeProcess.restype = wintypes.BOOL
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL

            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return False
            try:
                exit_code = wintypes.DWORD()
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
    swapped = bool(raw.get("swapped"))
    out: dict[str, Any] = {
        "status": status,
        "job_id": raw.get("job_id"),
        "channel": raw.get("channel"),
        "from_version": raw.get("from_version"),
        "to_version": raw.get("to_version"),
        "message": raw.get("message"),
        "live_sessions": raw.get("live_sessions"),
        "background_tasks": raw.get("background_tasks"),
        "can_interrupt": status == "waiting_for_idle",
        "can_cancel": status in CANCELLABLE_STATUSES and not swapped,
        "updated_at": raw.get("updated_at"),
    }
    return out


def _read_raw_state_file(root_dir: Path) -> Optional[dict[str, Any]]:
    path = _state_file(root_dir)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _is_worker_alive(
    data: dict[str, Any],
    *,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
) -> bool:
    worker_pid = data.get("worker_pid")
    if isinstance(worker_pid, int) and worker_pid > 0 and _pid_alive(worker_pid):
        return True
    worker_unit = data.get("worker_unit")
    worker_unit_scope = data.get("worker_unit_scope")
    if isinstance(worker_unit, str) and worker_unit and worker_unit_scope in ("user", "system"):
        info = unit_inspector(worker_unit, worker_unit_scope)
        if info is not None and info.active_state in ("active", "activating"):
            return True
    return False


def reconcile_interrupted_update(
    plugin_dir: Path = PLUGIN_DIR,
    *,
    loaded_version: Optional[str] = None,
    loaded_fingerprint: Optional[str] = None,
    force_dead_worker: bool = False,
    own_home: Optional[Path] = None,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
) -> Optional[dict[str, Any]]:
    """Reconcile an active update whose detached worker died unexpectedly.

    - If the running gateway already loaded ``to_fingerprint``, mark ``updated`` and clean up.
    - If cancelled before swapping, mark ``cancelled`` and clean up.
    - If backups exist for swapped targets, actually restore every target from backup and mark
      ``failed_restored`` (never claim ``failed_restored`` unless restoration actually happened).
    - If no backup exists to restore, mark ``failed`` honestly.
    """
    try:
        hermes_home = resolve_own_hermes_home(plugin_dir, process_home=own_home)
        root_dir = _resolve_state_plugin_dir(plugin_dir, hermes_home)
    except UpdateError:
        root_dir = plugin_dir

    path = _state_file(root_dir)
    data = _read_raw_state_file(root_dir)
    if data is None:
        return None

    status = data.get("status")
    worker_pid = data.get("worker_pid")
    worker_unit = data.get("worker_unit")
    started_at = float(data.get("started_at") or 0)
    if status not in ACTIVE_STATUSES:
        return data
    if not force_dead_worker:
        if (not worker_pid and not worker_unit) or _is_worker_alive(data, unit_inspector=unit_inspector):
            return data
        # Allow a brief startup grace window only before the worker transitions past queued/downloading.
        if status in ("downloading", "queued") and (time.time() - started_at <= 3.0):
            return data

    targets = [Path(p) for p in data.get("targets") or [] if isinstance(p, str)] or [root_dir]
    to_ver = data.get("to_version")
    to_fp = data.get("to_fingerprint")
    from_ver = data.get("from_version")

    marker = _read_latest_loaded_marker(_marker_candidate_dirs(root_dir, targets))
    eff_ver = loaded_version or (marker.get("version") if marker else None) or (
        getattr(_BRIDGE_INFO, "_LOADED_VERSION", None) if _BRIDGE_INFO else None
    )
    eff_fp = loaded_fingerprint or (marker.get("fingerprint") if marker else None) or (
        getattr(_BRIDGE_INFO, "_LOADED_FINGERPRINT", None) if _BRIDGE_INFO else None
    )

    # Case 1: The new plugin actually loaded and is running cleanly.
    if to_fp and eff_fp == to_fp and (not to_ver or eff_ver == to_ver):
        _cleanup_work_artifacts(root_dir, targets)
        prev_label = f" from v{from_ver}" if from_ver else ""
        data["status"] = "updated"
        data["message"] = f"Updated bridge plugin{prev_label} to v{to_ver}."
        data["updated_at"] = int(time.time())
        try:
            _write_json_atomic(path, data)
        except OSError:
            pass
        return data

    # Case 2: Files were never swapped yet (cancelled or died during download/wait before swap).
    if not data.get("swapped"):
        was_cancelled = _cancel_flag(root_dir).is_file()
        _cleanup_work_artifacts(root_dir, targets)
        if was_cancelled:
            data["status"] = "cancelled"
            data["message"] = "Bridge plugin update cancelled. The previous bridge plugin was kept."
        else:
            data["status"] = "failed_restored"
            data["message"] = (
                "The bridge plugin update worker stopped before changing any installed files. "
                "The previous bridge plugin is still in place."
            )
        data["updated_at"] = int(time.time())
        try:
            _write_json_atomic(path, data)
        except OSError:
            pass
        return data

    # Case 3: Files were swapped; actually restore every target from its backup before reporting.
    restored_any = False
    all_restored = True
    for target in targets:
        if restore_plugin_dir(target):
            restored_any = True
        else:
            all_restored = False

    _cleanup_work_artifacts(root_dir, targets)
    prev_label = f"v{from_ver}" if from_ver else "previous version"
    if restored_any and all_restored:
        data["status"] = "failed_restored"
        data["message"] = (
            f"The bridge plugin update worker stopped unexpectedly after swapping files. "
            f"The {prev_label} bridge plugin files were restored from backup; restart the gateway if needed."
        )
    else:
        data["status"] = "failed"
        data["message"] = (
            "The bridge plugin update worker stopped unexpectedly and no complete backup was found to restore automatically. "
            "Update or reinstall the plugin manually on this host."
        )
    data["updated_at"] = int(time.time())
    try:
        _write_json_atomic(path, data)
    except OSError:
        pass
    return data


def read_update_state(
    plugin_dir: Path = PLUGIN_DIR,
    *,
    own_home: Optional[Path] = None,
) -> Optional[dict[str, Any]]:
    """Read durable update state from ``<own_plugin_dir>/.iris-update/state.json``."""
    return reconcile_interrupted_update(plugin_dir, own_home=own_home)


def evaluate_self_update_capability(
    plugin_dir: Path = PLUGIN_DIR,
    *,
    own_home: Optional[Path] = None,
    served_profiles: Optional[Any] = None,
    gateway_pid: Optional[int] = None,
    runner: Any = None,
    control_querier: Optional[Callable[[Path, str], Optional[dict[str, Any]]]] = None,
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
    detach_checker: Optional[Callable[[], tuple[bool, Optional[str]]]] = None,
    cgroup_unit_fn: Callable[[], Optional[tuple[str, str]]] = parse_systemd_cgroup_unit,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    systemd_run_finder: Callable[[], Optional[str]] = _find_systemd_run,
    user_manager_checker: Callable[[], tuple[bool, Optional[str]]] = systemd_user_manager_available,
    hermes_unit_recognizer: Callable[[str, str, Optional[Path]], bool] = _is_hermes_recognized_systemd_unit,
    windows_blocked_fn: Callable[[], bool] = _windows_job_blocks_breakaway,
    euid_fn: Optional[Callable[[], int]] = None,
) -> tuple[bool, Optional[str], Optional[RestartPlan], list[Path]]:
    """Verify BOTH unambiguous plugin ownership AND safe supervisor restart + worker detachment."""
    try:
        resolved_home = resolve_own_hermes_home(plugin_dir, process_home=own_home)
        targets = discover_target_plugin_dirs(
            plugin_dir,
            own_home=resolved_home,
            served_profiles=served_profiles,
            gateway_pid=gateway_pid,
            runner=runner,
            control_querier=control_querier,
        )
    except UpdateError as exc:
        return False, exc.message, None, []
    if not targets:
        return False, "No enabled iris-gateway-bridge plugin folder was found to update.", None, []

    plan = resolve_restart_plan(
        own_home=resolved_home,
        gateway_pid=gateway_pid,
        hermes_finder=hermes_finder,
        detach_checker=detach_checker,
        cgroup_unit_fn=cgroup_unit_fn,
        unit_inspector=unit_inspector,
        systemd_run_finder=systemd_run_finder,
        user_manager_checker=user_manager_checker,
        hermes_unit_recognizer=hermes_unit_recognizer,
        windows_blocked_fn=windows_blocked_fn,
        euid_fn=euid_fn,
    )
    if not plan.can_restart:
        return False, plan.reason, plan, targets
    return True, None, plan, targets


def public_capability_and_state(
    plugin_dir: Path = PLUGIN_DIR,
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
    *,
    own_home: Optional[Path] = None,
    served_profiles: Optional[Any] = None,
    gateway_pid: Optional[int] = None,
    cgroup_unit_fn: Callable[[], Optional[tuple[str, str]]] = parse_systemd_cgroup_unit,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    systemd_run_finder: Callable[[], Optional[str]] = _find_systemd_run,
    user_manager_checker: Callable[[], tuple[bool, Optional[str]]] = systemd_user_manager_available,
    hermes_unit_recognizer: Callable[[str, str, Optional[Path]], bool] = _is_hermes_recognized_systemd_unit,
    euid_fn: Optional[Callable[[], int]] = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    """Summary embedded in ``bridge_info.bridge_meta()`` for approvals and status calls.

    Caches the default live capability probe for ``CAPABILITY_PROBE_TTL_SECS`` so frequent
    approvals/status polls do not re-run ``systemctl show`` or control-socket probes on every
    request. Update state is always read fresh so live progress transitions appear immediately.
    """
    use_default_cache = (
        use_cache
        and own_home is None
        and served_profiles is None
        and gateway_pid is None
        and hermes_finder is find_hermes_cli
        and cgroup_unit_fn is parse_systemd_cgroup_unit
        and unit_inspector is inspect_systemd_unit
        and systemd_run_finder is _find_systemd_run
        and user_manager_checker is systemd_user_manager_available
        and hermes_unit_recognizer is _is_hermes_recognized_systemd_unit
        and euid_fn is None
    )
    cache_key = (str(plugin_dir), os.getpid(), os.environ.get("HERMES_HOME", ""))
    cached_hit: Optional[tuple[bool, Optional[str]]] = None
    if use_default_cache:
        with _CAPABILITY_PROBE_LOCK:
            entry = _CAPABILITY_PROBE_CACHE.get(cache_key)
            if entry is not None and (time.monotonic() - entry[0]) < CAPABILITY_PROBE_TTL_SECS:
                cached_hit = (entry[1], entry[2])

    if cached_hit is not None:
        can_restart, reason = cached_hit
    else:
        can_restart, reason, _plan, _targets = evaluate_self_update_capability(
            plugin_dir,
            own_home=own_home,
            served_profiles=served_profiles,
            gateway_pid=gateway_pid,
            hermes_finder=hermes_finder,
            cgroup_unit_fn=cgroup_unit_fn,
            unit_inspector=unit_inspector,
            systemd_run_finder=systemd_run_finder,
            user_manager_checker=user_manager_checker,
            hermes_unit_recognizer=hermes_unit_recognizer,
            euid_fn=euid_fn,
        )
        if use_default_cache:
            with _CAPABILITY_PROBE_LOCK:
                _CAPABILITY_PROBE_CACHE[cache_key] = (time.monotonic(), can_restart, reason)

    info: dict[str, Any] = {"self_update": can_restart}
    if not can_restart and reason:
        info["self_update_reason"] = reason
    state = read_update_state(plugin_dir, own_home=own_home)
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
    for extra in (
        _interrupt_flag(root_plugin_dir),
        _cancel_flag(root_plugin_dir),
        _busy_file(root_plugin_dir),
    ):
        try:
            extra.unlink()
        except FileNotFoundError:
            pass


# ---------------------------------------------------------------------------
# Detached worker execution (outlives gateway restart & Iris closing)
# ---------------------------------------------------------------------------


def _default_run_restart(hermes_bin: str, interrupt: bool, *, hermes_home: Optional[str] = None) -> tuple[int, str]:
    cmd = [hermes_bin, "gateway", "restart"]
    if interrupt:
        cmd.append("--yes")
    env = dict(os.environ)
    env.pop("_HERMES_GATEWAY", None)
    if hermes_home:
        env["HERMES_HOME"] = hermes_home
    kwargs: dict[str, Any] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.STDOUT,
        "text": True,
        "timeout": RESTART_COMMAND_TIMEOUT_SECS,
        "env": env,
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


def _default_send_signal(pid: int, sig: int) -> None:
    os.kill(pid, sig)


def _trigger_inband_restart(
    *,
    target_pid: int,
    target_start_time: Optional[int],
    own_home: Path,
    unit_name: str,
    unit_scope: str,
    interrupt: bool,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    start_time_reader: Callable[[int], Optional[int]] = read_process_start_time,
    pid_alive_fn: Optional[Callable[[Any], bool]] = None,
    control_querier: Optional[Callable[..., Optional[dict[str, Any]]]] = None,
    signal_sender: Callable[[int, int], None] = _default_send_signal,
) -> tuple[bool, Optional[str]]:
    """Trigger Hermes's own in-band service restart (control socket or SIGUSR1 -> exit 75).

    Always verifies that ``target_pid`` still matches ``target_start_time`` and the systemd unit's
    ``MainPID`` immediately before issuing a control request or sending a signal.
    """
    ok, err = verify_gateway_process_identity(
        target_pid,
        target_start_time,
        unit_name=unit_name,
        unit_scope=unit_scope,
        unit_inspector=unit_inspector,
        start_time_reader=start_time_reader,
        pid_alive_fn=pid_alive_fn,
    )
    if not ok:
        return False, err

    # 1. Prefer Hermes's own control socket (`pause-for-update`) when reachable for this exact PID.
    #    With `force=True` on explicit interrupt/rollback, Hermes interrupts active turns and exits 75;
    #    without `force`, Hermes waits for any last-millisecond work and exits 75 cleanly.
    if control_querier is not None:
        ident = control_querier(own_home, "identify", None)
    else:
        ident = query_control_socket(own_home, "identify")
    if isinstance(ident, dict) and ident.get("pid") == target_pid:
        params = {"force": True} if interrupt else {}
        if control_querier is not None:
            ack = control_querier(own_home, "pause-for-update", params)
        else:
            ack = query_control_socket(own_home, "pause-for-update", params=params, timeout=7.0)
        if isinstance(ack, dict) and ack.get("pid") == target_pid and (ack.get("pausing") or ack.get("already_stopping")):
            return True, None

    # 2. Fall back to SIGUSR1 (Hermes's in-band restart handler exits 75 so systemd restarts the unit).
    #    Re-verify process identity right before signalling.
    sig_usr1 = getattr(signal, "SIGUSR1", None)
    if sig_usr1 is None:
        return False, "SIGUSR1 is not available on this platform to restart the systemd unit."
    ok2, err2 = verify_gateway_process_identity(
        target_pid,
        target_start_time,
        unit_name=unit_name,
        unit_scope=unit_scope,
        unit_inspector=unit_inspector,
        start_time_reader=start_time_reader,
        pid_alive_fn=pid_alive_fn,
    )
    if not ok2:
        return False, err2
    try:
        signal_sender(target_pid, int(sig_usr1))
    except ProcessLookupError:
        return True, None
    except OSError as exc:
        return False, f"Could not send SIGUSR1 to gateway PID {target_pid}: {exc}"
    return True, None


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse every HTTP redirect during local gateway health checks."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ARG002
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            f"Refusing redirect ({code}) on gateway health check.",
            headers,
            fp,
        )

    def http_error_302(self, req, fp, code, msg, headers):
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            f"Refusing redirect ({code}) on gateway health check.",
            headers,
            fp,
        )

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


def _parse_canonical_health_url(url: Optional[str]) -> Optional[tuple[str, int, bool]]:
    """Parse a strict plain-HTTP ``/health`` URL into ``(canonical_host, port, is_loopback)``.

    Refuses non-HTTP schemes (including ``https``), credentials, queries, fragments, non-``/health``
    paths, unspecified/multicast/link-local IPv6 addresses, zone IDs, and arbitrary hostnames.
    """
    if not isinstance(url, str):
        return None
    raw = url.strip()
    if not raw or any(ch.isspace() for ch in raw):
        return None
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return None
    if parsed.scheme.lower() != "http":
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if parsed.path != "/health" or parsed.query or parsed.fragment:
        return None
    try:
        port = parsed.port
    except ValueError:
        return None
    if port is None or not (1 <= port <= 65535):
        return None
    hostname = parsed.hostname
    if not hostname:
        return None
    low = hostname.lower()
    if low == "localhost":
        return ("localhost", port, True)
    if "%" in low:
        return None
    try:
        ip = ipaddress.ip_address(low)
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip.is_link_local:
            return None
    if ip.is_unspecified or ip.is_multicast:
        return None
    return (ip.compressed, port, bool(ip.is_loopback))


def _format_health_url_for_host_port(raw_host: Any, raw_port: Any) -> Optional[str]:
    """Build a canonical plain-HTTP ``/health`` URL from an adapter's bound host and port.

    Maps wildcard binds (``0.0.0.0``, ``::``, ``""``) to loopback of the same address family,
    preserves a specific IPv4 or IPv6 literal, and returns ``None`` for unknown, non-IP, or
    unusual hosts so callers fall back to supervisor + load-marker verification.
    """
    if type(raw_port) is not int or not (1 <= raw_port <= 65535):
        return None
    if not isinstance(raw_host, str):
        return None
    host = raw_host.strip()
    if any(ch.isspace() for ch in host) or "%" in host or "://" in host or "/" in host or "@" in host:
        return None
    if host == "":
        return f"http://127.0.0.1:{raw_port}/health"
    if host.lower() == "localhost":
        return f"http://localhost:{raw_port}/health"

    bracketed = host.startswith("[") and host.endswith("]")
    addr_text = host[1:-1] if bracketed else host
    try:
        ip = ipaddress.ip_address(addr_text)
    except ValueError:
        return None
    if bracketed and not isinstance(ip, ipaddress.IPv6Address):
        return None

    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip.is_link_local or ip.is_multicast:
            return None
        elif ip.is_unspecified:
            return f"http://[::1]:{raw_port}/health"
        else:
            return f"http://[{ip.compressed}]:{raw_port}/health"

    if ip.is_multicast:
        return None
    if ip.is_unspecified:
        return f"http://127.0.0.1:{raw_port}/health"
    return f"http://{ip.compressed}:{raw_port}/health"


def _is_loopback_http_url(url: Optional[str]) -> bool:
    parsed = _parse_canonical_health_url(url)
    return parsed is not None and parsed[2]


def _is_allowed_health_url(url: Optional[str], *, allowed_url: Optional[str] = None) -> bool:
    """Accept ONLY plain-HTTP ``/health`` URLs on loopback or the exact address the adapter bound."""
    parsed = _parse_canonical_health_url(url)
    if parsed is None:
        return False
    if parsed[2]:
        return True
    if allowed_url is None:
        return False
    allowed = _parse_canonical_health_url(allowed_url)
    if allowed is None:
        return False
    return parsed[0] == allowed[0] and parsed[1] == allowed[1]


def _probe_http_health(
    health_url: Optional[str],
    *,
    allowed_url: Optional[str] = None,
    timeout: float = 4.0,
) -> tuple[bool, Optional[str]]:
    """Probe a validated plain-HTTP ``/health`` endpoint without proxies or redirects."""
    if not health_url or not _is_allowed_health_url(health_url, allowed_url=allowed_url):
        return False, "Health URL is not allowed."
    try:
        req = urllib.request.Request(health_url, method="GET")
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
        with opener.open(req, timeout=timeout) as resp:
            if resp.status != 200:
                return False, f"Gateway health endpoint returned HTTP {resp.status}."
            body = resp.read(65536).decode("utf-8", errors="replace")
            data = json.loads(body)
            status = str(data.get("status") or "").strip().lower()
            if status in ("error", "failed", "unhealthy", "offline"):
                return False, f"Gateway reported unhealthy status '{status}'."
        return True, None
    except urllib.error.HTTPError as exc:
        if 300 <= exc.code < 400:
            return False, f"Gateway health endpoint returned redirect HTTP {exc.code}."
        return False, f"Gateway health endpoint returned HTTP {exc.code}."
    except Exception as exc:
        return False, f"Gateway health endpoint is not answering yet: {exc}"


def _default_check_health(
    hermes_bin: Optional[str],
    health_url: Optional[str],
    expected_version: Optional[str],
    expected_fingerprint: Optional[str],
    root_plugin_dir: Path,
    *,
    allowed_health_url: Optional[str] = None,
    min_loaded_at: float = 0.0,
    expected_pid: Optional[int] = None,
    targets: Optional[list[Path]] = None,
    own_home: Optional[Path] = None,
    unit_name: Optional[str] = None,
    unit_scope: Optional[str] = None,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
) -> tuple[bool, Optional[str]]:
    """Verify the restarted gateway is healthy AND the new bridge plugin actually loaded."""
    # 1. If a validated plain-HTTP health URL is known (loopback or the adapter's exact bound
    #    address), probe `/health` directly with proxies and redirects disabled.
    if health_url and _is_allowed_health_url(health_url, allowed_url=allowed_health_url):
        ok, err = _probe_http_health(health_url, allowed_url=allowed_health_url)
        if not ok:
            return False, err
    elif unit_name and unit_scope:
        # 2a. For supervised systemd units without an HTTP health URL, check unit state.
        info = unit_inspector(unit_name, unit_scope)
        if info is None or info.active_state != "active" or info.sub_state != "running" or not info.main_pid:
            state_desc = f"{info.active_state}/{info.sub_state}" if info is not None else "unavailable"
            return False, f"Systemd unit '{unit_name}' is not active/running yet ({state_desc})."
        if expected_pid is not None and info.main_pid != expected_pid:
            return False, f"Systemd unit '{unit_name}' MainPID ({info.main_pid}) does not match expected PID {expected_pid}."
    elif hermes_bin:
        # 2b. Fall back to `hermes gateway status` when no HTTP health URL or systemd unit was captured.
        env = dict(os.environ)
        env.pop("_HERMES_GATEWAY", None)
        if own_home is not None:
            env["HERMES_HOME"] = str(own_home)
        kwargs: dict[str, Any] = {
            "stdout": subprocess.PIPE,
            "stderr": subprocess.STDOUT,
            "text": True,
            "timeout": 10.0,
            "env": env,
        }
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        try:
            proc = subprocess.run([hermes_bin, "gateway", "status"], **kwargs)
            if proc.returncode != 0:
                return False, f"Gateway status check failed: {(proc.stdout or '').strip()[:200]}"
        except Exception as exc:
            return False, f"Gateway status check failed: {exc}"

    # 3. Verify the restarted gateway actually imported and registered the expected bridge plugin.
    #    Checking files on disk alone is not enough: a plugin that raises on import leaves `/health`
    #    at 200 while the bridge itself is missing. Check markers across actual update targets so a
    #    gateway that loads only a served profile copy (e.g. root copy disabled) verifies cleanly.
    marker_dirs = _marker_candidate_dirs(root_plugin_dir, targets)
    markers = [m for d in marker_dirs if (m := _read_loaded_marker(d)) is not None]
    if not markers:
        return False, "The bridge plugin did not report loading after the gateway restarted."
    fresh_markers = [
        m for m in markers if not (min_loaded_at > 0.0 and float(m.get("loaded_at") or 0.0) < min_loaded_at - 1.0)
    ]
    if not fresh_markers:
        return False, "The bridge plugin has not reloaded since the gateway restart began."
    pid_markers = [
        m
        for m in fresh_markers
        if not (expected_pid is not None and isinstance(m.get("pid"), int) and m["pid"] != expected_pid)
    ]
    if not pid_markers:
        return False, "The bridge plugin load marker belongs to a different process."
    for m in pid_markers:
        marker_ver = m.get("version")
        marker_fp = m.get("fingerprint")
        if expected_version and marker_ver != expected_version:
            return (
                False,
                f"Loaded bridge plugin version ({marker_ver or 'unknown'}) does not match expected v{expected_version}.",
            )
        if expected_fingerprint and marker_fp != expected_fingerprint:
            return False, "Loaded bridge plugin code does not match the verified update."

    # 4. Also confirm files on disk match across every updated target.
    check_dirs = targets if targets else [root_plugin_dir]
    if expected_version and _BRIDGE_INFO:
        for target in check_dirs:
            actual_ver = _BRIDGE_INFO.read_plugin_version(target)
            actual_fp = _BRIDGE_INFO.compute_code_fingerprint(target)
            if actual_ver != expected_version or (expected_fingerprint and actual_fp != expected_fingerprint):
                return False, "Installed plugin files do not match the expected version."
    return True, None


def _normalize_busy_probe_result(raw: Any) -> ActiveWorkCounts:
    if isinstance(raw, ActiveWorkCounts):
        return raw
    if isinstance(raw, tuple) and len(raw) == 2:
        return ActiveWorkCounts(chats=max(0, int(raw[0] or 0)), background_tasks=max(0, int(raw[1] or 0)))
    return ActiveWorkCounts()


def run_worker(
    state_file_path: Path,
    *,
    run_restart: Optional[Callable[[str, bool], tuple[int, str]]] = None,
    check_health: Optional[Callable[..., tuple[bool, Optional[str]]]] = None,
    busy_probe: Optional[Callable[[], Any]] = None,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    start_time_reader: Callable[[int], Optional[int]] = read_process_start_time,
    pid_alive_fn: Optional[Callable[[Any], bool]] = None,
    control_querier: Optional[Callable[..., Optional[dict[str, Any]]]] = None,
    signal_sender: Callable[[int, int], None] = _default_send_signal,
    sleep_fn: Callable[[float], None] = time.sleep,
    clock_fn: Callable[[], float] = time.monotonic,
    idle_retry_secs: float = IDLE_RETRY_SECS,
    idle_wait_max_secs: float = IDLE_WAIT_MAX_SECS,
    health_timeout_secs: float = HEALTH_VERIFY_TIMEOUT_SECS,
    health_poll_secs: float = HEALTH_POLL_INTERVAL_SECS,
    inband_exit_timeout_secs: float = INBAND_EXIT_TIMEOUT_SECS,
    plugin_load_grace_secs: float = PLUGIN_LOAD_AFTER_HEALTH_GRACE_SECS,
) -> dict[str, Any]:
    """Execute the staged update: backup, wait-for-idle without swapping, swap, restart, verify load, rollback on failure."""
    raw = json.loads(state_file_path.read_text(encoding="utf-8"))
    root_plugin_dir = Path(raw["root_plugin_dir"])
    own_home = Path(raw["gateway_hermes_home"]) if raw.get("gateway_hermes_home") else root_plugin_dir.parent.parent
    targets = [Path(p) for p in raw["targets"]]
    staging_dir = _state_dir(root_plugin_dir) / STAGING_DIR_NAME
    hermes_bin = raw.get("hermes_bin")
    health_url = raw.get("health_url")
    health_bind_url = raw.get("health_bind_url")
    from_version = raw.get("from_version")
    to_version = raw["to_version"]
    to_fingerprint = raw.get("to_fingerprint")
    interrupt = bool(raw.get("interrupt", False))
    restart_strategy = str(raw.get("restart_strategy") or "hermes_cli")
    gateway_pid = raw.get("gateway_pid") if isinstance(raw.get("gateway_pid"), int) else None
    gateway_start_time = raw.get("gateway_start_time") if isinstance(raw.get("gateway_start_time"), int) else None
    gateway_unit = raw.get("gateway_unit") if isinstance(raw.get("gateway_unit"), str) else None
    gateway_unit_scope = raw.get("gateway_unit_scope") if isinstance(raw.get("gateway_unit_scope"), str) else None
    initial_n_restarts = int(raw.get("initial_n_restarts") or 0)

    # Immediately stamp our real worker PID so startup reconciliation knows the transient unit is alive.
    raw["worker_pid"] = os.getpid()
    raw["updated_at"] = int(time.time())
    try:
        _write_json_atomic(state_file_path, raw)
    except OSError:
        pass

    def default_cli_restart(bin_path: str, do_interrupt: bool) -> tuple[int, str]:
        return _default_run_restart(bin_path, do_interrupt, hermes_home=str(own_home))

    restart_fn = run_restart or default_cli_restart

    def probe_busy(expected_pid: Optional[int] = gateway_pid) -> ActiveWorkCounts:
        if busy_probe is not None:
            return _normalize_busy_probe_result(busy_probe())
        sock_querier = (
            (lambda h, v: control_querier(h, v, None))
            if control_querier is not None
            else None
        )
        return _probe_combined_busy(
            own_home,
            root_plugin_dir,
            expected_pid=expected_pid,
            control_querier=sock_querier,
        )

    def call_health(
        exp_ver: Optional[str],
        exp_fp: Optional[str],
        min_loaded_at: float,
        *,
        expected_pid: Optional[int] = None,
    ) -> tuple[bool, Optional[str]]:
        if check_health is None:
            return _default_check_health(
                hermes_bin,
                health_url,
                exp_ver,
                exp_fp,
                root_plugin_dir,
                allowed_health_url=health_bind_url,
                min_loaded_at=min_loaded_at,
                expected_pid=expected_pid,
                targets=targets,
                own_home=own_home,
                unit_name=gateway_unit if (gateway_unit and gateway_unit_scope) else None,
                unit_scope=gateway_unit_scope if (gateway_unit and gateway_unit_scope) else None,
                unit_inspector=unit_inspector,
            )
        return check_health(hermes_bin or "", health_url, exp_ver, exp_fp, root_plugin_dir)

    def save(
        status: str,
        message: str,
        *,
        live_sessions: Optional[int] = None,
        background_tasks: Optional[int] = None,
        swapped_flag: Optional[bool] = None,
    ) -> dict[str, Any]:
        raw["status"] = status
        raw["message"] = message
        raw["live_sessions"] = live_sessions
        raw["background_tasks"] = background_tasks
        if swapped_flag is not None:
            raw["swapped"] = swapped_flag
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

    def sleep_or_control(*, allow_cancel: bool = True) -> str:
        """Sleep up to ``idle_retry_secs``, returning ``"cancel"``, ``"interrupt"``, or ``"timeout"``."""
        nonlocal interrupt
        waited = 0.0
        step = min(0.25, idle_retry_secs)
        while waited < idle_retry_secs:
            if allow_cancel and _cancel_flag(root_plugin_dir).is_file():
                return "cancel"
            if _interrupt_flag(root_plugin_dir).is_file():
                interrupt = True
                return "interrupt"
            sleep_fn(step)
            waited += step
        return "timeout"

    def finish_cancelled() -> dict[str, Any]:
        _cleanup_work_artifacts(root_plugin_dir, targets)
        return save(
            "cancelled",
            "Bridge plugin update cancelled. The previous bridge plugin was kept.",
            swapped_flag=False,
        )

    # Back up every target once before touching any file (read-only copy from live dirs).
    try:
        for target in targets:
            backup_plugin_dir(target)
    except Exception as exc:
        return save(
            "failed_restored",
            f"Could not back up the installed bridge plugin before updating: {exc}. No files were changed.",
            swapped_flag=False,
        )

    waiting_since: Optional[float] = None
    last_wait_save: float = -1e9
    last_wait_counts: Optional[ActiveWorkCounts] = None
    waiting_after_refusal = False
    swapped = False
    restart_started_at = 0.0
    baseline_n_restarts = initial_n_restarts

    while True:
        if not swapped and _cancel_flag(root_plugin_dir).is_file():
            return finish_cancelled()
        if _interrupt_flag(root_plugin_dir).is_file():
            interrupt = True

        # Wait for running chats, cron jobs, delegations, and background tasks BEFORE swapping live files.
        if not interrupt:
            counts = probe_busy()
            if counts.is_busy:
                now = clock_fn()
                if waiting_since is None:
                    waiting_since = now
                if now - waiting_since >= idle_wait_max_secs:
                    _cleanup_work_artifacts(root_plugin_dir, targets)
                    return save(
                        "failed_restored",
                        f"The gateway stayed busy with {counts.phrase()} for over 24 hours and did not restart. Nothing was stopped and the previous bridge plugin was kept.",
                        swapped_flag=False,
                    )
                if restart_strategy == "systemd_inband" and gateway_pid and gateway_unit and gateway_unit_scope:
                    id_ok, id_err = verify_gateway_process_identity(
                        gateway_pid,
                        gateway_start_time,
                        unit_name=gateway_unit,
                        unit_scope=gateway_unit_scope,
                        unit_inspector=unit_inspector,
                        start_time_reader=start_time_reader,
                        pid_alive_fn=pid_alive_fn,
                    )
                    if not id_ok:
                        _cleanup_work_artifacts(root_plugin_dir, targets)
                        return save(
                            "failed_restored",
                            f"The gateway process changed while waiting to update ({id_err}). No signal was sent and the previous bridge plugin was kept.",
                            swapped_flag=False,
                        )
                if counts != last_wait_counts or (now - last_wait_save) >= 30.0:
                    save(
                        "waiting_for_idle",
                        f"Waiting for {counts.phrase()} to finish before restarting the gateway…",
                        live_sessions=counts.live_sessions_total or None,
                        background_tasks=counts.background_tasks_total or None,
                        swapped_flag=False,
                    )
                    last_wait_counts = counts
                    last_wait_save = now
                sig = sleep_or_control()
                if sig == "cancel":
                    return finish_cancelled()
                continue

        # After a Hermes CLI live-session refusal (e.g. cron job or delegation not tracked in busy.json),
        # keep probing for idle WITHOUT re-swapping new files into the running gateway on every tick.
        if restart_strategy == "hermes_cli" and waiting_after_refusal and not interrupt:
            code, output = restart_fn(str(hermes_bin or ""), False)
            if code != 0:
                live = parse_live_session_refusal(output)
                if live is not None:
                    now = clock_fn()
                    if waiting_since is None:
                        waiting_since = now
                    if now - waiting_since >= idle_wait_max_secs:
                        _cleanup_work_artifacts(root_plugin_dir, targets)
                        return save(
                            "failed_restored",
                            f"The gateway stayed busy with {live_session_phrase(live)} for over 24 hours and did not restart. Nothing was stopped and the previous bridge plugin was kept.",
                            swapped_flag=False,
                        )
                    save(
                        "waiting_for_idle",
                        f"Waiting for {live_session_phrase(live)} to finish before restarting the gateway…",
                        live_sessions=live,
                        swapped_flag=False,
                    )
                    if sleep_or_control() == "cancel":
                        return finish_cancelled()
                    continue
                _cleanup_work_artifacts(root_plugin_dir, targets)
                first_line = (output.splitlines()[0].strip() if output.splitlines() else "").strip()
                detail = f" ({first_line[:180]})" if first_line else ""
                prev_label = f"v{from_version}" if from_version else "previous version"
                return save(
                    "failed_restored",
                    f"Could not restart this gateway automatically{detail}. The {prev_label} bridge plugin was kept.",
                    swapped_flag=False,
                )
            # Probe succeeded: blocking sessions finished. Re-check busy probe once, then swap and load new plugin.
            waiting_after_refusal = False
            if probe_busy().is_busy:
                continue

        # One final cancel check + process-identity check before mutating installed plugin files.
        if not swapped and _cancel_flag(root_plugin_dir).is_file():
            return finish_cancelled()

        if restart_strategy == "systemd_inband":
            if not gateway_pid or not gateway_unit or not gateway_unit_scope:
                _cleanup_work_artifacts(root_plugin_dir, targets)
                return save(
                    "failed_restored",
                    "Missing systemd unit or gateway process metadata for in-band restart. The previous bridge plugin was kept.",
                    swapped_flag=False,
                )
            id_ok, id_err = verify_gateway_process_identity(
                gateway_pid,
                gateway_start_time,
                unit_name=gateway_unit,
                unit_scope=gateway_unit_scope,
                unit_inspector=unit_inspector,
                start_time_reader=start_time_reader,
                pid_alive_fn=pid_alive_fn,
            )
            if not id_ok:
                _cleanup_work_artifacts(root_plugin_dir, targets)
                return save(
                    "failed_restored",
                    f"Refusing to signal a changed gateway process ({id_err}). The previous bridge plugin was kept.",
                    swapped_flag=False,
                )
            unit_before = unit_inspector(gateway_unit, gateway_unit_scope)
            if unit_before is not None:
                baseline_n_restarts = unit_before.n_restarts

        # Gateway is idle (or user explicitly chose interrupt): swap staged files once right before restart.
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
                    swapped_flag=False,
                )

        # Clear pre-restart load markers, busy snapshots, and control flags so post-restart
        # health verification and any later rollback observe only the newly started gateway.
        restart_started_at = time.time()
        for marker_dir in _marker_candidate_dirs(root_plugin_dir, targets):
            try:
                _loaded_marker_file(marker_dir).unlink()
            except FileNotFoundError:
                pass
        for stale_post_restart in (
            _busy_file(root_plugin_dir),
            _interrupt_flag(root_plugin_dir),
            _cancel_flag(root_plugin_dir),
        ):
            try:
                stale_post_restart.unlink()
            except FileNotFoundError:
                pass

        save(
            "restarting",
            f"Restarting gateway to apply bridge plugin v{to_version}…",
            swapped_flag=True,
        )

        if restart_strategy == "systemd_inband":
            assert gateway_pid is not None and gateway_unit is not None and gateway_unit_scope is not None
            trig_ok, trig_err = _trigger_inband_restart(
                target_pid=gateway_pid,
                target_start_time=gateway_start_time,
                own_home=own_home,
                unit_name=gateway_unit,
                unit_scope=gateway_unit_scope,
                interrupt=interrupt,
                unit_inspector=unit_inspector,
                start_time_reader=start_time_reader,
                pid_alive_fn=pid_alive_fn,
                control_querier=control_querier,
                signal_sender=signal_sender,
            )
            if trig_ok:
                break
            restore_all()
            _cleanup_work_artifacts(root_plugin_dir, targets)
            prev_label = f"v{from_version}" if from_version else "previous version"
            return save(
                "failed_restored",
                f"Could not trigger gateway restart ({trig_err}). The {prev_label} bridge plugin was restored.",
                swapped_flag=False,
            )

        code, output = restart_fn(str(hermes_bin or ""), interrupt)
        if code == 0:
            break

        # Live-session refusal (e.g. a non-API platform turn, cron job, or delegation started right
        # before restart): Hermes stopped nothing. Immediately restore live files so the running
        # gateway stays consistent, then wait without re-swapping until idle or interrupted.
        live = parse_live_session_refusal(output)
        if live is not None and not interrupt:
            restore_all()
            swapped = False
            waiting_after_refusal = True
            now = clock_fn()
            if waiting_since is None:
                waiting_since = now
            if now - waiting_since >= idle_wait_max_secs:
                _cleanup_work_artifacts(root_plugin_dir, targets)
                return save(
                    "failed_restored",
                    f"The gateway stayed busy with {live_session_phrase(live)} for over 24 hours and did not restart. Nothing was stopped and the previous bridge plugin was kept.",
                    swapped_flag=False,
                )
            save(
                "waiting_for_idle",
                f"Waiting for {live_session_phrase(live)} to finish before restarting the gateway…",
                live_sessions=live,
                swapped_flag=False,
            )
            if sleep_or_control() == "cancel":
                return finish_cancelled()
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
            swapped_flag=False,
        )

    # Restart triggered — verify the gateway comes back healthy AND the new plugin loaded.
    save(
        "verifying",
        f"Waiting for gateway health check and bridge plugin v{to_version} to load…",
        swapped_flag=True,
    )

    last_reason: Optional[str] = None
    healthy = False
    seen_new_pid: Optional[int] = None

    if restart_strategy == "systemd_inband":
        assert gateway_pid is not None and gateway_unit is not None and gateway_unit_scope is not None
        exit_deadline = clock_fn() + inband_exit_timeout_secs
        verify_deadline = clock_fn() + health_timeout_secs
        first_plugin_missing_at: Optional[float] = None

        while True:
            now = clock_fn()
            u = unit_inspector(gateway_unit, gateway_unit_scope)
            if u is None:
                last_reason = f"Could not inspect systemd unit '{gateway_unit}'."
                if now >= verify_deadline:
                    break
                sleep_fn(health_poll_secs)
                continue

            # Detect unit failure / start-limit immediately so we never burn StartLimitBurst.
            if u.active_state == "failed" or "start-limit" in (u.result or "").lower():
                last_reason = f"Systemd unit '{gateway_unit}' failed ({u.result or u.sub_state})."
                break

            # Wait for old gateway PID to exit and a replacement MainPID to start under the unit.
            if seen_new_pid is None:
                if u.main_pid and u.main_pid != gateway_pid and u.active_state == "active":
                    seen_new_pid = u.main_pid
                    # Extend verify deadline from when the replacement actually appeared.
                    verify_deadline = max(verify_deadline, now + min(health_timeout_secs, 30.0))
                else:
                    if u.main_pid == gateway_pid and now >= exit_deadline:
                        last_reason = f"Gateway PID {gateway_pid} did not exit after restart signal."
                        break
                    if now >= verify_deadline:
                        last_reason = f"Systemd unit '{gateway_unit}' did not start a replacement gateway process in time."
                        break
                    sleep_fn(health_poll_secs)
                    continue

            # Crash / second-restart detection: restore immediately so systemd's next start uses the old plugin!
            if (
                u.sub_state == "auto-restart"
                or u.n_restarts > baseline_n_restarts + 1
                or (u.main_pid is not None and u.main_pid != seen_new_pid)
            ):
                last_reason = "The updated gateway exited unexpectedly after restart."
                break

            if u.active_state == "active" and u.sub_state == "running" and u.main_pid == seen_new_pid:
                ok, reason = call_health(
                    to_version,
                    to_fingerprint,
                    restart_started_at,
                    expected_pid=seen_new_pid,
                )
                if ok:
                    healthy = True
                    break
                last_reason = reason
                # If /health is already answering 200 on the new PID but the plugin did not write
                # loaded.json, give it a short grace window rather than waiting the full 90s.
                if reason and ("did not report loading" in reason or "has not reloaded" in reason or "does not match" in reason):
                    if first_plugin_missing_at is None:
                        first_plugin_missing_at = now
                    elif now - first_plugin_missing_at >= plugin_load_grace_secs:
                        break
            else:
                last_reason = f"Systemd unit '{gateway_unit}' is in state {u.active_state}/{u.sub_state}."

            if now >= verify_deadline:
                break
            sleep_fn(health_poll_secs)
    else:
        deadline = clock_fn() + health_timeout_secs
        while True:
            ok, reason = call_health(to_version, to_fingerprint, restart_started_at)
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
        return save("updated", f"Updated bridge plugin{prev_label} to v{to_version}.", swapped_flag=False)

    # Health or plugin-load check failed — inspect whether the restarted gateway is actually up
    # and running a loaded plugin before restoring and restarting. A gateway that answers and has
    # loaded a plugin gets the same wait-for-idle as before an update so rollback never cuts off
    # work that started after the update's restart; only a gateway that is really down is
    # restarted at once.
    prev_label = f"v{from_version}" if from_version else "previous version"
    reason_tail = f" ({last_reason})" if last_reason else ""

    def _has_post_restart_plugin_load(*, expected_pid: Optional[int] = None) -> bool:
        for marker_dir in _marker_candidate_dirs(root_plugin_dir, targets):
            m = _read_loaded_marker(marker_dir)
            if m is None:
                continue
            if float(m.get("loaded_at") or 0.0) < restart_started_at - 1.0:
                continue
            m_pid = m.get("pid")
            if expected_pid is not None and isinstance(m_pid, int) and m_pid != expected_pid:
                continue
            if isinstance(m_pid, int) and m_pid > 0:
                alive_fn = pid_alive_fn or _pid_alive
                if not alive_fn(m_pid):
                    continue
            return True
        return False

    def _query_identify_live(*, expected_pid: Optional[int] = None) -> bool:
        if control_querier is not None:
            ident = control_querier(own_home, "identify", None)
        else:
            ident = query_control_socket(own_home, "identify")
        if not isinstance(ident, dict):
            return False
        ident_pid = ident.get("pid")
        if not isinstance(ident_pid, int) or ident_pid <= 0:
            return False
        if expected_pid is not None and ident_pid != expected_pid:
            return False
        alive_fn = pid_alive_fn or _pid_alive
        return alive_fn(ident_pid)

    def _is_gateway_answering_for_rollback() -> tuple[bool, Optional[SystemdUnitInfo]]:
        u_info: Optional[SystemdUnitInfo] = (
            unit_inspector(gateway_unit, gateway_unit_scope)
            if (gateway_unit and gateway_unit_scope)
            else None
        )
        has_allowed_http = bool(
            health_url and _is_allowed_health_url(health_url, allowed_url=health_bind_url)
        )
        if restart_strategy == "systemd_inband":
            if (
                u_info is None
                or u_info.active_state != "active"
                or u_info.sub_state != "running"
                or not u_info.main_pid
            ):
                return False, u_info
            alive_fn = pid_alive_fn or _pid_alive
            if not alive_fn(u_info.main_pid):
                return False, u_info
            if has_allowed_http:
                http_ok, _ = _probe_http_health(health_url, allowed_url=health_bind_url, timeout=2.0)
                if http_ok:
                    return True, u_info
                if _query_identify_live(expected_pid=u_info.main_pid):
                    return True, u_info
                return False, u_info
            return True, u_info

        if has_allowed_http:
            http_ok, _ = _probe_http_health(health_url, allowed_url=health_bind_url, timeout=2.0)
            if http_ok:
                return True, u_info
            if _query_identify_live():
                return True, u_info
            return False, u_info

        if _query_identify_live():
            return True, u_info
        if (
            u_info is not None
            and u_info.active_state == "active"
            and u_info.sub_state == "running"
            and u_info.main_pid
        ):
            alive_fn = pid_alive_fn or _pid_alive
            if alive_fn(u_info.main_pid):
                return True, u_info
        if check_health is None and hermes_bin:
            env = dict(os.environ)
            env.pop("_HERMES_GATEWAY", None)
            env["HERMES_HOME"] = str(own_home)
            kwargs: dict[str, Any] = {
                "stdout": subprocess.PIPE,
                "stderr": subprocess.STDOUT,
                "text": True,
                "timeout": 10.0,
                "env": env,
            }
            if os.name == "nt":
                kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            try:
                proc = subprocess.run([hermes_bin, "gateway", "status"], **kwargs)
                if proc.returncode == 0:
                    return True, u_info
            except Exception:
                pass
        if check_health is not None and _has_post_restart_plugin_load():
            return True, u_info
        return False, u_info

    rollback_answering, rollback_u_initial = _is_gateway_answering_for_rollback()
    rollback_initial_pid = (
        rollback_u_initial.main_pid
        if (restart_strategy == "systemd_inband" and rollback_u_initial is not None and rollback_u_initial.main_pid)
        else None
    )
    rollback_has_plugin = _has_post_restart_plugin_load(expected_pid=rollback_initial_pid)

    # Only a gateway that is really down is restarted immediately with interrupt=True.
    # A gateway that answers and has loaded a plugin (or is answering with work running) waits for
    # idle just like before an update, unless the user explicitly interrupts rollback.
    rollback_interrupt = not rollback_answering
    rollback_waiting_since: Optional[float] = None
    rollback_last_wait_save: float = -1e9
    rollback_last_wait_counts: Optional[ActiveWorkCounts] = None

    if rollback_answering and (
        rollback_has_plugin or probe_busy(expected_pid=rollback_initial_pid).is_busy
    ):
        while not rollback_interrupt:
            if _interrupt_flag(root_plugin_dir).is_file():
                rollback_interrupt = True
                break
            still_answering, u_wait = _is_gateway_answering_for_rollback()
            if not still_answering:
                # Gateway went down while waiting: restore and recover at once.
                rollback_interrupt = True
                break
            wait_pid = (
                u_wait.main_pid
                if (restart_strategy == "systemd_inband" and u_wait is not None and u_wait.main_pid)
                else None
            )
            counts = probe_busy(expected_pid=wait_pid)
            if not counts.is_busy:
                break
            now = clock_fn()
            if rollback_waiting_since is None:
                rollback_waiting_since = now
            if now - rollback_waiting_since >= idle_wait_max_secs:
                restore_all()
                _cleanup_work_artifacts(root_plugin_dir, targets)
                return save(
                    "failed_restored",
                    f"The gateway stayed busy with {counts.phrase()} for over 24 hours while waiting to restore {prev_label}. "
                    f"Nothing was stopped; the {prev_label} bridge plugin files were restored for the next restart.",
                    swapped_flag=False,
                )
            if counts != rollback_last_wait_counts or (now - rollback_last_wait_save) >= 30.0:
                save(
                    "waiting_for_idle",
                    f"Update verification failed; waiting for {counts.phrase()} to finish before restoring {prev_label}…",
                    live_sessions=counts.live_sessions_total or None,
                    background_tasks=counts.background_tasks_total or None,
                    swapped_flag=True,
                )
                rollback_last_wait_counts = counts
                rollback_last_wait_save = now
            if sleep_or_control(allow_cancel=False) == "interrupt":
                rollback_interrupt = True
                break

    save("restoring", f"Gateway did not come back healthy; restoring {prev_label}…", swapped_flag=True)
    restore_all()
    restore_started_at = time.time()
    for marker_dir in _marker_candidate_dirs(root_plugin_dir, targets):
        try:
            _loaded_marker_file(marker_dir).unlink()
        except FileNotFoundError:
            pass

    rollback_expected_pid: Optional[int] = None
    if restart_strategy == "systemd_inband":
        assert gateway_unit is not None and gateway_unit_scope is not None
        u_now = unit_inspector(gateway_unit, gateway_unit_scope)
        rollback_old_pid = u_now.main_pid if u_now is not None else None
        restored_healthy = False
        already_restarted_cleanly = False
        if (
            u_now is not None
            and u_now.active_state == "active"
            and u_now.sub_state == "running"
            and u_now.main_pid
            and u_now.main_pid != gateway_pid
            and (seen_new_pid is None or u_now.main_pid != seen_new_pid)
        ):
            # Systemd's auto-restart already brought up a fresh PID after restore_all() — check if it loaded from_version.
            ok_now, _ = call_health(from_version, None, 0.0, expected_pid=u_now.main_pid)
            if ok_now:
                restored_healthy = True
                already_restarted_cleanly = True

        if not already_restarted_cleanly:
            if u_now is not None and u_now.active_state == "activating" and u_now.sub_state == "auto-restart":
                # Systemd is ALREADY restarting the unit; because files are restored first, its pending
                # restart loads the old plugin without consuming an extra start from StartLimitBurst.
                pass
            elif u_now is not None and u_now.active_state == "active" and u_now.main_pid:
                cur_start = start_time_reader(u_now.main_pid)
                _trigger_inband_restart(
                    target_pid=u_now.main_pid,
                    target_start_time=cur_start,
                    own_home=own_home,
                    unit_name=gateway_unit,
                    unit_scope=gateway_unit_scope,
                    interrupt=rollback_interrupt,
                    unit_inspector=unit_inspector,
                    start_time_reader=start_time_reader,
                    pid_alive_fn=pid_alive_fn,
                    control_querier=control_querier,
                    signal_sender=signal_sender,
                )
            restore_deadline = clock_fn() + RESTORE_VERIFY_TIMEOUT_SECS
            while True:
                u_check = unit_inspector(gateway_unit, gateway_unit_scope)
                if (
                    u_check is not None
                    and u_check.active_state == "active"
                    and u_check.sub_state == "running"
                    and u_check.main_pid
                    and (rollback_old_pid is None or u_check.main_pid != rollback_old_pid)
                ):
                    rollback_expected_pid = u_check.main_pid
                    ok, _ = call_health(from_version, None, restore_started_at, expected_pid=rollback_expected_pid)
                    if ok:
                        restored_healthy = True
                        break
                elif u_check is not None and u_check.active_state == "failed":
                    break
                if clock_fn() >= restore_deadline:
                    break
                sleep_fn(health_poll_secs)
    else:
        while True:
            rb_code, rb_output = restart_fn(str(hermes_bin or ""), rollback_interrupt)
            if rb_code == 0:
                break
            rb_live = parse_live_session_refusal(rb_output)
            if rb_live is not None and not rollback_interrupt:
                now = clock_fn()
                if rollback_waiting_since is None:
                    rollback_waiting_since = now
                if now - rollback_waiting_since >= idle_wait_max_secs:
                    _cleanup_work_artifacts(root_plugin_dir, targets)
                    return save(
                        "failed_restored",
                        f"The gateway stayed busy with {live_session_phrase(rb_live)} for over 24 hours while waiting to restore {prev_label}. "
                        f"Nothing was stopped; the {prev_label} bridge plugin files were restored for the next restart.",
                        swapped_flag=False,
                    )
                save(
                    "waiting_for_idle",
                    f"Update verification failed; waiting for {live_session_phrase(rb_live)} to finish before restoring {prev_label}…",
                    live_sessions=rb_live,
                    swapped_flag=True,
                )
                if sleep_or_control(allow_cancel=False) == "interrupt":
                    rollback_interrupt = True
                continue
            break

        restored_healthy = False
        restore_deadline = clock_fn() + RESTORE_VERIFY_TIMEOUT_SECS
        while True:
            ok, _ = call_health(from_version, None, restore_started_at)
            if ok:
                restored_healthy = True
                break
            if clock_fn() >= restore_deadline:
                break
            sleep_fn(health_poll_secs)

    _cleanup_work_artifacts(root_plugin_dir, targets)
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
    return save("failed_restored", msg, swapped_flag=False)


def _build_detached_worker_command(
    state_file_path: Path,
    script_path: Path,
    *,
    systemd_scope_fn: Callable[[], Optional[str]] = _linux_systemd_service_scope,
    systemd_run_finder: Callable[[], Optional[str]] = lambda: shutil.which("systemd-run"),
    euid_fn: Optional[Callable[[], int]] = None,
    unit_name: Optional[str] = None,
    hermes_home: Optional[Path] = None,
    path_env: Optional[str] = None,
) -> list[str]:
    """Build the command that launches the worker outside any systemd service cgroup.

    On Linux systemd services, uses a transient **service** (``systemd-run --user --collect --unit=<name>``
    for user services and non-root system services, or ``systemd-run --collect --unit=<name>`` for root
    system services) rather than ``--scope``, so the worker runs under ``user@<uid>.service`` (or
    ``system.slice``) and outlives the gateway service exiting.
    """
    base_cmd = [sys.executable, str(script_path), "--worker", str(state_file_path)]
    scope = systemd_scope_fn()
    if scope is None:
        return base_cmd
    sd_run = systemd_run_finder()
    if sd_run is None:
        raise UpdateError(
            "cannot_detach",
            "This gateway runs inside a systemd service and systemd-run was not found to launch an independent update worker. Update the plugin manually on this host.",
            501,
        )
    resolved_unit = unit_name or f"iris-bridge-update-{uuid.uuid4().hex[:12]}"
    euid = euid_fn() if euid_fn is not None else (os.geteuid() if hasattr(os, "geteuid") else 0)
    setenv_args: list[str] = []
    if hermes_home is not None:
        setenv_args.append(f"--setenv=HERMES_HOME={hermes_home}")
    eff_path = path_env if path_env is not None else os.environ.get("PATH", "")
    if eff_path:
        setenv_args.append(f"--setenv=PATH={eff_path}")
    if scope == "user" or (scope == "system" and euid != 0):
        return [sd_run, "--user", "--collect", f"--unit={resolved_unit}", *setenv_args, "--", *base_cmd]
    return [sd_run, "--collect", f"--unit={resolved_unit}", *setenv_args, "--", *base_cmd]


def spawn_detached_worker(
    state_file_path: Path,
    script_path: Path = Path(__file__).resolve(),
    *,
    systemd_scope_fn: Callable[[], Optional[str]] = _linux_systemd_service_scope,
    systemd_run_finder: Callable[[], Optional[str]] = lambda: shutil.which("systemd-run"),
    user_env_provider: Callable[[], Optional[dict[str, str]]] = systemd_user_bus_env,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    windows_blocked_fn: Callable[[], bool] = _windows_job_blocks_breakaway,
    euid_fn: Optional[Callable[[], int]] = None,
    hermes_home: Optional[Path] = None,
    subprocess_runner: Optional[Callable[..., Any]] = None,
) -> int:
    """Spawn ``bridge_update.py --worker <state_file>`` outside the gateway's service cgroup/job."""
    if windows_blocked_fn():
        raise UpdateError(
            "cannot_detach",
            "This gateway runs inside a Windows service job that blocks detached update workers. Update the plugin manually on this host.",
            501,
        )

    scope = systemd_scope_fn()
    euid = euid_fn() if euid_fn is not None else (os.geteuid() if hasattr(os, "geteuid") else 0)
    unit_base = f"iris-bridge-update-{uuid.uuid4().hex[:12]}"
    cmd = _build_detached_worker_command(
        state_file_path,
        script_path,
        systemd_scope_fn=lambda: scope,
        systemd_run_finder=systemd_run_finder,
        euid_fn=lambda: euid,
        unit_name=unit_base,
        hermes_home=hermes_home,
    )

    # Linux systemd transient service: run `systemd-run` synchronously to verify unit launch,
    # record the transient unit name in state.json, and query its MainPID.
    if scope is not None:
        transient_scope = "user" if (scope == "user" or euid != 0) else "system"
        if transient_scope == "user":
            spawn_env = user_env_provider()
            if spawn_env is None:
                raise UpdateError(
                    "cannot_detach",
                    "Cannot reach the user systemd manager (/run/user/<uid>/bus is unavailable) to launch a detached update worker. Enable lingering for this user or update the plugin manually on this host.",
                    501,
                )
            spawn_env = dict(spawn_env)
        else:
            spawn_env = dict(os.environ)
        spawn_env.pop("_HERMES_GATEWAY", None)

        run_fn = subprocess_runner or subprocess.run
        try:
            proc = run_fn(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=15.0,
                env=spawn_env,
                check=False,
            )
        except Exception as exc:
            raise UpdateError(
                "cannot_detach",
                f"Could not launch transient systemd worker service: {exc}",
                501,
            ) from exc
        if getattr(proc, "returncode", 1) != 0:
            err = (getattr(proc, "stderr", "") or getattr(proc, "stdout", "") or "").strip()
            raise UpdateError(
                "cannot_detach",
                f"Could not launch transient systemd worker service: {err[:200] or 'systemd-run failed'}",
                501,
            )

        worker_unit = f"{unit_base}.service"
        # Record transient unit name so reconciliation knows it's running even before MainPID settles.
        try:
            st = json.loads(state_file_path.read_text(encoding="utf-8"))
            if isinstance(st, dict):
                st["worker_unit"] = worker_unit
                st["worker_unit_scope"] = transient_scope
                _write_json_atomic(state_file_path, st)
        except Exception:
            pass

        worker_pid = 0
        for _ in range(10):
            info = unit_inspector(worker_unit, transient_scope)
            if info is not None and info.main_pid:
                worker_pid = info.main_pid
                break
            time.sleep(0.05)
        return worker_pid

    # Non-systemd path (Windows, macOS, manual Linux).
    spawn_env = dict(os.environ)
    spawn_env.pop("_HERMES_GATEWAY", None)
    if hermes_home is not None:
        spawn_env["HERMES_HOME"] = str(hermes_home)

    log_path = state_file_path.parent / "worker.log"
    log_fh = open(log_path, "ab")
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
                    env=spawn_env,
                )
            except OSError as exc:
                # Only drop CREATE_BREAKAWAY_FROM_JOB when NOT inside a kill-on-close job.
                if windows_blocked_fn():
                    raise UpdateError(
                        "cannot_detach",
                        "Could not detach the update worker from the gateway's Windows service job. Update the plugin manually on this host.",
                        501,
                    ) from exc
                proc = subprocess.Popen(
                    cmd,
                    stdin=subprocess.DEVNULL,
                    stdout=log_fh,
                    stderr=log_fh,
                    close_fds=True,
                    creationflags=DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW,
                    env=spawn_env,
                )
        else:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=log_fh,
                close_fds=True,
                start_new_session=True,
                env=spawn_env,
            )
        return proc.pid
    finally:
        log_fh.close()


# ---------------------------------------------------------------------------
# Entry points shared by HTTP routes and WS plugin-rpc-v1
# ---------------------------------------------------------------------------


_MISSING = object()
_ADAPTER_HOST_ATTRS: tuple[str, ...] = ("_host", "host", "_bind_host", "bind_host", "_listen_host", "listen_host")
_ADAPTER_PORT_ATTRS: tuple[str, ...] = ("_port", "port", "_bind_port", "bind_port", "_listen_port", "listen_port")
_ADAPTER_DELEGATE_ATTRS: tuple[str, ...] = (
    "_shared_adapter",
    "shared_adapter",
    "_parent_adapter",
    "parent_adapter",
    "_root_adapter",
    "root_adapter",
    "_primary_adapter",
    "primary_adapter",
    "_api_adapter",
    "api_adapter",
)
_TLS_CONFIG_KEYS: frozenset[str] = frozenset(
    {"ssl", "tls", "https", "ssl_context", "certfile", "ssl_cert", "ssl_key", "unix_socket"}
)


def _collect_adapter_sites(adapter: Any) -> list[Any]:
    sites: list[Any] = []
    seen_ids: set[int] = set()
    for attr in ("_site", "site"):
        site = getattr(adapter, attr, None)
        if site is not None and id(site) not in seen_ids:
            seen_ids.add(id(site))
            sites.append(site)
    for runner_attr in ("_runner", "runner"):
        runner = getattr(adapter, runner_attr, None)
        runner_sites = getattr(runner, "sites", None) if runner is not None else None
        if runner_sites is None:
            continue
        try:
            for site in runner_sites:
                if site is not None and id(site) not in seen_ids:
                    seen_ids.add(id(site))
                    sites.append(site)
        except TypeError:
            pass
    return sites


def _has_tls_or_unusual_transport(adapter: Any, sites: list[Any]) -> bool:
    for tls_attr in ("_ssl_context", "ssl_context", "_ssl", "ssl", "_tls", "tls", "_unix_socket", "unix_socket"):
        val = getattr(adapter, tls_attr, None)
        if val is not None and val is not False and val != "":
            return True
    for scheme_attr in ("_scheme", "scheme"):
        val = getattr(adapter, scheme_attr, None)
        if isinstance(val, str) and val.strip() and val.strip().lower() != "http":
            return True
    cfg = getattr(adapter, "config", None)
    extra = getattr(cfg, "extra", None) if cfg is not None else None
    if isinstance(extra, dict):
        for key in _TLS_CONFIG_KEYS:
            val = extra.get(key)
            if val is not None and val is not False and val != "":
                return True
        extra_scheme = extra.get("scheme")
        if isinstance(extra_scheme, str) and extra_scheme.strip() and extra_scheme.strip().lower() != "http":
            return True

    for site in sites:
        for tls_attr in ("_ssl_context", "ssl_context", "_path"):
            val = getattr(site, tls_attr, None)
            if val is not None and val is not False and val != "":
                return True
        try:
            site_name = getattr(site, "name", None)
        except Exception:
            site_name = None
        if isinstance(site_name, str) and "://" in site_name:
            if not site_name.strip().lower().startswith("http://"):
                return True
    return False


def _rank_health_url(url: str) -> int:
    parsed = _parse_canonical_health_url(url)
    if parsed is None:
        return 99
    host, _port, is_loopback = parsed
    if host == "127.0.0.1" or host == "localhost":
        return 0
    if is_loopback:
        return 1
    try:
        ip = ipaddress.ip_address(host)
        return 2 if isinstance(ip, ipaddress.IPv4Address) else 3
    except ValueError:
        return 4


def _extract_health_url_from_sockets(sockets: Any) -> tuple[bool, Optional[str]]:
    """Inspect real bound sockets. Returns ``(saw_any_socket, best_health_url)``."""
    try:
        sock_list = list(sockets or ())
    except TypeError:
        return False, None
    if not sock_list:
        return False, None

    candidates: list[str] = []
    for sock in sock_list:
        family = getattr(sock, "family", None)
        if family not in (socket.AF_INET, socket.AF_INET6):
            continue
        getsockname = getattr(sock, "getsockname", None)
        if not callable(getsockname):
            continue
        try:
            addr = getsockname()
        except Exception:
            continue
        if not isinstance(addr, tuple) or len(addr) < 2:
            continue
        ip_str, port = addr[0], addr[1]
        if family == socket.AF_INET6 and len(addr) >= 4 and addr[3]:
            try:
                if ipaddress.IPv6Address(str(ip_str).split("%", 1)[0]).is_link_local:
                    continue
            except ValueError:
                continue
        url = _format_health_url_for_host_port(ip_str, port)
        if url is not None:
            candidates.append(url)
    if not candidates:
        return True, None
    candidates.sort(key=_rank_health_url)
    return True, candidates[0]


def _pick_url_for_host_spec(host_spec: Any, port: Any) -> Optional[str]:
    if isinstance(host_spec, str):
        return _format_health_url_for_host_port(host_spec, port)
    if isinstance(host_spec, (list, tuple)):
        if not host_spec:
            return _format_health_url_for_host_port("", port)
        urls: list[str] = []
        for entry in host_spec:
            u = _format_health_url_for_host_port(entry, port)
            if u is not None:
                urls.append(u)
        if not urls:
            return None
        urls.sort(key=_rank_health_url)
        return urls[0]
    return None


def _coerce_valid_port(val: Any) -> Optional[int]:
    if type(val) is int and 1 <= val <= 65535:
        return val
    return None


def _first_present_attr(obj: Any, attrs: tuple[str, ...]) -> Any:
    for name in attrs:
        val = getattr(obj, name, _MISSING)
        if val is not _MISSING and val is not None:
            return val
    return _MISSING


def _find_shared_api_adapter_from_runner(runner: Any, current_id: int) -> Any:
    if runner is None:
        return None
    for attr in ("adapters", "_adapters"):
        adapters = getattr(runner, attr, None)
        if not isinstance(adapters, dict):
            continue
        for key, candidate in adapters.items():
            if candidate is None or id(candidate) == current_id:
                continue
            key_val = getattr(key, "value", key)
            if str(key_val).strip().lower() == "api_server" or type(candidate).__name__ == "APIServerAdapter":
                return candidate
    return None


def _detect_adapter_health_url(adapter: Any, *, _visited: Optional[set[int]] = None) -> Optional[str]:
    """Derive the gateway's plain-HTTP ``/health`` URL solely from the running adapter.

    Never reads HTTP request headers or request payloads, never guesses ``127.0.0.1`` when the
    bound host is unknown, and returns ``None`` for HTTPS or unusual listeners so the worker
    falls back to supervising-unit + plugin load-marker verification.
    """
    if adapter is None:
        return None
    visited = set() if _visited is None else _visited
    obj_id = id(adapter)
    if obj_id in visited or len(visited) > 4:
        return None
    visited.add(obj_id)

    sites = _collect_adapter_sites(adapter)
    if _has_tls_or_unusual_transport(adapter, sites):
        return None

    # 1. Prefer actual bound OS sockets on the running aiohttp TCPSite / asyncio.Server.
    all_sockets: list[Any] = []
    for site in sites:
        srv = getattr(site, "_server", None) or getattr(site, "server", None)
        socks = getattr(srv, "sockets", None) if srv is not None else None
        if socks:
            try:
                all_sockets.extend(socks)
            except TypeError:
                pass
    direct_srv = getattr(adapter, "_server", None) or getattr(adapter, "server", None)
    direct_socks = getattr(direct_srv, "sockets", None) if direct_srv is not None else None
    if direct_socks:
        try:
            all_sockets.extend(direct_socks)
        except TypeError:
            pass
    if all_sockets:
        saw_socks, sock_url = _extract_health_url_from_sockets(all_sockets)
        if saw_socks:
            return sock_url

    # 2. Fall back to site-level host/port on TCPSite (if site has no live sockets yet).
    adapter_host = _first_present_attr(adapter, _ADAPTER_HOST_ATTRS)
    adapter_port = _coerce_valid_port(_first_present_attr(adapter, _ADAPTER_PORT_ATTRS))
    for site in sites:
        site_host = _first_present_attr(site, ("_host", "host"))
        site_port = _coerce_valid_port(_first_present_attr(site, ("_port", "port"))) or adapter_port
        if site_host is not _MISSING and site_port is not None:
            return _pick_url_for_host_spec(site_host, site_port)
        # aiohttp.web.TCPSite(runner, host=None, port=...) explicitly binds all interfaces.
        if (
            site_host is _MISSING
            and adapter_host is _MISSING
            and site_port is not None
            and type(site).__name__ == "TCPSite"
        ):
            return _format_health_url_for_host_port("", site_port)

    # 3. Adapter's own bound host & port (Hermes APIServerAdapter stores `self._host`, `self._port`).
    if adapter_host is not _MISSING and adapter_port is not None:
        return _pick_url_for_host_spec(adapter_host, adapter_port)

    # If the adapter declared a port (or host) itself without the other, do NOT guess `127.0.0.1`
    # and do NOT borrow another adapter's address — fall back to rule 3.
    if adapter_host is not _MISSING or adapter_port is not None or sites:
        return None

    # 4. Explicit config.extra host+port when both are present on the adapter's PlatformConfig.
    cfg = getattr(adapter, "config", None)
    extra = getattr(cfg, "extra", None) if cfg is not None else None
    if isinstance(extra, dict) and "host" in extra and "port" in extra and extra["host"] is not None:
        raw_extra_port = extra["port"]
        if isinstance(raw_extra_port, str) and raw_extra_port.strip().isdigit():
            raw_extra_port = int(raw_extra_port.strip())
        extra_port = _coerce_valid_port(raw_extra_port)
        if extra_port is not None:
            return _pick_url_for_host_spec(extra["host"], extra_port)

    # 5. Multiplexed / shared-listener profile adapter delegating to a parent or gateway runner adapter.
    for delegate_attr in _ADAPTER_DELEGATE_ATTRS:
        delegate = getattr(adapter, delegate_attr, None)
        if delegate is not None:
            url = _detect_adapter_health_url(delegate, _visited=visited)
            if url is not None:
                return url

    runner = getattr(adapter, "gateway_runner", None) or getattr(adapter, "_gateway_runner", None)
    if runner is not None:
        shared = _find_shared_api_adapter_from_runner(runner, obj_id)
        if shared is not None:
            return _detect_adapter_health_url(shared, _visited=visited)

    return None


def get_update_status(
    *,
    plugin_dir: Path = PLUGIN_DIR,
    own_home: Optional[Path] = None,
    served_profiles: Optional[Any] = None,
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
    cgroup_unit_fn: Callable[[], Optional[tuple[str, str]]] = parse_systemd_cgroup_unit,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    systemd_run_finder: Callable[[], Optional[str]] = lambda: shutil.which("systemd-run"),
    user_manager_checker: Callable[[], tuple[bool, Optional[str]]] = systemd_user_manager_available,
    hermes_unit_recognizer: Callable[[str, str, Optional[Path]], bool] = _is_hermes_recognized_systemd_unit,
    euid_fn: Optional[Callable[[], int]] = None,
) -> dict[str, Any]:
    can_restart, reason, _plan, _targets = evaluate_self_update_capability(
        plugin_dir,
        own_home=own_home,
        served_profiles=served_profiles,
        hermes_finder=hermes_finder,
        cgroup_unit_fn=cgroup_unit_fn,
        unit_inspector=unit_inspector,
        systemd_run_finder=systemd_run_finder,
        user_manager_checker=user_manager_checker,
        hermes_unit_recognizer=hermes_unit_recognizer,
        euid_fn=euid_fn,
    )
    state = read_update_state(plugin_dir, own_home=own_home)
    return {
        "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
        "supported": True,
        "can_restart": can_restart,
        "reason": reason,
        "update": _sanitize_public_state(state) if state is not None else {"status": "idle"},
    }


def _try_acquire_file_lock(lock_path: Path) -> Optional[Any]:
    """Acquire a non-blocking exclusive OS lock on ``lock_path``. Returns file handle or None."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fh = open(lock_path, "a+b")
    try:
        if os.name == "nt":
            import msvcrt

            fh.seek(0)
            if fh.tell() == 0:
                fh.write(b"0")
                fh.flush()
            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fh
    except OSError:
        fh.close()
        return None


def _release_file_lock(fh: Any) -> None:
    if fh is None:
        return
    try:
        if os.name == "nt":
            import msvcrt

            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    finally:
        try:
            fh.close()
        except OSError:
            pass


def start_bridge_update(
    payload: Any,
    *,
    plugin_dir: Path = PLUGIN_DIR,
    own_home: Optional[Path] = None,
    served_profiles: Optional[Any] = None,
    health_url: Optional[str] = None,
    adapter: Any = None,
    fetcher: Callable[[str, int], bytes] = fetch_official_bytes,
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
    detach_checker: Optional[Callable[[], tuple[bool, Optional[str]]]] = None,
    cgroup_unit_fn: Callable[[], Optional[tuple[str, str]]] = parse_systemd_cgroup_unit,
    unit_inspector: Callable[[str, str], Optional[SystemdUnitInfo]] = inspect_systemd_unit,
    systemd_run_finder: Callable[[], Optional[str]] = _find_systemd_run,
    user_manager_checker: Callable[[], tuple[bool, Optional[str]]] = systemd_user_manager_available,
    hermes_unit_recognizer: Callable[[str, str, Optional[Path]], bool] = _is_hermes_recognized_systemd_unit,
    start_time_reader: Callable[[int], Optional[int]] = read_process_start_time,
    gateway_pid: Optional[int] = None,
    euid_fn: Optional[Callable[[], int]] = None,
    worker_spawner: Optional[Callable[[Path], int]] = None,
    busy_counter: Optional[Callable[[], Any]] = None,
) -> tuple[int, dict[str, Any]]:
    """Validate, verify, stage, and start a detached bridge plugin update.

    Returns ``(http_status, response_dict)``.
    Takes an exclusive lock and records ``downloading`` state before fetching so concurrent
    requests during the download return ``200`` with ``already_in_progress: True`` and never
    spawn a second download or worker.
    """
    channel, interrupt = parse_start_request(payload)

    resolved_home = resolve_own_hermes_home(plugin_dir, process_home=own_home)
    root_plugin_dir = _resolve_state_plugin_dir(plugin_dir, resolved_home)

    # Acquire exclusive lock (in-process + OS file lock) before checking or downloading.
    if not _START_THREAD_LOCK.acquire(blocking=False):
        existing = read_update_state(root_plugin_dir, own_home=resolved_home) or {
            "status": "downloading",
            "channel": channel,
        }
        return 200, {
            "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
            "already_in_progress": True,
            "update": _sanitize_public_state(existing),
        }

    lock_fh: Any = None
    state_path = _state_file(root_plugin_dir)
    prior_state_raw: Optional[str] = None
    wrote_downloading = False
    try:
        lock_fh = _try_acquire_file_lock(_lock_file(root_plugin_dir))
        if lock_fh is None:
            existing = read_update_state(root_plugin_dir, own_home=resolved_home) or {
                "status": "downloading",
                "channel": channel,
            }
            return 200, {
                "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
                "already_in_progress": True,
                "update": _sanitize_public_state(existing),
            }

        # Idempotency: a second request while one is active/waiting changes nothing.
        existing = read_update_state(root_plugin_dir, own_home=resolved_home)
        if existing is not None and existing.get("status") in ACTIVE_STATUSES:
            return 200, {
                "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
                "already_in_progress": True,
                "update": _sanitize_public_state(existing),
            }

        eff_pid = os.getpid() if gateway_pid is None else gateway_pid
        targets = discover_target_plugin_dirs(
            plugin_dir,
            own_home=resolved_home,
            served_profiles=served_profiles,
            gateway_pid=eff_pid,
        )
        if not targets:
            raise UpdateError(
                "no_targets",
                "No enabled iris-gateway-bridge plugin folder was found to update.",
                409,
            )

        plan = resolve_restart_plan(
            own_home=resolved_home,
            gateway_pid=eff_pid,
            hermes_finder=hermes_finder,
            detach_checker=detach_checker,
            cgroup_unit_fn=cgroup_unit_fn,
            unit_inspector=unit_inspector,
            systemd_run_finder=systemd_run_finder,
            user_manager_checker=user_manager_checker,
            hermes_unit_recognizer=hermes_unit_recognizer,
            euid_fn=euid_fn,
        )
        if not plan.can_restart:
            raise UpdateError(
                "cannot_restart",
                plan.reason or "Cannot restart this gateway automatically. Update the plugin manually on this host.",
                501,
            )

        if state_path.is_file():
            try:
                prior_state_raw = state_path.read_text(encoding="utf-8")
            except OSError:
                prior_state_raw = None

        adapter_health_url = _detect_adapter_health_url(adapter) if adapter is not None else None
        candidate_health_url = health_url if health_url is not None else adapter_health_url
        validated_health_url = (
            candidate_health_url
            if _is_allowed_health_url(candidate_health_url, allowed_url=adapter_health_url)
            else None
        )

        active_source_dir = plugin_dir if any(_same_path(plugin_dir, t) for t in targets) else targets[0]
        running_ver, running_fp = _running_plugin_code(active_source_dir)
        job_id = uuid.uuid4().hex
        now = int(time.time())
        gw_start_time = start_time_reader(eff_pid)
        downloading_record: dict[str, Any] = {
            "job_id": job_id,
            "status": "downloading",
            "channel": channel,
            "interrupt": interrupt,
            "from_version": running_ver,
            "to_version": None,
            "to_fingerprint": None,
            "source_ref": None,
            "root_plugin_dir": str(root_plugin_dir),
            "gateway_hermes_home": str(resolved_home),
            "targets": [str(t) for t in targets],
            "hermes_bin": plan.hermes_bin,
            "restart_strategy": plan.strategy,
            "gateway_pid": eff_pid,
            "gateway_start_time": gw_start_time,
            "gateway_unit": plan.unit_name,
            "gateway_unit_scope": plan.unit_scope,
            "initial_n_restarts": plan.n_restarts,
            "health_url": validated_health_url,
            "health_bind_url": adapter_health_url,
            "live_sessions": None,
            "background_tasks": None,
            "swapped": False,
            "message": f"Downloading and verifying official {channel} bridge plugin update…",
            "started_at": now,
            "updated_at": now,
            "worker_pid": os.getpid(),
        }
        _write_json_atomic(state_path, downloading_record)
        wrote_downloading = True

        pkg = download_verified_package(channel, fetcher=fetcher)
        already_current, oldest_ver = check_version_progression(
            pkg, targets, loaded_version=running_ver, loaded_fingerprint=running_fp
        )
        if already_current:
            updated_record = {
                "status": "updated",
                "job_id": None,
                "channel": channel,
                "from_version": oldest_ver,
                "to_version": pkg.version,
                "message": f"Bridge plugin is already up to date (v{pkg.version}).",
                "live_sessions": None,
                "background_tasks": None,
                "can_interrupt": False,
                "can_cancel": False,
                "updated_at": int(time.time()),
            }
            _write_json_atomic(state_path, updated_record)
            wrote_downloading = False
            return 200, {
                "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
                "already_up_to_date": True,
                "update": updated_record,
            }

        stage_verified_package(root_plugin_dir, pkg)
        for stale_flag in (_interrupt_flag(root_plugin_dir), _cancel_flag(root_plugin_dir)):
            try:
                stale_flag.unlink()
            except FileNotFoundError:
                pass

        # Snapshot current live work (chats, cron jobs, delegations, background tasks) before spawning worker.
        if busy_counter is not None:
            counts_now = _normalize_busy_probe_result(busy_counter())
        else:
            runner_work = _count_runner_active_work()
            counts_now = ActiveWorkCounts(
                chats=max(count_running_api_sessions(), runner_work.chats),
                background_tasks=max(count_active_background_tasks(), runner_work.background_tasks),
                cron_jobs=runner_work.cron_jobs,
                delegations=runner_work.delegations,
            )
        write_busy_snapshot(
            root_plugin_dir,
            running_sessions=counts_now.chats,
            background_tasks=counts_now.background_tasks,
            cron_jobs=counts_now.cron_jobs,
            delegations=counts_now.delegations,
        )

        initial_status = "restarting" if interrupt else ("waiting_for_idle" if counts_now.is_busy else "queued")
        initial_message = (
            f"Waiting for {counts_now.phrase()} to finish before restarting the gateway…"
            if initial_status == "waiting_for_idle"
            else f"Starting bridge plugin update to v{pkg.version}…"
        )
        state_record: dict[str, Any] = {
            "job_id": job_id,
            "status": initial_status,
            "channel": channel,
            "interrupt": interrupt,
            "from_version": oldest_ver,
            "to_version": pkg.version,
            "to_fingerprint": pkg.fingerprint,
            "source_ref": pkg.source_ref,
            "root_plugin_dir": str(root_plugin_dir),
            "gateway_hermes_home": str(resolved_home),
            "targets": [str(t) for t in targets],
            "hermes_bin": plan.hermes_bin,
            "restart_strategy": plan.strategy,
            "gateway_pid": eff_pid,
            "gateway_start_time": gw_start_time,
            "gateway_unit": plan.unit_name,
            "gateway_unit_scope": plan.unit_scope,
            "initial_n_restarts": plan.n_restarts,
            "health_url": validated_health_url,
            "health_bind_url": adapter_health_url,
            "live_sessions": counts_now.live_sessions_total or None,
            "background_tasks": counts_now.background_tasks_total or None,
            "swapped": False,
            "message": initial_message,
            "started_at": now,
            "updated_at": int(time.time()),
            "worker_pid": None,
        }
        _write_json_atomic(state_path, state_record)

        if worker_spawner is not None:
            pid = worker_spawner(state_path)
        else:
            pid = spawn_detached_worker(
                state_path,
                systemd_scope_fn=lambda: plan.unit_scope,
                systemd_run_finder=systemd_run_finder,
                unit_inspector=unit_inspector,
                euid_fn=euid_fn,
                hermes_home=resolved_home,
            )

        latest = _read_raw_state_file(root_plugin_dir)
        if not isinstance(latest, dict) or latest.get("job_id") != job_id:
            state_record["worker_pid"] = pid or None
            _write_json_atomic(state_path, state_record)
        else:
            if latest.get("worker_pid") is None and pid:
                latest["worker_pid"] = pid
                _write_json_atomic(state_path, latest)
            state_record = latest
        wrote_downloading = False

        if not interrupt and busy_counter is None:
            _start_busy_monitor(root_plugin_dir, job_id=job_id)

        return 202, {
            "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
            "update": _sanitize_public_state(state_record),
        }
    except Exception:
        # Roll back the temporary downloading marker on any failure before worker spawn.
        if wrote_downloading:
            try:
                if prior_state_raw is not None:
                    tmp = state_path.with_suffix(".json.tmp")
                    tmp.write_text(prior_state_raw, encoding="utf-8")
                    os.replace(tmp, state_path)
                else:
                    state_path.unlink()
            except OSError:
                pass
        raise
    finally:
        _release_file_lock(lock_fh)
        _START_THREAD_LOCK.release()


def interrupt_bridge_update(
    payload: Any = None,
    *,
    plugin_dir: Path = PLUGIN_DIR,
    own_home: Optional[Path] = None,
) -> dict[str, Any]:
    """Signal a waiting update worker to interrupt live sessions and restart now."""
    if payload is not None and payload != {}:
        if not isinstance(payload, dict) or payload:
            raise UpdateError("invalid_params", "Interrupt accepts no parameters.", 400)
    hermes_home = resolve_own_hermes_home(plugin_dir, process_home=own_home)
    root_plugin_dir = _resolve_state_plugin_dir(plugin_dir, hermes_home)
    existing = read_update_state(root_plugin_dir, own_home=hermes_home)
    if existing is None or existing.get("status") != "waiting_for_idle":
        raise UpdateError("not_waiting", "No bridge plugin update is currently waiting for running chats.", 409)
    flag = _interrupt_flag(root_plugin_dir)
    flag.parent.mkdir(parents=True, exist_ok=True)
    flag.write_text("interrupt\n", encoding="utf-8")
    return {
        "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
        "update": _sanitize_public_state(existing),
    }


def cancel_bridge_update(
    payload: Any = None,
    *,
    plugin_dir: Path = PLUGIN_DIR,
    own_home: Optional[Path] = None,
) -> dict[str, Any]:
    """Cancel a queued or waiting bridge plugin update before files are swapped."""
    if payload is not None and payload != {}:
        if not isinstance(payload, dict) or payload:
            raise UpdateError("invalid_params", "Cancel accepts no parameters.", 400)
    hermes_home = resolve_own_hermes_home(plugin_dir, process_home=own_home)
    root_plugin_dir = _resolve_state_plugin_dir(plugin_dir, hermes_home)
    existing = read_update_state(root_plugin_dir, own_home=hermes_home)
    if (
        existing is None
        or existing.get("status") not in CANCELLABLE_STATUSES
        or bool(existing.get("swapped"))
    ):
        raise UpdateError(
            "not_cancellable",
            "No waiting bridge plugin update can be cancelled right now.",
            409,
        )
    flag = _cancel_flag(root_plugin_dir)
    flag.parent.mkdir(parents=True, exist_ok=True)
    flag.write_text("cancel\n", encoding="utf-8")

    # If the worker is no longer alive, finalize cancellation immediately.
    if not _is_worker_alive(existing):
        targets = [Path(p) for p in existing.get("targets") or [] if isinstance(p, str)] or [root_plugin_dir]
        _cleanup_work_artifacts(root_plugin_dir, targets)
        existing["status"] = "cancelled"
        existing["message"] = "Bridge plugin update cancelled. The previous bridge plugin was kept."
        existing["updated_at"] = int(time.time())
        try:
            _write_json_atomic(_state_file(root_plugin_dir), existing)
        except OSError:
            pass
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
    try:
        status, data = await asyncio.to_thread(start_bridge_update, body, adapter=adapter)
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


async def handle_update_cancel(adapter: Any, request: Any) -> Any:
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
        data = await asyncio.to_thread(cancel_bridge_update, body)
    except UpdateError as exc:
        return _error(exc.message, exc.status, exc.code)
    return _json(data, status=200)


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", ROUTE_PREFIX, handle_update_status),
    ("POST", ROUTE_PREFIX, handle_update_start),
    ("POST", f"{ROUTE_PREFIX}/interrupt", handle_update_interrupt),
    ("POST", f"{ROUTE_PREFIX}/cancel", handle_update_cancel),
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


def _configure_worker_logging(state_path: Path) -> None:
    try:
        log_path = state_path.parent / "worker.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        handler = logging.FileHandler(log_path, encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
    except OSError:
        pass


def _main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[0] == "--worker":
        state_path = Path(argv[1])
        _configure_worker_logging(state_path)
        result = run_worker(state_path)
        return 0 if result.get("status") in ("updated", "cancelled") else 1
    sys.stderr.write("Usage: bridge_update.py --worker <state.json>\n")
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
