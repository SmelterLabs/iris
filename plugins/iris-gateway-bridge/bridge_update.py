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
LOCK_FILE_NAME = "lock"
BUSY_FILE_NAME = "busy.json"
LOADED_MARKER_NAME = "loaded.json"

ROUTE_PREFIX = "/api/iris/bridge/update"
RESTART_REFUSAL_MARKER = "Refusing to restart the gateway:"
IDLE_RETRY_SECS = 5.0
IDLE_WAIT_MAX_SECS = 30 * 60.0
BUSY_SNAPSHOT_MAX_AGE_SECS = 15.0
HEALTH_VERIFY_TIMEOUT_SECS = 90.0
HEALTH_POLL_INTERVAL_SECS = 1.0
RESTORE_VERIFY_TIMEOUT_SECS = 30.0
RESTART_COMMAND_TIMEOUT_SECS = 120.0

ACTIVE_STATUSES = frozenset({"downloading", "queued", "waiting_for_idle", "restarting", "verifying", "restoring"})
PLUGIN_DIR = Path(__file__).resolve().parent

_START_THREAD_LOCK = threading.Lock()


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


def busy_work_phrase(live_sessions: int, background_tasks: int) -> str:
    """Plain-English phrase describing running chats and/or background tasks."""
    parts: list[str] = []
    if live_sessions > 0:
        parts.append(live_session_phrase(live_sessions))
    if background_tasks > 0:
        parts.append("1 background task" if background_tasks == 1 else f"{background_tasks} background tasks")
    return " and ".join(parts) if parts else "running work"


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


def write_busy_snapshot(
    root_plugin_dir: Path,
    *,
    running_sessions: Optional[int] = None,
    background_tasks: Optional[int] = None,
) -> dict[str, Any]:
    """Write current in-gateway active work counts so the detached worker can wait without swapping."""
    rs_count = count_running_api_sessions() if running_sessions is None else max(0, int(running_sessions))
    bg_count = count_active_background_tasks() if background_tasks is None else max(0, int(background_tasks))
    payload = {
        "pid": os.getpid(),
        "updated_at": time.time(),
        "running_sessions": rs_count,
        "background_tasks": bg_count,
    }
    try:
        _write_json_atomic(_busy_file(root_plugin_dir), payload)
    except OSError:
        pass
    return payload


def _read_busy_snapshot(root_plugin_dir: Path) -> tuple[int, int]:
    """Read fresh in-gateway busy counts ``(running_sessions, background_tasks)`` if available."""
    path = _busy_file(root_plugin_dir)
    if not path.is_file():
        return 0, 0
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return 0, 0
    if not isinstance(data, dict):
        return 0, 0
    updated_at = float(data.get("updated_at") or 0)
    if time.time() - updated_at > BUSY_SNAPSHOT_MAX_AGE_SECS:
        return 0, 0
    pid = data.get("pid")
    if isinstance(pid, int) and pid > 0 and not _pid_alive(pid):
        return 0, 0
    rs_count = max(0, int(data.get("running_sessions") or 0))
    bg_count = max(0, int(data.get("background_tasks") or 0))
    return rs_count, bg_count


def _start_busy_monitor(
    root_plugin_dir: Path,
    *,
    job_id: str,
    interval_secs: float = 1.5,
) -> threading.Thread:
    """Keep ``busy.json`` fresh inside the running gateway for every non-final status of ``job_id``."""

    def _loop() -> None:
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

    thread = threading.Thread(target=_loop, name="iris-bridge-update-busy-monitor", daemon=True)
    thread.start()
    return thread


