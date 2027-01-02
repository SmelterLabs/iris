"""Attachment support for the Iris composer, served on the gateway's own listener.

Routes (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET    /api/iris/attachments/capabilities``
- ``PUT    /api/iris/attachments/uploads?name=<file name>[&kind=picture]`` (body: the raw file bytes)
- ``DELETE /api/iris/attachments/uploads?path=<absolute path>``
- ``GET    /api/iris/fs/files?root=<absolute folder>&q=<search text>&limit=<n>&hidden=0|1``
- ``POST   /api/iris/fs/check`` (JSON body: ``{"root": <folder | null>, "paths": [...]}``)
- ``GET    /api/iris/models/vision?provider=<slug>&model=<id>``

They let Iris hand a file to an agent that runs on another computer (the file is copied to the
gateway host and the agent is given its path there), offer a picker for the files of a project
folder on that host, and ask whether a model accepts images.

Design rules:

- The same bearer token as every other gateway route. A request without a usable bearer-token
  check is refused (fail closed).
- Uploads go to one folder, ``<HERMES_HOME>/attachments``, under a name this module chooses
  (``iris_<random>_<cleaned name>``). The caller's name never selects a folder. A picture sent
  with a steer (``kind=picture``) goes to ``<HERMES_HOME>/cache/iris-pictures`` instead: the
  media cache is where Hermes's vision tool may read a host file even when the agent's commands
  run in a sandbox. Such an upload must be a PNG, JPEG, GIF or WebP picture.
- An upload is read as a stream and written to a temporary file that is renamed when complete,
  so a large file is never held in memory and a broken upload leaves nothing behind.
- Only files this module wrote can be deleted: directly inside the upload folder, with the
  ``iris_`` prefix. Uploads older than 14 days are removed when the next upload arrives.
- The file search names files and folders and reports sizes. File contents are never opened or
  read, linked folders are never entered, and only absolute roots on this computer are accepted.
  Folders that usually hold keys are named but not searched, and refused as a root.
- The vision answer comes from Hermes's own lookup. When that helper is missing or fails the
  answer is ``null`` (unknown), never a guess.
"""

from __future__ import annotations

import asyncio
import functools
import hashlib
import re
import json
import logging
import os
import secrets
import stat
import threading
import time
import unicodedata
import urllib.parse
from collections import deque
from types import SimpleNamespace
from typing import Any, Callable, Optional

from .local_links import LeadsAway, exact, is_link, look, names_elsewhere, realpath
from .secret_files import NotAFile, SecretFile, SecretRule, in_refused_folder, names_secret, open_checked

logger = logging.getLogger(__name__)

BRIDGE_API_VERSION = 1
CAPABILITIES_PATH = "/api/iris/attachments/capabilities"
UPLOADS_PATH = "/api/iris/attachments/uploads"
FILES_PATH = "/api/iris/fs/files"
CHECK_FILES_PATH = "/api/iris/fs/check"
VISION_PATH = "/api/iris/models/vision"
MEDIA_PATH = "/api/iris/media"

MAX_CHECK_PATHS = 100
MAX_CHECK_BODY_BYTES = 64 * 1024
MAX_AMBIGUOUS_PATHS = 8

MAX_MEDIA_BYTES = 25 * 1024 * 1024
MEDIA_MIME_BY_EXT: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".svg": "image/svg+xml",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/opus",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".m4v": "video/mp4",
    ".ogv": "video/ogg",
}

MAX_UPLOAD_BYTES = 256 * 1024 * 1024
MAX_UPLOAD_STORAGE_BYTES = 1024 * 1024 * 1024
MAX_UPLOAD_FILES = 500
MAX_CONCURRENT_UPLOADS = 4
MAX_UPLOADS_PER_WINDOW = 30
UPLOAD_RATE_WINDOW_SECONDS = 60.0
UPLOAD_CHUNK_BYTES = 65536
# Advance streaming quota reservations in 8 MiB steps so large chunked uploads do not rescan the
# upload folder for every 64 KiB chunk.
UPLOAD_RESERVE_STEP_BYTES = 8 * 1024 * 1024
UPLOAD_FOLDER_NAME = "attachments"
PICTURE_FOLDER = ("cache", "iris-pictures")
PICTURE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp"})
UPLOAD_PREFIX = "iris_"
UPLOAD_TEMP_SUFFIX = ".part"
MAX_NAME_LENGTH = 120
FALLBACK_NAME = "file"
UPLOAD_MAX_AGE_SECONDS = 14 * 24 * 60 * 60
# Matches Iris's own attachment store grace period so a recently uploaded file is not evicted
# out from under an active agent turn when storage fills.
UPLOAD_RECLAIM_GRACE_SECONDS = 5 * 60

MAX_PATH_LENGTH = 4096
DEFAULT_SEARCH_LIMIT = 200
MAX_SEARCH_LIMIT = 500
MAX_SCAN = 20000
MAX_DEPTH = 12
MAX_QUERY_LENGTH = 512

# Folders that hold dependencies, build output or tool state rather than a project's own files.
SKIPPED_DIRECTORIES = frozenset(
    {
        ".git",
        "node_modules",
        "target",
        "dist",
        "build",
        "out",
        ".venv",
        "venv",
        "env",
        "__pycache__",
        ".next",
        ".nuxt",
        ".svelte-kit",
        ".cache",
        ".idea",
        ".vscode",
        ".gradle",
        ".mypy_cache",
        ".pytest_cache",
        ".tox",
        "coverage",
    }
)
# Skipped only as this pair: a folder named like the second directly inside the first.
SKIPPED_NESTED_DIRECTORIES = frozenset({("vendor", "bundle")})

_FORBIDDEN_NAME_CHARACTERS = frozenset('\\/:*?"<>|')
_WINDOWS_HIDDEN_OR_SYSTEM = 0x2 | 0x4


