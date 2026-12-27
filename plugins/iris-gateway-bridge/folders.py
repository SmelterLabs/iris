"""Folder listing for the Iris folder browser, served on the gateway's own listener.

Route (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET /api/iris/fs/dirs?path=<absolute folder>&hidden=0|1&entries=0|1``

It answers with the sub-folders of one folder on the gateway host, so Iris can offer a folder
browser for a host whose disk it cannot see. An empty ``path`` means the home folder of the
account the gateway runs as.

Design rules:

- Folders only. Files are never listed, named, opened or read; a path that is a file is refused.
  The one exception is the few bytes of ``.git/HEAD`` read to report the current branch.
- Read-only. Nothing is created, changed or deleted.
- The same bearer token as every other gateway route. A request without a usable bearer-token
  check is refused (fail closed).
- Only absolute paths. A relative path is refused instead of being resolved against whatever
  folder the gateway happens to run in.
- A folder on a network share is opened only when the request names the share itself. A link to
  one, or a ``.git`` that leads to one, is not followed (``local_links.py``).
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import os
import stat
import string
import threading
import time
from types import SimpleNamespace
from typing import Any, Callable, Optional

from .local_links import LeadsAway, check, exact, look
from .sealed_git import git_dir_at
from .secret_files import open_without_waiting

logger = logging.getLogger(__name__)

BRIDGE_API_VERSION = 1
ROUTE_PATH = "/api/iris/fs/dirs"
MAX_PATH_LENGTH = 4096
MAX_ENTRIES = 2000
# How far up to look for the repository a folder belongs to.
MAX_GIT_PARENTS = 40
MAX_HEAD_BYTES = 512

_WINDOWS_HIDDEN_OR_SYSTEM = 0x2 | 0x4
_WINDOWS_ROOTS_TTL_SECONDS = 10.0
_SEM_FAILCRITICALERRORS = 0x0001

_roots_lock = threading.Lock()
_roots_cache: Optional[tuple[int, float, tuple[str, ...]]] = None
_kernel32_handle: Any = None


class FolderError(Exception):
    """A request the listing refuses, with the HTTP status and a stable error code."""

    def __init__(self, message: str, status: int, code: str) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


# --------------------------------------------------------------------------- pure helpers


def clean_path(raw: Any, home: Optional[str] = None) -> str:
    """The absolute, normalized folder path a request names. Empty means the home folder."""
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        raise FolderError("The folder path must be text.", 400, "invalid_path")
    text = raw.strip()
    if not text:
        text = home if home is not None else os.path.expanduser("~")
    if len(text) > MAX_PATH_LENGTH or "\x00" in text:
        raise FolderError("The folder path is not valid.", 400, "invalid_path")
    if not os.path.isabs(text):
        raise FolderError(
            "Enter the full path of the folder, starting from the top of the disk.",
            400,
            "path_not_absolute",
        )
    return os.path.normpath(text)


def parent_of(path: str) -> Optional[str]:
    """The folder one level up, or None at the top of a disk."""
    parent = os.path.dirname(path)
    return parent if parent and parent != path else None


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


def list_subfolders(path: str, show_hidden: bool = False, limit: int = MAX_ENTRIES) -> tuple[list[dict[str, str]], bool]:
    """Sub-folders of ``path`` sorted by name, and whether the list was cut at ``limit``.

    Files are skipped, as is anything that cannot be examined.
    """
    found: list[dict[str, str]] = []
    with os.scandir(exact(path)) as entries:
        for entry in entries:
            try:
                if not show_hidden and _is_hidden(entry):
                    continue
                if not look(entry).is_dir:
                    continue
            except OSError:
                continue
            found.append({"name": entry.name, "path": os.path.join(path, entry.name)})
    found.sort(key=lambda item: (item["name"].casefold(), item["name"]))
    return found[:limit], len(found) > limit


def _read_start(path: str, limit: int) -> Optional[str]:
    """The start of a regular file. A pipe or a link to another computer is not opened."""
    try:
        check(path)
        if not stat.S_ISREG(os.stat(path).st_mode):
            return None
        with open_without_waiting(path) as handle:
            return handle.read(limit).decode("utf-8", errors="replace")
    except OSError:
        return None


def _read_head(git_dir: str) -> Optional[str]:
    head = _read_start(os.path.join(git_dir, "HEAD"), MAX_HEAD_BYTES)
    return None if head is None else head.strip()


def _git_dir_of(folder: str) -> Optional[str]:
    """The git metadata folder of a work tree rooted at ``folder``, if it is one."""
    try:
        return git_dir_at(folder)
    except OSError:
        return None


def git_info(path: str) -> dict[str, Any]:
    """Whether ``path`` is a git work tree (or lies inside one) and its current branch.

    Only looks at ``.git`` markers and reads ``HEAD``; git itself is never run.
    """
    folder = path
    for depth in range(MAX_GIT_PARENTS):
        git_dir = _git_dir_of(folder)
        if git_dir is not None:
            head = _read_head(git_dir)
            if head is None:
                break
            prefix = "ref: refs/heads/"
            branch = head[len(prefix):].strip() if head.startswith(prefix) else None
            return {"is_repo": True, "is_root": depth == 0, "branch": branch or None}
        parent = parent_of(folder)
        if parent is None:
            break
        folder = parent
    return {"is_repo": False, "is_root": False, "branch": None}


def _kernel32() -> Any:
    global _kernel32_handle
    if _kernel32_handle is None:
        import ctypes
        from ctypes import wintypes

        dll = ctypes.WinDLL("kernel32", use_last_error=True)
        dll.GetLogicalDrives.argtypes = ()
        dll.GetLogicalDrives.restype = wintypes.DWORD
        set_mode = getattr(dll, "SetThreadErrorMode", None)
        if set_mode is not None:
            set_mode.argtypes = (wintypes.DWORD, ctypes.POINTER(wintypes.DWORD))
            set_mode.restype = wintypes.BOOL
        _kernel32_handle = dll
    return _kernel32_handle


def _windows_logical_drives_mask() -> Optional[int]:
    try:
        mask = int(_kernel32().GetLogicalDrives())
    except (AttributeError, ImportError, OSError, ValueError):
        return None
    return mask or None


def _probe_windows_roots(mask: Optional[int]) -> list[str]:
    set_mode = getattr(_kernel32_handle, "SetThreadErrorMode", None)
    old_mode: Any = None
    restore_mode = False
    if set_mode is not None:
        import ctypes
        from ctypes import wintypes

        old_mode = wintypes.DWORD(0)
        restore_mode = bool(set_mode(_SEM_FAILCRITICALERRORS, ctypes.byref(old_mode)))
    try:
        roots = []
        for index, letter in enumerate(string.ascii_uppercase):
            if mask is not None and not (mask & (1 << index)):
                continue
            drive = f"{letter}:\\"
            if os.path.isdir(drive):
                roots.append(drive)
        return roots
    finally:
        if restore_mode and set_mode is not None:
            set_mode(old_mode.value, None)


def clear_roots_cache() -> None:
    """Drop the cached Windows drive list so the next call probes fresh."""
    global _roots_cache
    with _roots_lock:
        _roots_cache = None


def filesystem_roots() -> list[str]:
    """Top-level places to start browsing from: ``/``, or the drives on Windows."""
    if os.name != "nt":
        return ["/"]
    global _roots_cache
    with _roots_lock:
        mask = _windows_logical_drives_mask()
        if mask is None:
            return _probe_windows_roots(None)
        now = time.monotonic()
        if _roots_cache is not None:
            cached_mask, cached_at, cached_roots = _roots_cache
            if cached_mask == mask and (now - cached_at) < _WINDOWS_ROOTS_TTL_SECONDS:
                return list(cached_roots)
        roots = _probe_windows_roots(mask)
        _roots_cache = (mask, now, tuple(roots))
        return list(roots)


def describe_folder(
    raw_path: Any,
    *,
    show_hidden: bool = False,
    with_entries: bool = True,
    home: Optional[str] = None,
) -> dict[str, Any]:
    """The ``GET /api/iris/fs/dirs`` payload. Blocking: call from a worker thread."""
    home_dir = home if home is not None else os.path.expanduser("~")
    path = clean_path(raw_path, home_dir)
    try:
        check(path)
        mode = os.stat(path).st_mode
    except LeadsAway:
        raise FolderError(
            "This is a link to a folder on another computer. Enter the path of that folder itself.",
            400,
            "leads_away",
        ) from None
    except FileNotFoundError:
        raise FolderError("This folder does not exist on the host.", 404, "folder_not_found") from None
    except PermissionError:
        raise FolderError("The gateway is not allowed to open this folder.", 403, "permission_denied") from None
    except OSError:
        raise FolderError("This folder cannot be opened on the host.", 400, "invalid_path") from None
    if not stat.S_ISDIR(mode):
        raise FolderError("This path is a file, not a folder.", 400, "not_a_directory")

    entries: list[dict[str, str]] = []
    truncated = False
    if with_entries:
        try:
            entries, truncated = list_subfolders(path, show_hidden)
        except PermissionError:
            raise FolderError("The gateway is not allowed to open this folder.", 403, "permission_denied") from None
        except OSError:
            raise FolderError("This folder cannot be listed on the host.", 400, "invalid_path") from None

    roots = filesystem_roots()
    if os.name == "nt" and len(path) >= 2 and path[1] == ":" and path[0].isascii() and path[0].isalpha():
        drive_root = f"{path[0].upper()}:\\"
        if drive_root not in roots:
            clear_roots_cache()
            roots = filesystem_roots()

    return {
        "bridge": {"version": BRIDGE_API_VERSION},
        "path": path,
        "name": os.path.basename(path) or path,
        "parent": parent_of(path),
        "separator": os.sep,
        "home": home_dir,
        "roots": roots,
        "entries": entries,
        "truncated": truncated,
        "git": git_info(path),
    }


# --------------------------------------------------------------------------- HTTP handler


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


async def handle_list_dirs(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    query = getattr(request, "query", None) or {}
    try:
        payload = await asyncio.to_thread(
            describe_folder,
            query.get("path", ""),
            show_hidden=_flag(query.get("hidden"), False),
            with_entries=_flag(query.get("entries"), True),
        )
    except FolderError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        # The exception text is not forwarded: it can quote paths the caller did not ask about.
        logger.warning("iris-gateway-bridge: folder listing failed: %s", type(exc).__name__)
        return _error("The folder could not be listed.", 500, "folder_listing_failed")
    return _json(payload)


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (("GET", ROUTE_PATH, handle_list_dirs),)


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
        logger.warning("iris-gateway-bridge: route table layout changed upstream; folder routes skipped")
        return False
    if getattr(orig, "_iris_folder_routes_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self)))
        return routes

    _wrapped_route_table._iris_folder_routes_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