def record_plugin_loaded(
    plugin_dir: Path = PLUGIN_DIR,
    *,
    version: Optional[str] = None,
    fingerprint: Optional[str] = None,
    loaded_at: Optional[float] = None,
) -> Optional[Path]:
    """Write ``.iris-update/loaded.json`` once ``register()`` completes successfully.

    The detached worker checks this marker after restarting the gateway so a plugin that
    raises on import (while ``/health`` stays 200) is detected and rolled back automatically.
    """
    try:
        hermes_home = resolve_hermes_home_from_plugin_dir(plugin_dir)
        root_dir = hermes_home / "plugins" / PLUGIN_NAME
        if not root_dir.is_dir():
            root_dir = plugin_dir
    except UpdateError:
        root_dir = plugin_dir

    use_loaded_globals = False
    try:
        use_loaded_globals = root_dir.resolve() == PLUGIN_DIR.resolve()
    except OSError:
        pass
    ver = version
    fp = fingerprint
    if ver is None and use_loaded_globals and _BRIDGE_INFO:
        ver = getattr(_BRIDGE_INFO, "_LOADED_VERSION", None)
    if fp is None and use_loaded_globals and _BRIDGE_INFO:
        fp = getattr(_BRIDGE_INFO, "_LOADED_FINGERPRINT", None)
    if not ver and _BRIDGE_INFO:
        ver = _BRIDGE_INFO.read_plugin_version(root_dir)
    if not fp and _BRIDGE_INFO:
        fp = _BRIDGE_INFO.compute_code_fingerprint(root_dir)

    marker_path = _loaded_marker_file(root_dir)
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


# ---------------------------------------------------------------------------
# Restart & detach capability detection (systemd / Windows Job / launchd)
# ---------------------------------------------------------------------------


def _linux_systemd_service_scope(cgroup_text: Optional[str] = None) -> Optional[str]:
    """Return ``"user"`` or ``"system"`` if running inside a Linux systemd ``.service`` cgroup."""
    if cgroup_text is None:
        if not sys.platform.startswith("linux"):
            return None
        try:
            cgroup_text = Path("/proc/self/cgroup").read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None
    for line in cgroup_text.splitlines():
        parts = line.split(":", 2)
        path = parts[2].strip() if len(parts) == 3 else line.strip()
        if ".service" not in path:
            continue
        if "/user.slice" in path or "/user@" in path:
            return "user"
        return "system"
    return None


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
    windows_blocked_fn: Callable[[], bool] = _windows_job_blocks_breakaway,
) -> tuple[bool, Optional[str]]:
    """Verify the worker can outlive the gateway under the active service manager."""
    scope = systemd_scope_fn()
    if scope is not None:
        if systemd_run_finder() is None:
            return (
                False,
                "This gateway runs inside a systemd service and systemd-run was not found to launch an independent update worker. Update the plugin manually on this host.",
            )
        if scope == "system" and hasattr(os, "geteuid") and os.geteuid() != 0:
            return (
                False,
                "This gateway runs as a non-root systemd system service and cannot launch a separate systemd scope. Update the plugin manually on this host.",
            )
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


def restart_capability(
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
    *,
    detach_checker: Callable[[], tuple[bool, Optional[str]]] = _detach_capability,
) -> tuple[bool, Optional[str]]:
    """Return ``(can_restart, reason_if_not)``."""
    if hermes_finder() is None:
        return (
            False,
            "Cannot restart this gateway automatically (the hermes command was not found on this host).",
        )
    can_detach, detach_reason = detach_checker()
    if not can_detach:
        return False, detach_reason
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