class AttachmentError(Exception):
    """A request these routes refuse, with the HTTP status and a stable error code."""

    def __init__(
        self,
        message: str,
        status: int,
        code: str,
        headers: Optional[dict[str, str]] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.headers = headers


class _UploadLimiter:
    """Per-client concurrency and sliding-window rate limiter for uploads."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._clients: dict[str, tuple[int, deque[float]]] = {}

    def reset(self) -> None:
        with self._lock:
            self._clients.clear()

    def acquire(self, client_key: str) -> None:
        now = time.monotonic()
        window = UPLOAD_RATE_WINDOW_SECONDS
        with self._lock:
            if len(self._clients) > 64:
                stale = []
                for key, (active, recent) in self._clients.items():
                    while recent and now - recent[0] >= window:
                        recent.popleft()
                    if active == 0 and not recent:
                        stale.append(key)
                for key in stale:
                    del self._clients[key]
            active, recent = self._clients.get(client_key, (0, deque()))
            while recent and now - recent[0] >= window:
                recent.popleft()
            if active >= MAX_CONCURRENT_UPLOADS:
                raise AttachmentError(
                    "Too many uploads are already in progress. Wait for one to finish and try again.",
                    429,
                    "rate_limited",
                    headers={"Retry-After": "5"},
                )
            if len(recent) >= MAX_UPLOADS_PER_WINDOW:
                retry_after = max(1, int(window - (now - recent[0])))
                raise AttachmentError(
                    "Too many uploads in a short time. Wait a moment and try again.",
                    429,
                    "rate_limited",
                    headers={"Retry-After": str(retry_after)},
                )
            recent.append(now)
            self._clients[client_key] = (active + 1, recent)

    def release(self, client_key: str) -> None:
        with self._lock:
            entry = self._clients.get(client_key)
            if entry is None:
                return
            active, recent = entry
            active = max(0, active - 1)
            if active == 0 and not recent:
                del self._clients[client_key]
            else:
                self._clients[client_key] = (active, recent)


_UPLOAD_LIMITER = _UploadLimiter()
_QUOTA_LOCK = threading.Lock()
# token -> (normalized_folder, reserved_bytes)
_IN_FLIGHT_UPLOADS: dict[str, tuple[str, int]] = {}


def _upload_client_key(request: Any) -> str:
    remote = getattr(request, "remote", None)
    return remote.strip() if isinstance(remote, str) and remote.strip() else "default"


def _norm_folder(folder: str) -> str:
    return os.path.normcase(os.path.normpath(folder))


def _folder_usage(folder: str, exclude_token: Optional[str] = None) -> tuple[int, int]:
    """Total bytes and file count of iris uploads in ``folder``, including concurrent reservations."""
    norm = _norm_folder(folder)
    exclude_part = f"{UPLOAD_PREFIX}{exclude_token}{UPLOAD_TEMP_SUFFIX}" if exclude_token else None
    total_bytes = 0
    file_count = 0
    part_sizes: dict[str, int] = {}
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                try:
                    if not entry.name.startswith(UPLOAD_PREFIX):
                        continue
                    if exclude_part and entry.name == exclude_part:
                        continue
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    size = entry.stat(follow_symlinks=False).st_size
                    total_bytes += size
                    file_count += 1
                    if entry.name.endswith(UPLOAD_TEMP_SUFFIX):
                        tok = entry.name[len(UPLOAD_PREFIX) : -len(UPLOAD_TEMP_SUFFIX)]
                        part_sizes[tok] = size
                except OSError:
                    continue
    except OSError:
        pass

    for tok, (tok_folder, reserved) in _IN_FLIGHT_UPLOADS.items():
        if tok == exclude_token or tok_folder != norm:
            continue
        on_disk = part_sizes.get(tok)
        if on_disk is None:
            file_count += 1
            total_bytes += reserved
        elif reserved > on_disk:
            total_bytes += reserved - on_disk

    return total_bytes, file_count


def _quota_exceeded() -> AttachmentError:
    return AttachmentError(
        "Attachment storage on this host is full while recent uploads are still in use. Wait a few minutes for older uploads to clear automatically and try again.",
        507,
        "storage_quota_exceeded",
    )


def _reclaim_finished_uploads(
    folder: str,
    used_bytes: int,
    used_files: int,
    required_bytes: int,
) -> None:
    """Evict the oldest finished ``iris_*`` uploads past ``UPLOAD_RECLAIM_GRACE_SECONDS``.

    Stops as soon as ``required_bytes`` and one additional file fit within the quota. Never
    removes files younger than the grace period, in-progress ``.part`` uploads, or non-Iris files.
    """
    now = time.time()
    candidates: list[tuple[float, int, str]] = []
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                try:
                    if not entry.name.startswith(UPLOAD_PREFIX):
                        continue
                    if entry.name.endswith(UPLOAD_TEMP_SUFFIX):
                        continue
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                    if now - st.st_mtime < UPLOAD_RECLAIM_GRACE_SECONDS:
                        continue
                    candidates.append((st.st_mtime, st.st_size, entry.path))
                except OSError:
                    continue
    except OSError:
        return

    candidates.sort(key=lambda item: item[0])
    for _mtime, size, path in candidates:
        if used_files + 1 <= MAX_UPLOAD_FILES and used_bytes + required_bytes <= MAX_UPLOAD_STORAGE_BYTES:
            break
        try:
            os.unlink(path)
        except OSError:
            continue
        used_bytes = max(0, used_bytes - size)
        used_files = max(0, used_files - 1)


def _ensure_quota_space(
    folder: str,
    token: str,
    required_bytes: int,
    *,
    sweep_first: bool,
) -> tuple[int, int]:
    """Ensure ``required_bytes`` and one file fit under ``_QUOTA_LOCK``, reclaiming oldest finished
    uploads past ``UPLOAD_RECLAIM_GRACE_SECONDS`` before raising 507."""
    if sweep_first:
        try:
            sweep_old_uploads(folder)
        except Exception:  # cleanup never fails an upload
            pass
    used_bytes, used_files = _folder_usage(folder, exclude_token=token)
    if used_files + 1 <= MAX_UPLOAD_FILES and used_bytes + required_bytes <= MAX_UPLOAD_STORAGE_BYTES:
        return used_bytes, used_files
    if not sweep_first:
        try:
            sweep_old_uploads(folder)
        except Exception:
            pass
        used_bytes, used_files = _folder_usage(folder, exclude_token=token)
        if used_files + 1 <= MAX_UPLOAD_FILES and used_bytes + required_bytes <= MAX_UPLOAD_STORAGE_BYTES:
            return used_bytes, used_files
    _reclaim_finished_uploads(folder, used_bytes, used_files, required_bytes)
    used_bytes, used_files = _folder_usage(folder, exclude_token=token)
    if used_files + 1 > MAX_UPLOAD_FILES or used_bytes + required_bytes > MAX_UPLOAD_STORAGE_BYTES:
        raise _quota_exceeded()
    return used_bytes, used_files


def _prepare_and_reserve_upload(folder: str, token: str, required_bytes: int) -> None:
    """Create ``folder``, prune expired uploads, reclaim oldest finished uploads if needed, and
    reserve quota for ``token``."""
    os.makedirs(folder, exist_ok=True)
    norm = _norm_folder(folder)
    with _QUOTA_LOCK:
        _ensure_quota_space(folder, token, required_bytes, sweep_first=True)
        _IN_FLIGHT_UPLOADS[token] = (norm, required_bytes)


def _reserve_upload_bytes(
    folder: str, token: str, bytes_so_far: int, *, exact: bool = False
) -> int:
    """Ensure ``bytes_so_far`` fits within ``MAX_UPLOAD_STORAGE_BYTES``, reclaiming expired and
    oldest finished uploads past the grace period before failing.

    Returns the new reservation watermark. Unless ``exact`` is True, reserves ahead in
    ``UPLOAD_RESERVE_STEP_BYTES`` increments (capped to remaining space and a small slice of the
    total quota) so streaming chunked uploads avoid rescanning ``folder`` on every 64 KiB chunk.
    """
    norm = _norm_folder(folder)
    with _QUOTA_LOCK:
        used_bytes, _used_files = _ensure_quota_space(folder, token, bytes_so_far, sweep_first=False)
        if exact:
            new_reserved = bytes_so_far
        else:
            step = min(UPLOAD_RESERVE_STEP_BYTES, MAX_UPLOAD_STORAGE_BYTES // 16)
            available = max(bytes_so_far, MAX_UPLOAD_STORAGE_BYTES - used_bytes)
            new_reserved = min(MAX_UPLOAD_BYTES, available, bytes_so_far + step)
        _IN_FLIGHT_UPLOADS[token] = (norm, new_reserved)
        return new_reserved


def _release_upload_reservation(token: str) -> None:
    with _QUOTA_LOCK:
        _IN_FLIGHT_UPLOADS.pop(token, None)


# --------------------------------------------------------------------------- upload helpers


def hermes_home() -> Optional[str]:
    """The Hermes home folder of the running gateway (the profile's, under ``/p/<profile>``)."""
    try:
        from hermes_constants import get_hermes_home

        home = get_hermes_home()
        if home:
            return str(home)
    except Exception:
        pass
    configured = os.environ.get("HERMES_HOME", "").strip()
    return configured or None


def uploads_dir() -> Optional[str]:
    """The folder uploads are written to, or None when the Hermes home cannot be determined."""
    home = hermes_home()
    if not home:
        return None
    return os.path.join(os.path.abspath(os.path.expanduser(home)), UPLOAD_FOLDER_NAME)


def pictures_dir() -> Optional[str]:
    """The folder pictures of a steer are written to, inside the media cache of the Hermes home."""
    home = hermes_home()
    if not home:
        return None
    return os.path.join(os.path.abspath(os.path.expanduser(home)), *PICTURE_FOLDER)


# Bytes enough to tell the four picture formats apart (WebP needs 12).
PICTURE_HEAD_BYTES = 12


def _looks_like_picture(head: bytes) -> bool:
    return (
        head.startswith(b"\x89PNG\r\n\x1a\n")
        or head.startswith(b"\xff\xd8\xff")
        or head.startswith((b"GIF87a", b"GIF89a"))
        or (head[:4] == b"RIFF" and head[8:12] == b"WEBP")
    )


def clean_name(raw: Any) -> Optional[str]:
    """A safe single file name from the caller's name, or None when no name was given.

    Keeps the last path segment only, drops control characters and the characters no common
    file system accepts, and shortens the result while keeping a short extension.
    """
    if not isinstance(raw, str) or not raw.strip():
        return None
    base = raw.replace("\\", "/").rsplit("/", 1)[-1]
    kept = "".join(
        ch for ch in base if ch not in _FORBIDDEN_NAME_CHARACTERS and unicodedata.category(ch) != "Cc"
    )
    name = kept.strip().rstrip(". ")
    if len(name) > MAX_NAME_LENGTH:
        stem, extension = os.path.splitext(name)
        if stem and 0 < len(extension) <= 20:
            name = stem[: MAX_NAME_LENGTH - len(extension)].rstrip(". ") + extension
        else:
            name = name[:MAX_NAME_LENGTH].rstrip(". ")
    return name or FALLBACK_NAME


def sweep_old_uploads(folder: str, now: Optional[float] = None, max_age: float = UPLOAD_MAX_AGE_SECONDS) -> int:
    """Delete ``iris_*`` files in ``folder`` older than ``max_age`` seconds. Best effort."""
    cutoff = (time.time() if now is None else now) - max_age
    removed = 0
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                try:
                    if not entry.name.startswith(UPLOAD_PREFIX):
                        continue
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    if entry.stat(follow_symlinks=False).st_mtime >= cutoff:
                        continue
                    os.unlink(entry.path)
                    removed += 1
                except OSError:
                    continue
    except OSError:
        return removed
    return removed


def _discard(handle: Any, temp_path: Optional[str]) -> None:
    """Close and remove an unfinished upload. Safe to call for one that never started."""
    if handle is not None:
        try:
            handle.close()
        except Exception:
            pass
    if temp_path:
        try:
            os.unlink(temp_path)
        except OSError:
            pass


def _same_path(left: str, right: str) -> bool:
    return os.path.normcase(os.path.normpath(left)) == os.path.normcase(os.path.normpath(right))


def delete_upload(raw_path: Any, folder: Optional[str]) -> bool:
    """Delete one uploaded file. True when it was removed, False when it was already gone.

    Refuses anything that is not a file this module wrote: after resolving links the path must
    lie directly inside ``folder`` and carry the upload prefix.
    """
    refusal = AttachmentError("This path is not a file uploaded through Iris.", 400, "not_an_upload")
    if not folder or not isinstance(raw_path, str):
        raise refusal
    text = raw_path.strip()
    if not text or len(text) > MAX_PATH_LENGTH or "\x00" in text or not os.path.isabs(text):
        raise refusal
    if names_elsewhere(text) and not _same_path(os.path.dirname(text), folder):
        raise refusal
    try:
        real = realpath(text)
        real_folder = os.path.realpath(folder)
    except (OSError, ValueError):
        raise refusal from None
    if not _same_path(os.path.dirname(real), real_folder):
        raise refusal
    if not os.path.basename(real).startswith(UPLOAD_PREFIX):
        raise refusal
    try:
        mode = os.lstat(real).st_mode
    except FileNotFoundError:
        return False
    except OSError:
        raise refusal from None
    if not stat.S_ISREG(mode):
        raise refusal
    try:
        os.unlink(real)
    except FileNotFoundError:
        return False
    return True


# --------------------------------------------------------------------------- file search


def _flag(value: Any, default: bool) -> bool:
    if not isinstance(value, str) or not value.strip():
        return default
    return value.strip().lower() in ("1", "true", "yes", "on")


def _is_hidden(entry: Any) -> bool:
    if entry.name.startswith("."):
        return True
    try:
        attributes = getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
    except OSError:
        return False
    return bool(attributes & _WINDOWS_HIDDEN_OR_SYSTEM)


def clean_root(raw: Any) -> str:
    """The absolute, normalized folder a search starts from."""
    if not isinstance(raw, str):
        raise AttachmentError("The folder path must be text.", 400, "invalid_path")
    text = raw.strip()
    if len(text) > MAX_PATH_LENGTH or "\x00" in text:
        raise AttachmentError("The folder path is not valid.", 400, "invalid_path")
    if not text or not os.path.isabs(text):
        raise AttachmentError(
            "Enter the full path of the folder, starting from the top of the disk.",
            400,
            "path_not_absolute",
        )
    if names_elsewhere(text):
        raise _root_elsewhere()
    return os.path.normpath(text)


def _root_elsewhere() -> AttachmentError:
    return AttachmentError("Folders on a network share are not searched.", 400, "network_path")


def clamp_limit(raw: Any, default: int = DEFAULT_SEARCH_LIMIT) -> int:
    try:
        value = int(str(raw).strip()) if raw is not None and str(raw).strip() else default
    except (TypeError, ValueError):
        value = default
    return max(1, min(MAX_SEARCH_LIMIT, value))


def _is_skipped_directory(name: str, parent_name: str) -> bool:
    folded = name.casefold()
    return folded in SKIPPED_DIRECTORIES or (parent_name.casefold(), folded) in SKIPPED_NESTED_DIRECTORIES


def _rank(entry: dict[str, Any], words: list[str]) -> tuple:
    path = entry["path"]
    name = entry["name"].casefold()
    in_name = all(word in name for word in words)
    return (0 if in_name else 1, path.count("/"), len(path), path.casefold(), path)


def search_files(
    root: Any,
    query: Any = "",
    limit: int = DEFAULT_SEARCH_LIMIT,
    show_hidden: bool = False,
    max_scan: int = MAX_SCAN,
    max_depth: int = MAX_DEPTH,
) -> tuple[list[dict[str, Any]], bool, int]:
    """Files and folders under ``root`` matching ``query``: ``(entries, truncated, scanned)``.

    Blocking: call from a worker thread. Names and sizes only; no file is opened.
    """
    top = clean_root(root)
    try:
        # Where the folder really is decides, not the way there.
        if in_refused_folder(realpath(top)):
            raise AttachmentError(
                "Iris does not search folders that usually hold passwords or keys.", 403, "path_denied"
            )
        mode = os.stat(top).st_mode
    except LeadsAway:
        raise _root_elsewhere() from None
    except FileNotFoundError:
        raise AttachmentError("This folder does not exist on the host.", 404, "folder_not_found") from None
    except PermissionError:
        raise AttachmentError("The gateway is not allowed to open this folder.", 403, "permission_denied") from None
    except OSError:
        raise AttachmentError("This folder cannot be opened on the host.", 400, "invalid_path") from None
    if not stat.S_ISDIR(mode):
        raise AttachmentError("This path is a file, not a folder.", 400, "not_a_directory")

    words = query.casefold().split() if isinstance(query, str) else []
    limit = clamp_limit(limit)
    found: list[dict[str, Any]] = []
    scanned = 0
    truncated = False
    # (absolute folder, its path relative to the root, its name, its depth below the root)
    pending: deque[tuple[str, str, str, int]] = deque([(exact(top), "", "", 0)])

    out_of_budget = False
    while pending and not out_of_budget:
        folder, relative, folder_name, depth = pending.popleft()
        folders: list[tuple[str, dict[str, Any], str]] = []
        files: list[tuple[str, dict[str, Any]]] = []
        try:
            iterator = os.scandir(folder)
        except PermissionError:
            if depth == 0:
                raise AttachmentError(
                    "The gateway is not allowed to open this folder.", 403, "permission_denied"
                ) from None
            continue
        except OSError:
            if depth == 0:
                raise AttachmentError("This folder cannot be listed on the host.", 400, "invalid_path") from None
            continue
        with iterator as entries:
            for entry in entries:
                if scanned >= max_scan:
                    out_of_budget = truncated = True
                    break
                scanned += 1
                try:
                    if not show_hidden and _is_hidden(entry):
                        continue
                    is_dir, is_file, size = look(entry)
                    if is_dir and _is_skipped_directory(entry.name, folder_name):
                        continue
                    path = f"{relative}/{entry.name}" if relative else entry.name
                    if is_dir:
                        item = {"path": path, "name": entry.name, "kind": "folder", "size": None}
                        # A linked folder, or one that usually holds keys, is named but not entered.
                        closed = is_link(entry) or in_refused_folder(entry.name)
                        folders.append((entry.name, item, "" if closed else entry.path))
                    elif is_file:
                        files.append((entry.name, {"path": path, "name": entry.name, "kind": "file", "size": size}))
                except OSError:
                    continue

        folders.sort(key=lambda row: (row[0].casefold(), row[0]))
        files.sort(key=lambda row: (row[0].casefold(), row[0]))
        for name, item, enter in folders:
            if not enter:
                continue
            if depth + 1 >= max_depth:
                truncated = True
            else:
                pending.append((enter, item["path"], name, depth + 1))
        for item in [row[1] for row in folders] + [row[1] for row in files]:
            if words:
                folded = item["path"].casefold()
                if not all(word in folded for word in words):
                    continue
            found.append(item)
        if not words and len(found) > limit:
            # Walk order is the answer order, so nothing later can displace these.
            break

    if words:
        found.sort(key=lambda item: _rank(item, words))
    if len(found) > limit:
        truncated = True
    return found[:limit], truncated, scanned


def describe_files(raw_root: Any, raw_query: Any, raw_limit: Any, show_hidden: bool) -> dict[str, Any]:
    """The ``GET /api/iris/fs/files`` payload. Blocking: call from a worker thread."""
    root = clean_root(raw_root if raw_root is not None else "")
    query = raw_query if isinstance(raw_query, str) else ""
    entries, truncated, scanned = search_files(
        root, query[:MAX_QUERY_LENGTH], clamp_limit(raw_limit), show_hidden, MAX_SCAN, MAX_DEPTH
    )
    return {
        "bridge": {"version": BRIDGE_API_VERSION},
        "root": root,
        "separator": os.sep,
        "entries": entries,
        "truncated": truncated,
        "scanned": scanned,
    }


def _is_bare_file_name(path: str) -> bool:
    trimmed = path.strip()
    if not trimmed or "/" in trimmed or "\\" in trimmed or trimmed == "~":
        return False
    if len(trimmed) >= 2 and trimmed[1] == ":":
        return False
    return True


def _usable_check_root(raw_root: Any) -> Optional[str]:
    if not isinstance(raw_root, str) or not raw_root.strip():
        return None
    try:
        top = clean_root(raw_root)
        if in_refused_folder(realpath(top)):
            return None
        mode = os.stat(top).st_mode
    except (AttachmentError, LeadsAway, OSError):
        return None
    return top if stat.S_ISDIR(mode) else None


def _strip_file_scheme(raw: str) -> str:
    trimmed = raw.strip()
    if trimmed.lower().startswith("file://"):
        rest = trimmed[7:]
        if rest.lower().startswith("localhost/"):
            rest = rest[9:]
        elif not rest.startswith("/"):
            return ""
        rest = urllib.parse.unquote(rest)
        if len(rest) >= 3 and rest[0] == "/" and rest[1].isalpha() and rest[2] == ":":
            rest = rest[1:]
        return rest
    return trimmed


def _is_drive_relative(text: str) -> bool:
    return len(text) >= 2 and text[0].isalpha() and text[1] == ":" and (len(text) < 3 or text[2] not in ("/", "\\"))


def _check_direct(raw: str, base: Optional[str], rule: SecretRule) -> bool:
    text = _strip_file_scheme(raw)
    if not text or len(text) > MAX_PATH_LENGTH or "\x00" in text or names_elsewhere(text) or _is_drive_relative(text):
        return False
    expanded = os.path.expanduser(text)
    if not os.path.isabs(expanded):
        if base is None:
            return False
        expanded = os.path.join(base, expanded)
    try:
        real = realpath(expanded)
    except (LeadsAway, OSError, ValueError):
        return False
    if rule.refuses(real):
        return False
    try:
        return stat.S_ISREG(os.stat(real).st_mode)
    except OSError:
        return False


def _is_openable_candidate(full_path: str, rule: SecretRule) -> bool:
    try:
        real = realpath(full_path)
        if rule.refuses(real):
            return False
        return stat.S_ISREG(os.stat(real).st_mode)
    except (LeadsAway, OSError, ValueError):
        return False


def _pick_best_by_name(matches: list[str]) -> dict[str, Any]:
    unique = sorted(set(matches), key=lambda p: (p.count("/"), p.casefold(), p))
    if not unique:
        return {"status": "missing"}
    min_depth = unique[0].count("/")
    tied = sum(1 for p in unique if p.count("/") == min_depth)
    if tied == 1:
        return {"status": "found", "path": unique[0]}
    return {"status": "ambiguous", "paths": unique[:MAX_AMBIGUOUS_PATHS]}


def _find_bare_names(
    root: str,
    needed: set[str],
    rule: SecretRule,
    max_scan: int = MAX_SCAN,
    max_depth: int = MAX_DEPTH,
) -> dict[str, dict[str, Any]]:
    visible_matches: dict[str, list[str]] = {}
    hidden_matches: dict[str, list[str]] = {}
    visible_queue: deque[tuple[str, str, str, int]] = deque([(exact(root), "", "", 0)])
    hidden_by_depth: dict[int, deque[tuple[str, str, str]]] = {}
    visible_scanned = 0
    visible_truncated = False

    while visible_queue and not visible_truncated:
        folder, relative, folder_name, depth = visible_queue.popleft()
        subdirs: list[tuple[str, str, str, bool]] = []
        try:
            iterator = os.scandir(folder)
        except OSError:
            continue
        with iterator as entries:
            for entry in entries:
                if visible_scanned >= max_scan:
                    visible_truncated = True
                    break
                visible_scanned += 1
                try:
                    is_dir, is_file, _size = look(entry)
                    hidden = _is_hidden(entry)
                    rel = f"{relative}/{entry.name}" if relative else entry.name
                    if is_dir:
                        if is_link(entry) or _is_skipped_directory(entry.name, folder_name) or in_refused_folder(entry.name):
                            continue
                        subdirs.append((entry.name, entry.path, rel, hidden))
                    elif is_file:
                        folded = entry.name.casefold()
                        if folded in needed and _is_openable_candidate(entry.path, rule):
                            bucket = hidden_matches if (hidden and not entry.name.startswith(".")) else visible_matches
                            bucket.setdefault(folded, []).append(rel)
                except OSError:
                    continue
        subdirs.sort(key=lambda row: (row[0].casefold(), row[0]))
        for name, full, rel, hidden in subdirs:
            if depth + 1 < max_depth:
                if hidden:
                    hidden_by_depth.setdefault(depth + 1, deque()).append((full, rel, name))
                else:
                    visible_queue.append((full, rel, name, depth + 1))
            else:
                visible_truncated = True

    still_needed = {name for name in needed if name not in visible_matches}
    hidden_truncated = False
    if still_needed and hidden_by_depth:
        hidden_scanned = 0
        while hidden_by_depth and not hidden_truncated:
            depth = min(hidden_by_depth)
            queue = hidden_by_depth[depth]
            folder, relative, folder_name = queue.popleft()
            if not queue:
                del hidden_by_depth[depth]
            subdirs_h: list[tuple[str, str, str]] = []
            try:
                iterator = os.scandir(folder)
            except OSError:
                continue
            with iterator as entries:
                for entry in entries:
                    if hidden_scanned >= max_scan:
                        hidden_truncated = True
                        break
                    hidden_scanned += 1
                    try:
                        is_dir, is_file, _size = look(entry)
                        rel = f"{relative}/{entry.name}"
                        if is_dir:
                            if is_link(entry) or _is_skipped_directory(entry.name, folder_name) or in_refused_folder(entry.name):
                                continue
                            subdirs_h.append((entry.name, entry.path, rel))
                        elif is_file:
                            folded = entry.name.casefold()
                            if folded in still_needed and _is_openable_candidate(entry.path, rule):
                                hidden_matches.setdefault(folded, []).append(rel)
                    except OSError:
                        continue
            subdirs_h.sort(key=lambda row: (row[0].casefold(), row[0]))
            for name, full, rel in subdirs_h:
                if depth + 1 < max_depth:
                    hidden_by_depth.setdefault(depth + 1, deque()).append((full, rel, name))
                else:
                    hidden_truncated = True

    resolved: dict[str, dict[str, Any]] = {}
    for name in needed:
        if name in visible_matches:
            resolved[name] = _pick_best_by_name(visible_matches[name])
        elif name in hidden_matches:
            resolved[name] = _pick_best_by_name(hidden_matches[name])
        elif visible_truncated or hidden_truncated:
            resolved[name] = {"status": "unknown"}
        else:
            resolved[name] = {"status": "missing"}
    return resolved


def check_files(
    raw_root: Any,
    raw_paths: Any,
    max_scan: int = MAX_SCAN,
    max_depth: int = MAX_DEPTH,
) -> dict[str, Any]:
    """Verify candidate file paths from a reply on this host. Blocking: call from a worker thread."""
    if not isinstance(raw_paths, list):
        raise AttachmentError("paths must be a list of strings.", 400, "invalid_request")
    capped = raw_paths[:MAX_CHECK_PATHS]
    results: list[dict[str, Any]] = [{"status": "unknown"} for _ in capped]
    root = _usable_check_root(raw_root)
    rule = SecretRule()
    pending_bare: list[tuple[int, str]] = []
    needed: set[str] = set()

    for idx, raw in enumerate(capped):
        if not isinstance(raw, str):
            results[idx] = {"status": "missing"}
            continue
        trimmed = raw.strip()
        if not trimmed or len(trimmed) > MAX_PATH_LENGTH or "\x00" in trimmed:
            results[idx] = {"status": "missing"}
            continue
        if not _is_bare_file_name(trimmed):
            results[idx] = {"status": "found", "path": trimmed} if _check_direct(trimmed, root, rule) else {"status": "missing"}
            continue
        if names_secret(trimmed):
            results[idx] = {"status": "missing"}
            continue
        if root is None:
            results[idx] = {"status": "missing"}
            continue
        if _check_direct(trimmed, root, rule):
            results[idx] = {"status": "found", "path": trimmed}
            continue
        folded = trimmed.casefold()
        needed.add(folded)
        pending_bare.append((idx, folded))

    if pending_bare and root is not None:
        found = _find_bare_names(root, needed, rule, max_scan=max_scan, max_depth=max_depth)
        for idx, folded in pending_bare:
            results[idx] = found.get(folded, {"status": "missing"})

    return {
        "bridge": {"version": BRIDGE_API_VERSION},
        "results": results,
    }


# --------------------------------------------------------------------------- vision lookup


def _vision_lookup() -> Optional[Callable[..., Any]]:
    """Hermes's own model capability lookup, or None in a Hermes version without it."""
    try:
        from agent.image_routing import _lookup_supports_vision
    except Exception:
        return None
    return _lookup_supports_vision if callable(_lookup_supports_vision) else None


def _hermes_config() -> Optional[dict[str, Any]]:
    """The gateway's merged configuration, read-only. None when it cannot be loaded."""
    try:
        from hermes_cli import config as hermes_config
    except Exception:
        return None
    for loader_name in ("load_config_readonly", "load_config"):
        loader = getattr(hermes_config, loader_name, None)
        if not callable(loader):
            continue
        try:
            loaded = loader()
        except Exception:
            return None
        return loaded if isinstance(loaded, dict) else None
    return None


def supports_vision(provider: Any, model: Any) -> Optional[bool]:
    """True/False when Hermes knows whether the model accepts images, None when it does not.

    Blocking: the lookup may query a model catalog, so call from a worker thread.
    """
    if not isinstance(provider, str) or not isinstance(model, str):
        return None
    provider, model = provider.strip(), model.strip()
    if not provider or not model:
        return None
    try:
        lookup = _vision_lookup()
        if lookup is None:
            return None
        verdict = lookup(provider, model, _hermes_config())
    except Exception as exc:
        logger.debug("iris-gateway-bridge: vision lookup failed: %s", type(exc).__name__)
        return None
    return verdict if isinstance(verdict, bool) else None


# --------------------------------------------------------------------------- HTTP handlers


def _json(payload: dict[str, Any], status: int = 200, headers: Optional[dict[str, str]] = None) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status, headers=headers)
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(
            status=status,
            text=json.dumps(payload),
            body=json.dumps(payload).encode(),
            headers=dict(headers or {}),
        )


def _error(message: str, status: int, code: str, headers: Optional[dict[str, str]] = None) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status, headers=headers)


