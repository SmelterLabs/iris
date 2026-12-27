"""Attachment support for the Iris composer, served on the gateway's own listener.

Routes (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET    /api/iris/attachments/capabilities``
- ``PUT    /api/iris/attachments/uploads?name=<file name>[&kind=picture]`` (body: the raw file bytes)
- ``DELETE /api/iris/attachments/uploads?path=<absolute path>``
- ``GET    /api/iris/fs/files?root=<absolute folder>&q=<search text>&limit=<n>&hidden=0|1``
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
from collections import OrderedDict, deque
from types import SimpleNamespace
from typing import Any, Callable, Optional

from .local_links import LeadsAway, exact, is_link_status, look, names_elsewhere, realpath
from .secret_files import NotAFile, SecretFile, SecretRule, in_refused_folder, names_secret, open_checked

logger = logging.getLogger(__name__)

BRIDGE_API_VERSION = 1
CAPABILITIES_PATH = "/api/iris/attachments/capabilities"
UPLOADS_PATH = "/api/iris/attachments/uploads"
FILES_PATH = "/api/iris/fs/files"
VISION_PATH = "/api/iris/models/vision"
MEDIA_PATH = "/api/iris/media"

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
UPLOAD_CHUNK_BYTES = 65536
UPLOAD_FOLDER_NAME = "attachments"
PICTURE_FOLDER = ("cache", "iris-pictures")
PICTURE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp"})
UPLOAD_PREFIX = "iris_"
UPLOAD_TEMP_SUFFIX = ".part"
MAX_NAME_LENGTH = 120
FALLBACK_NAME = "file"
UPLOAD_MAX_AGE_SECONDS = 14 * 24 * 60 * 60

MAX_PATH_LENGTH = 4096
DEFAULT_SEARCH_LIMIT = 200
MAX_SEARCH_LIMIT = 500
MAX_SCAN = 20000
MAX_DEPTH = 12
MAX_QUERY_LENGTH = 512
SEARCH_CACHE_TTL_SECONDS = 10.0
SEARCH_CACHE_MAX_ENTRIES = 16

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
_WINDOWS = os.name == "nt"
_WINDOWS_HIDDEN_OR_SYSTEM = 0x2 | 0x4
_UNRESOLVED_SIZE = -1
_VANISHED_SIZE = -2


class AttachmentError(Exception):
    """A request these routes refuse, with the HTTP status and a stable error code."""

    def __init__(self, message: str, status: int, code: str) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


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


def _prepare_uploads_dir(folder: str) -> None:
    os.makedirs(folder, exist_ok=True)
    try:
        sweep_old_uploads(folder)
    except Exception:  # cleanup never fails an upload
        pass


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


# (path, folded_path, name, folded_name, is_dir, depth, size)
# size is None for folders and LeadsAway links, >= 0 for known files, or _UNRESOLVED_SIZE on POSIX.
_SnapshotEntry = tuple[str, str, str, str, bool, int, Optional[int]]


class _SearchSnapshot:
    __slots__ = ("root_exact", "root_fingerprint", "created_at", "entries", "ranked", "truncated", "scanned", "sizes")

    def __init__(
        self,
        root_exact: str,
        root_fingerprint: tuple[int, int, int],
        created_at: float,
        entries: list[_SnapshotEntry],
        truncated: bool,
        scanned: int,
        build_ranked: bool = True,
    ) -> None:
        self.root_exact = root_exact
        self.root_fingerprint = root_fingerprint
        self.created_at = created_at
        self.entries = entries
        self.ranked = sorted(entries, key=lambda row: (row[5], len(row[0]), row[1], row[0])) if build_ranked else []
        self.truncated = truncated
        self.scanned = scanned
        # Lazy POSIX size cache for entries whose stat() was deferred during the walk.
        self.sizes: dict[str, Optional[int]] = {}


_SEARCH_CACHE_LOCK = threading.Lock()
_SEARCH_CACHE: OrderedDict[tuple[str, bool, int, int], _SearchSnapshot] = OrderedDict()


def clear_search_cache() -> None:
    """Drop all cached project file search snapshots."""
    with _SEARCH_CACHE_LOCK:
        _SEARCH_CACHE.clear()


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


def _resolve_size(snapshot: _SearchSnapshot, row: _SnapshotEntry) -> Optional[int]:
    """Return the byte size for ``row``, resolving deferred POSIX sizes once, or ``_VANISHED_SIZE`` if deleted."""
    size = row[6]
    if size != _UNRESOLVED_SIZE:
        return size
    path = row[0]
    cached = snapshot.sizes.get(path, _UNRESOLVED_SIZE)
    if cached != _UNRESOLVED_SIZE:
        return cached
    try:
        info = os.lstat(os.path.join(snapshot.root_exact, path.replace("/", os.sep)))
    except OSError:
        snapshot.sizes[path] = _VANISHED_SIZE
        return _VANISHED_SIZE
    resolved = info.st_size if stat.S_ISREG(info.st_mode) else None
    snapshot.sizes[path] = resolved
    return resolved


def _scan_tree(
    root_exact: str,
    show_hidden: bool,
    max_scan: int,
    max_depth: int,
    stop_after: Optional[int] = None,
) -> tuple[list[_SnapshotEntry], bool, int, bool]:
    """Walk ``root_exact`` breadth-first. Returns ``(entries, truncated, scanned, complete)``."""
    entries_out: list[_SnapshotEntry] = []
    scanned = 0
    truncated = False
    complete = True
    # (absolute folder, relative path, casefolded relative path, folder name, depth below root)
    pending: deque[tuple[str, str, str, str, int]] = deque([(root_exact, "", "", "", 0)])

    out_of_budget = False
    while pending and not out_of_budget:
        folder, relative, relative_folded, folder_name, depth = pending.popleft()
        folders: list[tuple[str, str, _SnapshotEntry, str]] = []
        files: list[tuple[str, str, _SnapshotEntry]] = []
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
                name = entry.name
                if not show_hidden and name.startswith("."):
                    continue
                try:
                    if _WINDOWS:
                        info = entry.stat(follow_symlinks=False)
                        if not show_hidden and (getattr(info, "st_file_attributes", 0) & _WINDOWS_HIDDEN_OR_SYSTEM):
                            continue
                        linked = entry.is_symlink() or is_link_status(info)
                        if linked:
                            is_dir, is_file, size = look(entry)
                        else:
                            mode = info.st_mode
                            is_dir = stat.S_ISDIR(mode)
                            is_file = (not is_dir) and stat.S_ISREG(mode)
                            size = info.st_size if is_file else None
                    else:
                        linked = entry.is_symlink()
                        if linked:
                            is_dir, is_file, size = look(entry)
                        else:
                            is_dir = entry.is_dir(follow_symlinks=False)
                            is_file = (not is_dir) and entry.is_file(follow_symlinks=False)
                            size = _UNRESOLVED_SIZE if is_file else None
                except OSError:
                    continue
                if is_dir and _is_skipped_directory(name, folder_name):
                    continue
                if not is_dir and not is_file:
                    continue
                path = f"{relative}/{name}" if relative else name
                folded_name = name.casefold()
                if folded_name == name:
                    folded_name = name
                if relative_folded is relative and folded_name is name:
                    folded_path = path
                else:
                    folded_path = f"{relative_folded}/{folded_name}" if relative_folded else folded_name
                row: _SnapshotEntry = (path, folded_path, name, folded_name, is_dir, depth, size)
                if is_dir:
                    # A linked folder, or one that usually holds keys, is named but not entered.
                    closed = linked or in_refused_folder(name)
                    folders.append((folded_name, name, row, "" if closed else entry.path))
                else:
                    files.append((folded_name, name, row))

        folders.sort(key=lambda item: (item[0], item[1]))
        files.sort(key=lambda item: (item[0], item[1]))
        for _, name, row, enter in folders:
            if not enter:
                continue
            if depth + 1 >= max_depth:
                truncated = True
            else:
                pending.append((enter, row[0], row[1], name, depth + 1))
        for item in folders:
            entries_out.append(item[2])
        for item in files:
            entries_out.append(item[2])
        if stop_after is not None and len(entries_out) > stop_after:
            # Walk order is the answer order, so nothing later can displace these.
            if pending and not out_of_budget:
                complete = False
            break

    return entries_out, truncated, scanned, complete


def _query_snapshot(
    snapshot: _SearchSnapshot, words: list[str], limit: int
) -> tuple[list[dict[str, Any]], bool, int]:
    if not words:
        items: list[dict[str, Any]] = []
        has_more = False
        for row in snapshot.entries:
            size = _resolve_size(snapshot, row)
            if size == _VANISHED_SIZE:
                continue
            if len(items) == limit:
                has_more = True
                break
            items.append({"path": row[0], "name": row[2], "kind": "folder" if row[4] else "file", "size": size})
        return items, snapshot.truncated or has_more, snapshot.scanned

    in_name: list[dict[str, Any]] = []
    in_path: list[_SnapshotEntry] = []
    has_more = False

    if len(words) == 1:
        word = words[0]
        for row in snapshot.ranked:
            if word not in row[1]:
                continue
            if word in row[3]:
                size = _resolve_size(snapshot, row)
                if size == _VANISHED_SIZE:
                    continue
                if len(in_name) == limit:
                    has_more = True
                    break
                in_name.append({"path": row[0], "name": row[2], "kind": "folder" if row[4] else "file", "size": size})
            elif len(in_name) == limit:
                if _resolve_size(snapshot, row) != _VANISHED_SIZE:
                    has_more = True
                    break
            elif len(in_path) <= limit or row[6] == _UNRESOLVED_SIZE:
                in_path.append(row)
    else:
        for row in snapshot.ranked:
            folded_path = row[1]
            if not all(word in folded_path for word in words):
                continue
            folded_name = row[3]
            if all(word in folded_name for word in words):
                size = _resolve_size(snapshot, row)
                if size == _VANISHED_SIZE:
                    continue
                if len(in_name) == limit:
                    has_more = True
                    break
                in_name.append({"path": row[0], "name": row[2], "kind": "folder" if row[4] else "file", "size": size})
            elif len(in_name) == limit:
                if _resolve_size(snapshot, row) != _VANISHED_SIZE:
                    has_more = True
                    break
            elif len(in_path) <= limit or row[6] == _UNRESOLVED_SIZE:
                in_path.append(row)

    if not has_more:
        for row in in_path:
            size = _resolve_size(snapshot, row)
            if size == _VANISHED_SIZE:
                continue
            if len(in_name) == limit:
                has_more = True
                break
            in_name.append({"path": row[0], "name": row[2], "kind": "folder" if row[4] else "file", "size": size})

    return in_name, snapshot.truncated or has_more, snapshot.scanned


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
        real_root = realpath(top)
        if in_refused_folder(real_root):
            raise AttachmentError(
                "Iris does not search folders that usually hold passwords or keys.", 403, "path_denied"
            )
        root_stat = os.stat(top)
    except LeadsAway:
        raise _root_elsewhere() from None
    except FileNotFoundError:
        raise AttachmentError("This folder does not exist on the host.", 404, "folder_not_found") from None
    except PermissionError:
        raise AttachmentError("The gateway is not allowed to open this folder.", 403, "permission_denied") from None
    except OSError:
        raise AttachmentError("This folder cannot be opened on the host.", 400, "invalid_path") from None
    if not stat.S_ISDIR(root_stat.st_mode):
        raise AttachmentError("This path is a file, not a folder.", 400, "not_a_directory")

    words = query.casefold().split() if isinstance(query, str) else []
    limit = clamp_limit(limit)
    hidden = bool(show_hidden)
    cache_key = (os.path.normcase(real_root), hidden, max_scan, max_depth)
    fingerprint = (root_stat.st_dev, root_stat.st_ino, root_stat.st_mtime_ns)
    now = time.monotonic()

    snapshot: Optional[_SearchSnapshot] = None
    with _SEARCH_CACHE_LOCK:
        cached = _SEARCH_CACHE.get(cache_key)
        if cached is not None:
            if 0 <= now - cached.created_at <= SEARCH_CACHE_TTL_SECONDS and cached.root_fingerprint == fingerprint:
                _SEARCH_CACHE.move_to_end(cache_key)
                snapshot = cached
            else:
                del _SEARCH_CACHE[cache_key]

    if snapshot is None:
        root_exact = exact(top)
        entries, truncated, scanned, complete = _scan_tree(
            root_exact,
            hidden,
            max_scan,
            max_depth,
            stop_after=None if words else limit,
        )
        snapshot = _SearchSnapshot(
            root_exact,
            fingerprint,
            time.monotonic(),
            entries,
            truncated,
            scanned,
            build_ranked=complete or bool(words),
        )
        if complete:
            with _SEARCH_CACHE_LOCK:
                now_store = snapshot.created_at
                expired = [
                    key
                    for key, value in _SEARCH_CACHE.items()
                    if not (0 <= now_store - value.created_at <= SEARCH_CACHE_TTL_SECONDS)
                ]
                for key in expired:
                    del _SEARCH_CACHE[key]
                _SEARCH_CACHE[cache_key] = snapshot
                _SEARCH_CACHE.move_to_end(cache_key)
                while len(_SEARCH_CACHE) > SEARCH_CACHE_MAX_ENTRIES:
                    _SEARCH_CACHE.popitem(last=False)

    return _query_snapshot(snapshot, words, limit)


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


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status)
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(status=status, text=json.dumps(payload), body=json.dumps(payload).encode())


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status)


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


async def handle_capabilities(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    return _json(
        {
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
    )


async def handle_upload(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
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
    folder = pictures_dir() if picture else uploads_dir()
    if not folder:
        return _error("The gateway has no folder to keep uploads in.", 503, "uploads_unavailable")

    token = secrets.token_hex(6)
    final_path = os.path.join(folder, f"{UPLOAD_PREFIX}{token}_{name}")
    temp_path = os.path.join(folder, f"{UPLOAD_PREFIX}{token}{UPLOAD_TEMP_SUFFIX}")
    handle: Any = None
    size = 0
    stored = False
    # The first bytes of a picture, gathered across chunks: a chunk can be shorter than a header.
    head = b""
    not_a_picture = AttachmentError("A picture must be a PNG, JPEG, GIF or WebP file.", 400, "not_a_picture")
    try:
        await asyncio.to_thread(_prepare_uploads_dir, folder)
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
            await asyncio.to_thread(handle.write, chunk)
        if size == 0:
            raise AttachmentError("The uploaded file is empty.", 400, "empty_upload")
        if picture and len(head) < PICTURE_HEAD_BYTES and not _looks_like_picture(head):
            raise not_a_picture
        await asyncio.to_thread(handle.close)
        handle = None
        await asyncio.to_thread(os.replace, temp_path, final_path)
        stored = True
    except AttachmentError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        # The exception text is not forwarded: it can quote paths on the host.
        logger.warning("iris-gateway-bridge: upload failed: %s", type(exc).__name__)
        return _error("The file could not be stored on the host.", 500, "upload_failed")
    finally:
        # Also reached when the client disconnects and the handler is cancelled, so this stays
        # synchronous: a cancelled task cannot be relied on to finish another await.
        if not stored:
            _discard(handle, temp_path)
    return _json({"path": final_path, "name": name, "size": size}, 201)


async def handle_delete_upload(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        raw_path = _query(request).get("path")
        try:
            deleted = await asyncio.to_thread(delete_upload, raw_path, uploads_dir())
        except AttachmentError:
            # A picture of a steer is kept in its own folder, under the same rules.
            deleted = await asyncio.to_thread(delete_upload, raw_path, pictures_dir())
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
            if "version" in query and query["version"] != _media_version(os.fstat(fh.fileno())):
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