def reconcile_interrupted_update(
    plugin_dir: Path = PLUGIN_DIR,
    *,
    loaded_version: Optional[str] = None,
    loaded_fingerprint: Optional[str] = None,
    force_dead_worker: bool = False,
) -> Optional[dict[str, Any]]:
    """Reconcile an active update whose detached worker died unexpectedly.

    - If the running gateway already loaded ``to_fingerprint``, mark ``updated`` and clean up.
    - If backups exist for swapped targets, actually restore every target from backup and mark
      ``failed_restored`` (never claim ``failed_restored`` unless restoration actually happened).
    - If no backup exists to restore, mark ``failed`` honestly.
    """
    try:
        hermes_home = resolve_hermes_home_from_plugin_dir(plugin_dir)
        root_dir = hermes_home / "plugins" / PLUGIN_NAME
        if not root_dir.is_dir():
            root_dir = plugin_dir
    except UpdateError:
        root_dir = plugin_dir

    path = _state_file(root_dir)
    data = _read_raw_state_file(root_dir)
    if data is None:
        return None

    status = data.get("status")
    worker_pid = data.get("worker_pid")
    started_at = float(data.get("started_at") or 0)
    if status not in ACTIVE_STATUSES:
        return data
    if not force_dead_worker:
        if not worker_pid or _pid_alive(worker_pid):
            return data
        # Allow a brief startup grace window only before the worker transitions past queued/downloading.
        if status in ("downloading", "queued") and (time.time() - started_at <= 3.0):
            return data

    targets = [Path(p) for p in data.get("targets") or [] if isinstance(p, str)] or [root_dir]
    to_ver = data.get("to_version")
    to_fp = data.get("to_fingerprint")
    from_ver = data.get("from_version")

    marker = _read_loaded_marker(root_dir)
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

    # Case 2: Files were never swapped yet (e.g., died during download/wait before swap).
    if not data.get("swapped"):
        _cleanup_work_artifacts(root_dir, targets)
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