def _denied(adapter: Any, request: Any) -> Any:
    """The gateway's own bearer check; refuse when it is missing rather than serve unauthenticated."""
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    return check(request)


def _query(request: Any) -> Any:
    return getattr(request, "query", None) or {}


def _too_large() -> AttachmentError:
    return AttachmentError(
        f"This file is larger than the {MAX_UPLOAD_BYTES // (1024 * 1024)} MB an upload may be.",
        413,
        "too_large",
    )


def _media_denied() -> AttachmentError:
    return AttachmentError("This path is not allowed for media delivery.", 403, "path_denied")


def _validate_media_path(raw_path: Any) -> tuple[str, str]:
    """Validate and canonicalize a requested path. Returns ``(real_path, basename)``."""
    if not isinstance(raw_path, str):
        raise AttachmentError("A media path is required.", 400, "invalid_path")
    text = raw_path.strip()
    if not text or len(text) > MAX_PATH_LENGTH or "\x00" in text:
        raise AttachmentError("The media path is not valid.", 400, "invalid_path")
    expanded = os.path.expanduser(text)
    if names_elsewhere(expanded) or not os.path.isabs(expanded):
        raise AttachmentError("The media path must be absolute.", 400, "path_not_absolute")
    try:
        real = realpath(expanded)
    except LeadsAway:
        raise _media_denied() from None
    except (OSError, ValueError):
        raise AttachmentError("The media path could not be resolved.", 400, "invalid_path") from None

    if real.replace("\\", "/").startswith("//") or names_secret(expanded) or SecretRule().refuses(real):
        raise _media_denied()
    return real, os.path.basename(real)


