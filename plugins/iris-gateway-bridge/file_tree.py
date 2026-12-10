"""Folder contents and git status for the Files tab of Iris, served on the gateway's own listener.

Routes (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET /api/iris/fs/tree?path=<absolute folder>``
- ``GET /api/iris/fs/git-status?path=<absolute folder>``

The first answers with the files and folders directly inside one folder on the gateway host, so
Iris can show a file tree for a session whose project lives on a computer whose disk it cannot
see. The tree asks for a folder's children only when the folder is expanded. The second answers
with the changed files below a folder, for the status dots of that tree.

Design rules:

- Read-only. Names, kinds and sizes are listed; no file is opened, created, changed or deleted.
- The same bearer token as every other gateway route. A request without a usable bearer-token
  check is refused (fail closed).
- Only absolute paths. A relative path is refused instead of being resolved against whatever
  folder the gateway happens to run in. Network (UNC) paths are refused.
- Every check is made on the resolved path, so a link cannot lead into a refused folder: folders
  that usually hold credentials or keys are not listed.
- Git status runs ``git status`` in the folder with a time limit. It takes no optional index
  lock, so it writes nothing, and it does not run a file-system monitor hook named by the
  repository's own configuration.
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import os
import subprocess
from types import SimpleNamespace
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

BRIDGE_API_VERSION = 1
TREE_ROUTE_PATH = "/api/iris/fs/tree"
GIT_STATUS_ROUTE_PATH = "/api/iris/fs/git-status"
MAX_PATH_LENGTH = 4096
MAX_ENTRIES = 2000
MAX_GIT_ENTRIES = 5000
MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024
GIT_TIMEOUT_SECONDS = 10

# Hidden until the tree is asked to show hidden entries: version-control data, dependencies and
# build output.
HIDDEN_NAMES = frozenset({".git", "node_modules", "target", "__pycache__"})
DENIED_PATH_PARTS = frozenset({".ssh", ".aws", ".gnupg", ".kube", ".docker"})

_WINDOWS_HIDDEN_OR_SYSTEM = 0x2 | 0x4
_CREATE_NO_WINDOW = 0x08000000


class TreeError(Exception):
    """A request a route refuses, with the HTTP status and a stable error code."""

    def __init__(self, message: str, status: int, code: str) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


# --------------------------------------------------------------------------- pure helpers


def resolve_folder(raw: Any) -> str:
    """The resolved absolute folder a request names. Raises ``TreeError`` when it is refused."""
    if not isinstance(raw, str):
        raise TreeError("The folder path must be text.", 400, "invalid_path")
    text = raw.strip()
    if not text or len(text) > MAX_PATH_LENGTH or "\x00" in text:
        raise TreeError("This is not a valid folder path.", 400, "invalid_path")
    if text.startswith("\\\\") or text.startswith("//"):
        raise TreeError("Folders on a network share are not listed.", 400, "invalid_path")
    expanded = os.path.expanduser(text)
    if not os.path.isabs(expanded):
        raise TreeError("The folder path must be a full path.", 400, "path_not_absolute")
    try:
        real = os.path.realpath(expanded)
    except (OSError, ValueError):
        raise TreeError("This is not a valid folder path.", 400, "invalid_path") from None
    parts = {part.lower() for part in real.replace("\\", "/").split("/") if part}
    if parts & DENIED_PATH_PARTS:
        raise TreeError(
            "Iris does not list folders that usually hold passwords or keys.", 403, "path_denied"
        )
    return real


def is_hidden_name(name: str) -> bool:
    return name.lower() in HIDDEN_NAMES


def _has_hidden_attribute(entry: Any) -> bool:
    try:
        attributes = getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
    except OSError:
        return False
    return bool(attributes & _WINDOWS_HIDDEN_OR_SYSTEM)


def list_entries(path: str, limit: int = MAX_ENTRIES) -> tuple[list[dict[str, Any]], bool]:
    """The files and folders directly inside ``path``: folders first, each group by name.

    Returns the entries and whether the list was cut at ``limit``. An entry that cannot be
    examined is listed as a file without a size.
    """
    found: list[dict[str, Any]] = []
    with os.scandir(path) as entries:
        for entry in entries:
            name = entry.name
            try:
                is_dir = entry.is_dir()
            except OSError:
                is_dir = False
            size: Optional[int] = None
            if not is_dir:
                try:
                    if entry.is_file():
                        size = entry.stat().st_size
                except OSError:
                    size = None
            found.append(
                {
                    "name": name,
                    "path": os.path.join(path, name),
                    "kind": "folder" if is_dir else "file",
                    "size": size,
                    "hidden": is_hidden_name(name) or _has_hidden_attribute(entry),
                }
            )
    found.sort(key=lambda item: (item["kind"] != "folder", item["name"].casefold(), item["name"]))
    return found[:limit], len(found) > limit


def describe_tree(raw_path: Any, limit: int = MAX_ENTRIES) -> dict[str, Any]:
    """The ``GET /api/iris/fs/tree`` payload. Blocking: call from a worker thread."""
    path = resolve_folder(raw_path)
    if not os.path.exists(path):
        raise TreeError("This folder does not exist on the host.", 404, "folder_not_found")
    if not os.path.isdir(path):
        raise TreeError("This path is a file, not a folder.", 400, "not_a_directory")
    try:
        entries, truncated = list_entries(path, limit)
    except FileNotFoundError:
        raise TreeError("This folder does not exist on the host.", 404, "folder_not_found") from None
    except PermissionError:
        raise TreeError("The gateway is not allowed to open this folder.", 403, "permission_denied") from None
    except OSError:
        raise TreeError("This folder cannot be listed on the host.", 400, "invalid_path") from None
    return {
        "bridge": {"version": BRIDGE_API_VERSION},
        "path": path,
        "name": os.path.basename(path) or path,
        "separator": os.sep,
        "entries": entries,
        "truncated": truncated,
    }


def classify_code(x: str, y: str) -> Optional[str]:
    """The status a two-letter porcelain code stands for; ``None`` for an ignored file."""
    if x == "!" and y == "!":
        return None
    if x == "?" and y == "?":
        return "untracked"
    # Unmerged paths are files with conflicts to resolve.
    if "U" in (x, y) or (x, y) in (("A", "A"), ("D", "D")):
        return "modified"
    if "D" in (x, y):
        return "deleted"
    if "A" in (x, y):
        return "added"
    return "modified"


def parse_porcelain_status(
    output: bytes, prefix: str = "", limit: int = MAX_GIT_ENTRIES
) -> tuple[list[dict[str, Any]], bool]:
    """Read the output of ``git status --porcelain=v1 -z``.

    Git names paths from the top of the repository. ``prefix`` is the asked folder's own path
    below that top (``git rev-parse --show-prefix``: empty, or ending in ``/``) and is removed,
    so the answer is relative to the asked folder. Paths outside it are dropped.
    """
    entries: list[dict[str, Any]] = []
    records = iter(output.split(b"\x00"))
    for record in records:
        if len(record) < 4 or record[2:3] != b" ":
            continue
        x, y = chr(record[0]), chr(record[1])
        # A rename or copy is followed by the path it came from, as a record of its own.
        if x in "RC" or y in "RC":
            next(records, None)
        status = classify_code(x, y)
        if status is None:
            continue
        full = record[3:].decode("utf-8", errors="replace")
        if not full.startswith(prefix):
            continue
        below = full[len(prefix):]
        path = below.rstrip("/")
        if not path:
            continue
        if len(entries) >= limit:
            return entries, True
        entries.append({"path": path, "status": status, "dir": below.endswith("/")})
    return entries, False


def _run_git(folder: str, args: list[str]) -> Optional[tuple[bool, bytes]]:
    """Run git in ``folder``. ``None`` when git is not installed or did not finish in time."""
    command = [
        "git",
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotepath=false",
        "-C",
        folder,
        *args,
    ]
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0")
    try:
        done = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=GIT_TIMEOUT_SECONDS,
            env=env,
            creationflags=_CREATE_NO_WINDOW if os.name == "nt" else 0,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return done.returncode == 0, done.stdout[:MAX_GIT_OUTPUT_BYTES]


def describe_git_status(
    raw_path: Any, run: Callable[[str, list[str]], Optional[tuple[bool, bytes]]] = _run_git
) -> dict[str, Any]:
    """The ``GET /api/iris/fs/git-status`` payload. Blocking: call from a worker thread.

    ``status`` is ``ok``, ``not_a_repo``, ``unavailable`` (git is not installed or did not answer
    in time) or ``error``.
    """

    def answer(status: str, entries: Optional[list[dict[str, Any]]] = None, truncated: bool = False) -> dict[str, Any]:
        return {
            "bridge": {"version": BRIDGE_API_VERSION},
            "status": status,
            "entries": entries or [],
            "truncated": truncated,
        }

    path = resolve_folder(raw_path)
    if not os.path.isdir(path):
        return answer("not_a_repo")
    prefix = run(path, ["rev-parse", "--show-prefix"])
    if prefix is None:
        return answer("unavailable")
    if not prefix[0]:
        return answer("not_a_repo")
    status = run(path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--", "."])
    if status is None:
        return answer("unavailable")
    if not status[0]:
        return answer("error")
    entries, truncated = parse_porcelain_status(
        status[1], prefix[1].decode("utf-8", errors="replace").strip()
    )
    return answer("ok", entries, truncated)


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


async def _serve(adapter: Any, request: Any, describe: Callable[[Any], dict[str, Any]], failure: str) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    query = getattr(request, "query", None) or {}
    try:
        payload = await asyncio.to_thread(describe, query.get("path", ""))
    except TreeError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        # The exception text is not forwarded: it can quote paths the caller did not ask about.
        logger.warning("iris-gateway-bridge: %s: %s", failure, type(exc).__name__)
        return _error("The folder could not be read.", 500, "tree_failed")
    return _json(payload)


async def handle_tree(adapter: Any, request: Any) -> Any:
    return await _serve(adapter, request, lambda raw: describe_tree(raw), "folder contents failed")


async def handle_git_status(adapter: Any, request: Any) -> Any:
    return await _serve(adapter, request, lambda raw: describe_git_status(raw), "git status failed")


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", TREE_ROUTE_PATH, handle_tree),
    ("GET", GIT_STATUS_ROUTE_PATH, handle_git_status),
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
        logger.warning("iris-gateway-bridge: route table layout changed upstream; file tree routes skipped")
        return False
    if getattr(orig, "_iris_file_tree_routes_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self)))
        return routes

    _wrapped_route_table._iris_file_tree_routes_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