def read_update_state(plugin_dir: Path = PLUGIN_DIR) -> Optional[dict[str, Any]]:
    """Read durable update state from ``<root_plugin_dir>/.iris-update/state.json``."""
    return reconcile_interrupted_update(plugin_dir)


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
    for extra in (_interrupt_flag(root_plugin_dir), _busy_file(root_plugin_dir)):
        try:
            extra.unlink()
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
    *,
    min_loaded_at: float = 0.0,
) -> tuple[bool, Optional[str]]:
    """Verify the restarted gateway is healthy AND the new bridge plugin actually loaded."""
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

    # 3. Verify the restarted gateway actually imported and registered the expected bridge plugin.
    #    Checking files on disk alone is not enough: a plugin that raises on import leaves `/health`
    #    at 200 while the bridge itself is missing.
    marker = _read_loaded_marker(root_plugin_dir)
    if marker is None:
        return False, "The bridge plugin did not report loading after the gateway restarted."
    marker_time = float(marker.get("loaded_at") or 0.0)
    if min_loaded_at > 0.0 and marker_time < min_loaded_at - 1.0:
        return False, "The bridge plugin has not reloaded since the gateway restart began."
    marker_ver = marker.get("version")
    marker_fp = marker.get("fingerprint")
    if expected_version and marker_ver != expected_version:
        return (
            False,
            f"Loaded bridge plugin version ({marker_ver or 'unknown'}) does not match expected v{expected_version}.",
        )
    if expected_fingerprint and marker_fp != expected_fingerprint:
        return False, "Loaded bridge plugin code does not match the verified update."

    # 4. Also confirm files on disk still match.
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
    check_health: Optional[Callable[..., tuple[bool, Optional[str]]]] = None,
    busy_probe: Optional[Callable[[], tuple[int, int]]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    clock_fn: Callable[[], float] = time.monotonic,
    idle_retry_secs: float = IDLE_RETRY_SECS,
    idle_wait_max_secs: float = IDLE_WAIT_MAX_SECS,
    health_timeout_secs: float = HEALTH_VERIFY_TIMEOUT_SECS,
    health_poll_secs: float = HEALTH_POLL_INTERVAL_SECS,
) -> dict[str, Any]:
    """Execute the staged update: backup, wait-for-idle without swapping, swap, restart, verify load, rollback on failure."""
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
    busy_fn = busy_probe or (lambda: _read_busy_snapshot(root_plugin_dir))

    def call_health(
        exp_ver: Optional[str],
        exp_fp: Optional[str],
        min_loaded_at: float,
    ) -> tuple[bool, Optional[str]]:
        if check_health is None:
            return _default_check_health(
                hermes_bin,
                health_url,
                exp_ver,
                exp_fp,
                root_plugin_dir,
                min_loaded_at=min_loaded_at,
            )
        return check_health(hermes_bin, health_url, exp_ver, exp_fp, root_plugin_dir)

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

    def sleep_or_interrupt() -> None:
        nonlocal interrupt
        waited = 0.0
        step = min(0.25, idle_retry_secs)
        while waited < idle_retry_secs:
            if _interrupt_flag(root_plugin_dir).is_file():
                interrupt = True
                return
            sleep_fn(step)
            waited += step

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
    waiting_after_refusal = False
    swapped = False
    restart_started_at = 0.0

    while True:
        if _interrupt_flag(root_plugin_dir).is_file():
            interrupt = True

        # Wait for running chats AND background tasks BEFORE swapping any file into live dirs.
        if not interrupt:
            live_count, bg_count = busy_fn()
            if live_count > 0 or bg_count > 0:
                now = clock_fn()
                if waiting_since is None:
                    waiting_since = now
                if now - waiting_since >= idle_wait_max_secs:
                    _cleanup_work_artifacts(root_plugin_dir, targets)
                    phrase = busy_work_phrase(live_count, bg_count)
                    return save(
                        "failed_restored",
                        f"The gateway stayed busy with {phrase} and did not restart in time. Nothing was stopped and the previous bridge plugin was kept.",
                        swapped_flag=False,
                    )
                phrase = busy_work_phrase(live_count, bg_count)
                save(
                    "waiting_for_idle",
                    f"Waiting for {phrase} to finish before restarting the gateway…",
                    live_sessions=live_count or None,
                    background_tasks=bg_count or None,
                    swapped_flag=False,
                )
                sleep_or_interrupt()
                continue

        # After a Hermes live-session refusal (e.g. cron job or delegation not tracked in busy.json),
        # keep probing for idle WITHOUT re-swapping new files into the running gateway on every tick.
        if waiting_after_refusal and not interrupt:
            code, output = restart_fn(hermes_bin, False)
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
                            f"The gateway stayed busy with {live_session_phrase(live)} and did not restart in time. Nothing was stopped and the previous bridge plugin was kept.",
                            swapped_flag=False,
                        )
                    save(
                        "waiting_for_idle",
                        f"Waiting for {live_session_phrase(live)} to finish before restarting the gateway…",
                        live_sessions=live,
                        swapped_flag=False,
                    )
                    sleep_or_interrupt()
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
            # Probe succeeded: blocking sessions finished. Re-check busy_fn once, then swap and load new plugin.
            waiting_after_refusal = False
            live_after, bg_after = busy_fn()
            if live_after > 0 or bg_after > 0:
                continue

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

        # Clear any pre-restart load marker so health verification proves the NEW gateway loaded the plugin.
        restart_started_at = time.time()
        try:
            _loaded_marker_file(root_plugin_dir).unlink()
        except FileNotFoundError:
            pass

        save(
            "restarting",
            f"Restarting gateway to apply bridge plugin v{to_version}…",
            swapped_flag=True,
        )
        code, output = restart_fn(hermes_bin, interrupt)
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
                    f"The gateway stayed busy with {live_session_phrase(live)} and did not restart in time. Nothing was stopped and the previous bridge plugin was kept.",
                    swapped_flag=False,
                )
            save(
                "waiting_for_idle",
                f"Waiting for {live_session_phrase(live)} to finish before restarting the gateway…",
                live_sessions=live,
                swapped_flag=False,
            )
            sleep_or_interrupt()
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

    # Restart command succeeded — verify the gateway comes back healthy AND the new plugin loaded.
    save(
        "verifying",
        f"Waiting for gateway health check and bridge plugin v{to_version} to load…",
        swapped_flag=True,
    )
    deadline = clock_fn() + health_timeout_secs
    last_reason: Optional[str] = None
    healthy = False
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

    # Health or plugin-load check failed — restore previous plugin copy and restart gateway back onto it.
    prev_label = f"v{from_version}" if from_version else "previous version"
    save("restoring", f"Gateway did not come back healthy; restoring {prev_label}…", swapped_flag=True)
    restore_all()
    restore_started_at = time.time()
    try:
        _loaded_marker_file(root_plugin_dir).unlink()
    except FileNotFoundError:
        pass
    restart_fn(hermes_bin, True)
    restore_deadline = clock_fn() + RESTORE_VERIFY_TIMEOUT_SECS
    restored_healthy = False
    while True:
        ok, _ = call_health(from_version, None, restore_started_at)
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
    return save("failed_restored", msg, swapped_flag=False)