def stat_media_file(raw_path: Any) -> dict[str, Any]:
    """Return validated metadata for a regular file on the host without reading its bytes."""
    real, name = _validate_media_path(raw_path)
    try:
        st = os.stat(real)
    except FileNotFoundError:
        raise AttachmentError("The file was not found.", 404, "not_found") from None
    except PermissionError:
        raise AttachmentError("The gateway cannot access this file.", 403, "permission_denied") from None
    except OSError:
        raise AttachmentError("The file could not be accessed.", 500, "read_failed") from None
    if not stat.S_ISREG(st.st_mode):
        raise AttachmentError("The path is not a regular file.", 400, "not_a_file")
    _, ext = os.path.splitext(name)
    mime = MEDIA_MIME_BY_EXT.get(ext.lower())
    kind = (
        "image"
        if mime and mime.startswith("image/")
        else "audio"
        if mime and mime.startswith("audio/")
        else "video"
        if mime and mime.startswith("video/")
        else "file"
    )
    info = {"kind": kind, "name": name, "size": st.st_size, "mime": mime}
    if kind in ("audio", "video"):
        # Use the same handle-based identity as the range check. On Windows
        # path-based stat and fstat can report different device identifiers.
        fh, _, _, size = open_media_file(real, streaming=True)
        with fh:
            info["size"] = size
            info["rangeVersion"] = _media_version(os.fstat(fh.fileno()))
    return info