def _build_detached_worker_command(
    state_file_path: Path,
    script_path: Path,
    *,
    systemd_scope_fn: Callable[[], Optional[str]] = _linux_systemd_service_scope,
    systemd_run_finder: Callable[[], Optional[str]] = lambda: shutil.which("systemd-run"),
) -> list[str]:
    """Build the command that launches the worker outside any systemd service cgroup."""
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
    unit_name = f"iris-bridge-update-{uuid.uuid4().hex[:12]}"
    if scope == "user":
        return [sd_run, "--user", "--scope", "--collect", f"--unit={unit_name}", "--", *base_cmd]
    if hasattr(os, "geteuid") and os.geteuid() != 0:
        raise UpdateError(
            "cannot_detach",
            "This gateway runs as a non-root systemd system service and cannot launch a separate systemd scope. Update the plugin manually on this host.",
            501,
        )
    return [sd_run, "--scope", "--collect", f"--unit={unit_name}", "--", *base_cmd]


def spawn_detached_worker(
    state_file_path: Path,
    script_path: Path = Path(__file__).resolve(),
    *,
    systemd_scope_fn: Callable[[], Optional[str]] = _linux_systemd_service_scope,
    systemd_run_finder: Callable[[], Optional[str]] = lambda: shutil.which("systemd-run"),
    windows_blocked_fn: Callable[[], bool] = _windows_job_blocks_breakaway,
) -> int:
    """Spawn ``bridge_update.py --worker <state_file>`` outside the gateway's service cgroup/job."""
    if windows_blocked_fn():
        raise UpdateError(
            "cannot_detach",
            "This gateway runs inside a Windows service job that blocks detached update workers. Update the plugin manually on this host.",
            501,
        )

    cmd = _build_detached_worker_command(
        state_file_path,
        script_path,
        systemd_scope_fn=systemd_scope_fn,
        systemd_run_finder=systemd_run_finder,
    )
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
    health_url: Optional[str] = None,
    fetcher: Callable[[str, int], bytes] = fetch_official_bytes,
    hermes_finder: Callable[[], Optional[str]] = find_hermes_cli,
    detach_checker: Callable[[], tuple[bool, Optional[str]]] = _detach_capability,
    worker_spawner: Callable[[Path], int] = spawn_detached_worker,
    busy_counter: Optional[Callable[[], tuple[int, int]]] = None,
) -> tuple[int, dict[str, Any]]:
    """Validate, verify, stage, and start a detached bridge plugin update.

    Returns ``(http_status, response_dict)``.
    Takes an exclusive lock and records ``downloading`` state before fetching so concurrent
    requests during the download return ``200`` with ``already_in_progress: True`` and never
    spawn a second download or worker.
    """
    channel, interrupt = parse_start_request(payload)

    hermes_home = resolve_hermes_home_from_plugin_dir(plugin_dir)
    root_plugin_dir = hermes_home / "plugins" / PLUGIN_NAME
    if not root_plugin_dir.is_dir():
        root_plugin_dir = plugin_dir

    # Acquire exclusive lock (in-process + OS file lock) before checking or downloading.
    if not _START_THREAD_LOCK.acquire(blocking=False):
        existing = read_update_state(root_plugin_dir) or {"status": "downloading", "channel": channel}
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
            existing = read_update_state(root_plugin_dir) or {"status": "downloading", "channel": channel}
            return 200, {
                "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
                "already_in_progress": True,
                "update": _sanitize_public_state(existing),
            }

        # Idempotency: a second request while one is active/waiting changes nothing.
        existing = read_update_state(root_plugin_dir)
        if existing is not None and existing.get("status") in ACTIVE_STATUSES:
            return 200, {
                "bridge": _BRIDGE_INFO.bridge_meta(1) if _BRIDGE_INFO else {"version": 1},
                "already_in_progress": True,
                "update": _sanitize_public_state(existing),
            }

        can_restart, reason = restart_capability(hermes_finder, detach_checker=detach_checker)
        if not can_restart:
            raise UpdateError(
                "cannot_restart",
                reason or "Cannot restart this gateway automatically. Update the plugin manually on this host.",
                501,
            )
        hermes_bin = hermes_finder()
        assert hermes_bin is not None

        targets = discover_target_plugin_dirs(plugin_dir)
        if not targets:
            raise UpdateError(
                "no_targets",
                "No enabled iris-gateway-bridge plugin folder was found to update.",
                409,
            )

        if state_path.is_file():
            try:
                prior_state_raw = state_path.read_text(encoding="utf-8")
            except OSError:
                prior_state_raw = None

        job_id = uuid.uuid4().hex
        now = int(time.time())
        downloading_record: dict[str, Any] = {
            "job_id": job_id,
            "status": "downloading",
            "channel": channel,
            "interrupt": interrupt,
            "from_version": _BRIDGE_INFO.read_plugin_version(root_plugin_dir) if _BRIDGE_INFO else None,
            "to_version": None,
            "to_fingerprint": None,
            "source_ref": None,
            "root_plugin_dir": str(root_plugin_dir),
            "targets": [str(t) for t in targets],
            "hermes_bin": hermes_bin,
            "health_url": health_url if _is_loopback_http_url(health_url) else None,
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
        loaded_ver = _BRIDGE_INFO.read_plugin_version(root_plugin_dir) if _BRIDGE_INFO else None
        loaded_fp = _BRIDGE_INFO.compute_code_fingerprint(root_plugin_dir) if _BRIDGE_INFO else None
        already_current, oldest_ver = check_version_progression(
            pkg, targets, loaded_version=loaded_ver, loaded_fingerprint=loaded_fp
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
        try:
            _interrupt_flag(root_plugin_dir).unlink()
        except FileNotFoundError:
            pass

        # Snapshot current live work (running chats + background tasks) before spawning the worker.
        if busy_counter is not None:
            rs_now, bg_now = busy_counter()
        else:
            rs_now, bg_now = count_running_api_sessions(), count_active_background_tasks()
        write_busy_snapshot(root_plugin_dir, running_sessions=rs_now, background_tasks=bg_now)

        initial_status = "restarting" if interrupt else ("waiting_for_idle" if (rs_now > 0 or bg_now > 0) else "queued")
        initial_message = (
            f"Waiting for {busy_work_phrase(rs_now, bg_now)} to finish before restarting the gateway…"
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
            "targets": [str(t) for t in targets],
            "hermes_bin": hermes_bin,
            "health_url": health_url if _is_loopback_http_url(health_url) else None,
            "live_sessions": rs_now or None,
            "background_tasks": bg_now or None,
            "swapped": False,
            "message": initial_message,
            "started_at": now,
            "updated_at": int(time.time()),
            "worker_pid": None,
        }
        _write_json_atomic(state_path, state_record)
        pid = worker_spawner(state_path)
        latest = _read_raw_state_file(root_plugin_dir)
        if not isinstance(latest, dict) or latest.get("job_id") != job_id or latest.get("worker_pid") is None:
            state_record["worker_pid"] = pid
            _write_json_atomic(state_path, state_record)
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