def _media_version(st: os.stat_result) -> str:
    identity = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
    return hashlib.sha256(str(identity).encode()).hexdigest()


def _media_range(value: str, size: int) -> Optional[tuple[int, int]]:
    match = re.fullmatch(r"bytes=([0-9]{0,20})-([0-9]{0,20})", value, re.I)
    if not match or not size:
        return None
    first, last = match.groups()
    if not first:
        return (max(0, size - int(last)), size - 1) if last and int(last) else None
    start = int(first)
    end = min(int(last), size - 1) if last else size - 1
    return (start, end) if start <= end else None


def open_media_file(raw_path: Any, max_bytes: Optional[int] = None, streaming: bool = False) -> tuple[Any, str, str, int]:
    """Validate and open a media file once, returning ``(handle, mime_type, filename, size)``.

    Checks are performed against the canonicalized path and again on the opened file descriptor, so
    a symlink put in place meanwhile or a size change cannot bypass the refused files, the extension
    allowlist or the byte cap.
    """
    limit = MAX_MEDIA_BYTES if max_bytes is None else max_bytes
    real, name = _validate_media_path(raw_path)
    _, ext = os.path.splitext(name)
    mime = MEDIA_MIME_BY_EXT.get(ext.lower())
    if not mime:
        raise AttachmentError("This file type cannot be served as inline media.", 415, "unsupported_media_type")

    try:
        fh, opened = open_checked(real)
    except SecretFile:
        raise _media_denied() from None
    except NotAFile:
        raise AttachmentError("The media path is not a regular file.", 400, "not_a_file") from None
    except FileNotFoundError:
        raise AttachmentError("The media file was not found.", 404, "not_found") from None
    except PermissionError:
        raise AttachmentError("The gateway cannot read this media file.", 403, "permission_denied") from None
    except OSError:
        raise AttachmentError("The media file could not be read.", 500, "read_failed") from None

    try:
        st = os.fstat(fh.fileno())
        if MEDIA_MIME_BY_EXT.get(os.path.splitext(opened)[1].lower()) != mime:
            raise _media_denied()
        if st.st_size > limit and not (streaming and mime.startswith(("audio/", "video/"))):
            raise AttachmentError(
                f"This media file is larger than the {limit // (1024 * 1024)} MB inline display limit.",
                413,
                "too_large",
            )
    except Exception:
        fh.close()
        raise
    return fh, mime, name, st.st_size


def read_media_file(raw_path: Any, max_bytes: Optional[int] = None) -> tuple[bytes, str, str]:
    """Read a validated media file up to ``max_bytes``. Used by helpers and tests."""
    limit = MAX_MEDIA_BYTES if max_bytes is None else max_bytes
    fh, mime, name, _ = open_media_file(raw_path, max_bytes=limit)
    try:
        data = fh.read(limit + 1)
    except OSError:
        raise AttachmentError("The media file could not be read.", 500, "read_failed") from None
    finally:
        fh.close()
    if len(data) > limit:
        raise AttachmentError(
            f"This media file is larger than the {limit // (1024 * 1024)} MB inline display limit.",
            413,
            "too_large",
        )
    return data, mime, name


def describe_capabilities() -> dict[str, Any]:
    """The ``GET /api/iris/attachments/capabilities`` payload. Blocking: call from a worker thread."""
    return {
        "bridge": {"version": BRIDGE_API_VERSION},
        "uploads": {
            "enabled": uploads_dir() is not None,
            "max_bytes": MAX_UPLOAD_BYTES,
            "pictures": pictures_dir() is not None,
        },
        "files": True,
        "vision": _vision_lookup() is not None,
        "media": True,
        "separator": os.sep,
    }


async def handle_capabilities(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    return _json(await asyncio.to_thread(describe_capabilities))


async def handle_upload(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    client_key = _upload_client_key(request)
    try:
        _UPLOAD_LIMITER.acquire(client_key)
    except AttachmentError as exc:
        return _error(exc.message, exc.status, exc.code, headers=exc.headers)

    token = secrets.token_hex(6)
    handle: Any = None
    temp_path: Optional[str] = None
    size = 0
    stored = False
    try:
        name = clean_name(_query(request).get("name"))
        if name is None:
            return _error("Name the file being uploaded.", 400, "invalid_name")
        picture = str(_query(request).get("kind") or "").strip().lower() == "picture"
        if picture and os.path.splitext(name)[1].lower() not in PICTURE_EXTENSIONS:
            return _error("A picture must be a PNG, JPEG, GIF or WebP file.", 400, "not_a_picture")
        declared = getattr(request, "content_length", None)
        if isinstance(declared, int) and declared > MAX_UPLOAD_BYTES:
            error = _too_large()
            return _error(error.message, error.status, error.code)
        folder = await asyncio.to_thread(pictures_dir if picture else uploads_dir)
        if not folder:
            return _error("The gateway has no folder to keep uploads in.", 503, "uploads_unavailable")

        final_path = os.path.join(folder, f"{UPLOAD_PREFIX}{token}_{name}")
        temp_path = os.path.join(folder, f"{UPLOAD_PREFIX}{token}{UPLOAD_TEMP_SUFFIX}")
        reserved = declared if isinstance(declared, int) and declared > 0 else 1
        # The first bytes of a picture, gathered across chunks: a chunk can be shorter than a header.
        head = b""
        not_a_picture = AttachmentError("A picture must be a PNG, JPEG, GIF or WebP file.", 400, "not_a_picture")
        await asyncio.to_thread(_prepare_and_reserve_upload, folder, token, reserved)
        handle = await asyncio.to_thread(open, temp_path, "xb")
        async for chunk in request.content.iter_chunked(UPLOAD_CHUNK_BYTES):
            if not chunk:
                continue
            if picture and len(head) < PICTURE_HEAD_BYTES:
                head += bytes(chunk[: PICTURE_HEAD_BYTES - len(head)])
                if len(head) >= PICTURE_HEAD_BYTES and not _looks_like_picture(head):
                    raise not_a_picture
            size += len(chunk)
            if size > MAX_UPLOAD_BYTES:
                raise _too_large()
            if size > reserved:
                reserved = await asyncio.to_thread(_reserve_upload_bytes, folder, token, size)
            await asyncio.to_thread(handle.write, chunk)
        if size == 0:
            raise AttachmentError("The uploaded file is empty.", 400, "empty_upload")
        if picture and len(head) < PICTURE_HEAD_BYTES and not _looks_like_picture(head):
            raise not_a_picture
        # Final exact quota check once the full upload size is known.
        await asyncio.to_thread(_reserve_upload_bytes, folder, token, size, exact=True)
        await asyncio.to_thread(handle.close)
        handle = None
        await asyncio.to_thread(os.replace, temp_path, final_path)
        stored = True
    except AttachmentError as exc:
        return _error(exc.message, exc.status, exc.code, headers=exc.headers)
    except Exception as exc:
        # The exception text is not forwarded: it can quote paths on the host.
        logger.warning("iris-gateway-bridge: upload failed: %s", type(exc).__name__)
        return _error("The file could not be stored on the host.", 500, "upload_failed")
    finally:
        # Also reached when the client disconnects and the handler is cancelled, so this stays
        # synchronous: a cancelled task cannot be relied on to finish another await.
        _release_upload_reservation(token)
        _UPLOAD_LIMITER.release(client_key)
        if not stored:
            _discard(handle, temp_path)
    return _json({"path": final_path, "name": name, "size": size}, 201)


async def handle_delete_upload(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    def _delete(raw_path: Any) -> bool:
        try:
            return delete_upload(raw_path, uploads_dir())
        except AttachmentError:
            # A picture of a steer is kept in its own folder, under the same rules.
            return delete_upload(raw_path, pictures_dir())

    try:
        raw_path = _query(request).get("path")
        deleted = await asyncio.to_thread(_delete, raw_path)
    except AttachmentError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: upload removal failed: %s", type(exc).__name__)
        return _error("The uploaded file could not be removed.", 500, "delete_failed")
    return _json({"deleted": deleted})


async def handle_search_files(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    query = _query(request)
    try:
        payload = await asyncio.to_thread(
            describe_files,
            query.get("root", ""),
            query.get("q", ""),
            query.get("limit"),
            _flag(query.get("hidden"), False),
        )
    except AttachmentError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        # The exception text is not forwarded: it can quote paths the caller did not ask about.
        logger.warning("iris-gateway-bridge: file search failed: %s", type(exc).__name__)
        return _error("The files could not be listed.", 500, "file_search_failed")
    return _json(payload)


async def _read_json_body(request: Any, max_bytes: int) -> Any:
    buf = bytearray()
    content = getattr(request, "content", None)
    if content is not None and hasattr(content, "iter_chunked"):
        async for chunk in content.iter_chunked(UPLOAD_CHUNK_BYTES):
            if not chunk:
                continue
            buf.extend(chunk)
            if len(buf) > max_bytes:
                raise AttachmentError("The request body is too large.", 413, "body_too_large")
        raw = bytes(buf)
    else:
        raw = await request.read()
        if len(raw) > max_bytes:
            raise AttachmentError("The request body is too large.", 413, "body_too_large")
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        raise AttachmentError("The request body must be valid JSON.", 400, "invalid_json") from None


async def handle_check_files(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        body = await _read_json_body(request, MAX_CHECK_BODY_BYTES)
        if not isinstance(body, dict):
            raise AttachmentError("The request body must be a JSON object.", 400, "invalid_request")
        payload = await asyncio.to_thread(
            check_files,
            body.get("root"),
            body.get("paths"),
        )
    except AttachmentError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: file check failed: %s", type(exc).__name__)
        return _error("The files could not be checked.", 500, "file_check_failed")
    return _json(payload)


async def handle_vision(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    query = _query(request)
    try:
        verdict = await asyncio.to_thread(supports_vision, query.get("provider"), query.get("model"))
    except Exception:
        verdict = None
    return _json({"supports_vision": verdict})


async def handle_media(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    query = _query(request)
    raw_path = query.get("path")
    if _flag(query.get("meta"), False):
        try:
            info = await asyncio.to_thread(stat_media_file, raw_path)
        except AttachmentError as exc:
            return _error(exc.message, exc.status, exc.code)
        except Exception as exc:
            logger.warning("iris-gateway-bridge: media stat failed: %s", type(exc).__name__)
            return _error("The file could not be accessed.", 500, "read_failed")
        return _json(info)

    incoming = getattr(request, "headers", {})
    value = incoming.get("Range", incoming.get("range"))
    if hasattr(incoming, "getall") and len(incoming.getall("Range", [])) > 1:
        value = ""
    try:
        fh, mime, name, size = await asyncio.to_thread(open_media_file, raw_path, MAX_MEDIA_BYTES, value is not None)
    except AttachmentError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: media open failed: %s", type(exc).__name__)
        return _error("The media file could not be read.", 500, "read_failed")

    safe_header_name = "".join(ch for ch in name if 32 <= ord(ch) < 127 and ch not in '"\r\n\\') or "media"
    headers = {
        "X-Iris-Media-Name": safe_header_name,
        "X-Iris-Media-Size": str(size),
        "Cache-Control": "private, max-age=300",
    }
    try:
        try:
            from aiohttp import web
        except ImportError:
            web = None
        status = 200
        remaining = size
        headers["X-Content-Type-Options"] = "nosniff"
        if mime.startswith(("audio/", "video/")):
            headers["Accept-Ranges"] = "bytes"
            headers["Cache-Control"] = "private, no-store"
            if "version" in query and query["version"] != _media_version(await asyncio.to_thread(os.fstat, fh.fileno())):
                return _error("Media changed. Reload to continue.", 412, "media_changed")
            if value is not None:
                bounds = _media_range(value, size)
                if bounds is None:
                    headers["Content-Range"] = f"bytes */{size}"
                    headers["Content-Length"] = "0"
                    response = web.Response if web else SimpleNamespace
                    return response(status=416, headers=headers, body=b"")
                start, end = bounds
                await asyncio.to_thread(fh.seek, start)
                remaining = end - start + 1
                status = 206
                headers["Content-Range"] = f"bytes {start}-{end}/{size}"
        headers["Content-Length"] = str(remaining)
        if web and hasattr(request, "transport"):
            resp = web.StreamResponse(status=status, headers={**headers, "Content-Type": mime})
            await resp.prepare(request)
            while remaining:
                chunk = await asyncio.to_thread(fh.read, min(UPLOAD_CHUNK_BYTES, remaining))
                if not chunk:
                    raise ConnectionError("Media truncated during playback")
                remaining -= len(chunk)
                await resp.write(chunk)
            await resp.write_eof()
            return resp
        # Transport-free test adapters cannot stream.
        if remaining > MAX_MEDIA_BYTES:
            return _error("Streaming requires HTTP.", 413, "too_large")
        data = await asyncio.to_thread(fh.read, remaining)
        response = web.Response if web else SimpleNamespace
        return response(body=data, status=status, content_type=mime, headers=headers)
    finally:
        await asyncio.to_thread(fh.close)


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", CAPABILITIES_PATH, handle_capabilities),
    ("PUT", UPLOADS_PATH, handle_upload),
    ("DELETE", UPLOADS_PATH, handle_delete_upload),
    ("GET", FILES_PATH, handle_search_files),
    ("POST", CHECK_FILES_PATH, handle_check_files),
    ("GET", VISION_PATH, handle_vision),
    ("GET", MEDIA_PATH, handle_media),
)


def _bind(handler: Callable[..., Any], adapter: Any) -> Callable[[Any], Any]:
    async def _route(request: Any) -> Any:
        return await handler(adapter, request)

    _route.__name__ = f"iris_{handler.__name__}"
    return _route


def install_routes(adapter_cls: Any) -> bool:
    """Extend the adapter's route table idempotently. The gateway registers each row natively and
    under ``/p/<profile>``."""
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; attachment routes skipped")
        return False
    if getattr(orig, "_iris_attachment_routes_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self)))
        return routes

    _wrapped_route_table._iris_attachment_routes_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
