"""Changed files of a session's git repository, for the Changes tab of Iris.

Routes (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET /api/iris/git/changes?cwd=<absolute folder>``
- ``GET /api/iris/git/diff?root=<repository root>&path=<file>&old_path=<file>&untracked=0|1``

They let Iris list what differs from the last commit in a repository on the gateway host, and
show the diff of one file, when the session runs on a computer whose disk Iris cannot see.

Design rules:

- Read-only. Only ``git rev-parse``, ``symbolic-ref``, ``config --list``, ``hash-object``,
  ``ls-files``, ``status`` and ``diff`` are run; nothing is staged, committed, checked out or
  written to the repository.
- The same bearer token as every other gateway route. A request without a usable bearer-token
  check is refused (fail closed).
- No program that a repository names is run: filter, hook, external diff, text conversion, file
  monitor, or the command that fetches a missing object. See ``sealed_git.py``.
- The changes route returns git's own output (``status --porcelain=v1 -z`` and
  ``diff --numstat -z``) and Iris parses it, so local and remote repositories share one parser.
- A diff is asked for by a path below the repository root: no ``..``, no absolute path. Git takes
  such a path as a folder too, and shows a renamed file together with its old name. So the names
  come from the same git run as the diff, and one file that usually holds credentials or keys
  (``secret_files.py``) refuses all of it.
- A file is shown as new only when git lists it as one.
- Every output is read up to a limit.
"""

from __future__ import annotations

import functools
import json
import logging
import os
import stat
from concurrent.futures import ThreadPoolExecutor, wait
from types import SimpleNamespace
from typing import Any, Callable, Optional

from .local_links import LeadsAway, check, names_elsewhere, realpath
from .sealed_git import (
    FAILED,
    NOT_INSTALLED,
    NOT_REPO,
    OTHER_OWNER,
    OTHER_WORK_TREE,
    TIMED_OUT,
    GitFailure,
    Limits,
    Output,
    in_turn,
    open_repo,
)
from .secret_files import IRIS_KEYS_NAME, SecretRule, holds_iris_keys

logger = logging.getLogger(__name__)

CHANGES_PATH = "/api/iris/git/changes"
DIFF_PATH = "/api/iris/git/diff"
MAX_PATH_LENGTH = 4096
MAX_LIST_BYTES = 4 * 1024 * 1024
MAX_DIFF_BYTES = 2 * 1024 * 1024
# Files one diff may show, and what their names may take. A folder can hold any number.
MAX_DIFF_FILES = 500
MAX_DIFF_NAMES_BYTES = 1024 * 1024
MAX_UNTRACKED_COUNTED = 300
MAX_UNTRACKED_COUNT_BYTES = 1024 * 1024
BINARY_SNIFF_BYTES = 8192
GIT_TIMEOUT_SECONDS = 30


class GitError(Exception):
    """A request the routes refuse, with the HTTP status and a stable error code."""

    def __init__(self, message: str, status: int, code: str) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


# --------------------------------------------------------------------------- pure helpers


def _plain_path(raw: Any) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text or len(text) > MAX_PATH_LENGTH or "\x00" in text:
        return None
    return text


def usable_folder(raw: Any) -> Optional[str]:
    """An absolute folder on this computer that is not on a network share, or ``None``."""
    text = _plain_path(raw)
    if text is None or names_elsewhere(text) or not os.path.isabs(text):
        return None
    try:
        check(text)
    except OSError:
        return None
    if not os.path.isdir(text):
        return None
    return text


def is_safe_repo_path(raw: Any) -> bool:
    """Whether a path names a file below a repository root and cannot lead out of it."""
    text = _plain_path(raw)
    if text is None or text != raw:
        return False
    if text.startswith(("/", "\\")) or os.path.isabs(text) or os.path.splitdrive(text)[0]:
        return False
    parts = text.replace("\\", "/").split("/")
    return all(part not in ("", ".", "..") for part in parts)


def split_named_patch(output: bytes) -> Optional[tuple[list[str], bytes]]:
    """The file names and the patch in the output of ``git diff --raw -z --patch``. ``None`` when it
    does not have that form."""
    names: list[str] = []
    rest = output
    while rest.startswith(b":"):
        # ":<mode> <mode> <object> <object> <state>", with two names for a renamed or copied file.
        state, _, rest = rest.partition(b"\x00")
        for _ in range(2 if state.rpartition(b" ")[2][:1] in (b"R", b"C") else 1):
            name, end, rest = rest.partition(b"\x00")
            if not name or not end:
                return None
            names.append(os.fsdecode(name))
    if not rest:
        return names, b""
    return (names, rest[1:]) if names and rest.startswith(b"\x00") else None


def _path_denied() -> GitError:
    return GitError("Iris does not show files that usually hold passwords or keys.", 403, "path_denied")


def leads_to(path: str) -> str:
    """Where a path leads once its links are followed. A link to another computer is not followed,
    and git shows only its own text."""
    try:
        return realpath(path)
    except LeadsAway:
        return path


def refuse_secrets(rule: SecretRule, root: str, names: "list[str]") -> None:
    """Refuse when one of these files of a repository is never shown. Each is judged by its name in
    the repository and by where a link leads."""
    top = leads_to(root)
    for name in names:
        named = os.path.join(top, name)
        if any(rule.refuses(path) for path in (os.path.join(root, name), named, leads_to(named))):
            raise _path_denied()


def link_patch(name: str, leads: str) -> bytes:
    """The diff of a new link. It shows where the link leads as text, as git does for a link it
    knows. Asked about a new one, git can open what the link leads to."""
    lines = leads.replace("\\", "/").split("\n") if os.name == "nt" else leads.split("\n")
    count = f",{len(lines)}" if len(lines) > 1 else ""
    head = f"diff --git a/{name} b/{name}\nnew file mode 120000\n--- /dev/null\n+++ b/{name}\n@@ -0,0 +1{count} @@\n"
    return os.fsencode(head + "".join(f"+{line}\n" for line in lines) + "\\ No newline at end of file\n")


def refusal(failure: GitFailure) -> GitError:
    """What a failure means for the person who asked."""
    if failure.kind == TIMED_OUT:
        return GitError("Git took too long to answer.", 504, "git_timeout")
    if failure.kind == OTHER_OWNER:
        return GitError(
            "Git refuses to read this repository because its folder belongs to another user. Add the "
            "folder to git's safe.directory setting to allow it.",
            500,
            "git_other_owner",
        )
    if failure.kind == OTHER_WORK_TREE:
        return GitError(
            "This repository's settings name another folder as its working folder (core.worktree). "
            "Iris does not list changes there.",
            500,
            "git_other_work_tree",
        )
    return GitError("Git could not be run in this folder.", 500, "git_failed")


def _text(data: bytes) -> str:
    return data.decode("utf-8", errors="replace")


def _complete_entries(data: bytes, truncated: bool) -> str:
    """A NUL-separated list, without a last entry that was cut off."""
    if truncated:
        end = data.rfind(b"\x00")
        data = data[: end + 1] if end >= 0 else b""
    return _text(data)


def count_untracked_lines(
    root: str, rel: str, checked_dirs: Optional[dict[str, bool]] = None
) -> Optional[int]:
    """Lines of an untracked text file, which all count as added."""
    if not is_safe_repo_path(rel):
        return None
    path = os.path.join(root, rel)
    parent = os.path.dirname(path)
    try:
        if checked_dirs is not None:
            allowed = checked_dirs.get(parent)
            if allowed is None:
                try:
                    check(parent)
                    allowed = True
                except OSError:
                    allowed = False
                checked_dirs[parent] = allowed
            if not allowed:
                return None
        else:
            check(parent)
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_UNTRACKED_COUNT_BYTES:
            return None
        with open(path, "rb") as handle:
            data = handle.read(MAX_UNTRACKED_COUNT_BYTES + 1)
    except OSError:
        return None
    if b"\x00" in data[:BINARY_SNIFF_BYTES]:
        return None
    return data.count(b"\n") + (1 if data and not data.endswith(b"\n") else 0)


def _is_submodule(folder: str) -> bool:
    marker = os.path.join(folder, ".git")
    try:
        check(folder)
    except OSError:
        return False
    return os.path.lexists(marker)


def _untracked_paths(porcelain: str) -> list[str]:
    return [entry[3:] for entry in porcelain.split("\x00") if entry.startswith("?? ") and len(entry) > 3]


def collect_changes(raw_cwd: Any) -> dict[str, Any]:
    """The ``GET /api/iris/git/changes`` payload. Blocking: call from a worker thread."""
    folder = usable_folder(raw_cwd)
    if folder is None:
        return {"status": "no_folder"}
    try:
        with open_repo(folder, Limits(GIT_TIMEOUT_SECONDS)) as repo:
            root = repo.top
            with ThreadPoolExecutor(max_workers=2, thread_name_prefix="iris-git-changes") as pool:
                numstat_future = pool.submit(repo.diff, ("--numstat", "-z"), (), MAX_LIST_BYTES)
                branch_future = None if repo.has_cached_branch else pool.submit(repo.branch)
                # Both can run a filter program of the user, and Git LFS fails when two of it store the
                # same file at the same moment. The one that failed is run once more, by itself.
                try:
                    status = repo.status(root, ("--untracked-files=all",), MAX_LIST_BYTES)
                except GitFailure as failure:
                    if failure.kind != FAILED:
                        raise
                    wait([numstat_future])
                    status = repo.status(root, ("--untracked-files=all",), MAX_LIST_BYTES)
                porcelain = _complete_entries(status.data, status.truncated)
                untracked_lines: dict[str, int] = {}
                checked_dirs: dict[str, bool] = {}
                for rel in _untracked_paths(porcelain)[:MAX_UNTRACKED_COUNTED]:
                    lines = count_untracked_lines(root, rel, checked_dirs)
                    if lines is not None:
                        untracked_lines[rel] = lines
                numstat = numstat_future.result()
                if numstat.code not in (0, None):
                    numstat = repo.diff(("--numstat", "-z"), (), MAX_LIST_BYTES)
                branch = repo.branch() if branch_future is None else branch_future.result()
    except GitFailure as failure:
        if failure.kind in (NOT_INSTALLED, NOT_REPO):
            return {"status": "no_git" if failure.kind == NOT_INSTALLED else "not_repo"}
        raise refusal(failure) from None
    return {
        "status": "ok",
        # With the separator git uses, on every platform.
        "root": root.replace(os.sep, "/"),
        "branch": branch or None,
        "porcelain": porcelain,
        "numstat": _complete_entries(numstat.data, numstat.truncated),
        "untracked_lines": untracked_lines,
        "truncated": status.truncated,
    }


def read_diff(raw_root: Any, raw_path: Any, raw_old_path: Any = None, untracked: bool = False) -> dict[str, Any]:
    """The ``GET /api/iris/git/diff`` payload. Blocking: call from a worker thread."""
    old_path = raw_old_path if isinstance(raw_old_path, str) and raw_old_path.strip() else None
    if not is_safe_repo_path(raw_path) or (old_path is not None and not is_safe_repo_path(old_path)):
        raise GitError("This is not a path inside the repository.", 400, "invalid_path")
    root = usable_folder(raw_root)
    if root is None:
        return {"status": "not_repo", "message": "The repository folder was not found."}
    target = os.path.join(root, raw_path)
    rule = SecretRule()
    asked = [*((old_path,) if old_path else ()), raw_path]
    refuse_secrets(rule, root, asked)
    if untracked:
        try:
            check(os.path.dirname(target))
            info = os.lstat(target)
        except OSError:
            return {"status": "missing", "message": "This file was not found. It may have been moved or deleted."}
        if stat.S_ISDIR(info.st_mode):
            raise GitError("This path is a folder, not a file.", 400, "not_a_file")
        if info.st_size > MAX_DIFF_BYTES:
            return {"status": "too_large", "message": "This file is too large to show as a diff."}
    try:
        with open_repo(root, Limits(GIT_TIMEOUT_SECONDS)) as repo:
            # Paths are below the working folder, and only that one was listed.
            if not os.path.samefile(repo.top, root):
                raise GitFailure(NOT_REPO)
            # Any other file is compared with the last commit, whatever the request calls it.
            untracked = untracked and repo.is_untracked(raw_path)
            if untracked and stat.S_ISLNK(info.st_mode):
                output = Output(link_patch(raw_path, os.readlink(target)), 0, False)
            elif untracked:
                output = repo.diff_untracked(raw_path, MAX_DIFF_BYTES)
            else:
                output = repo.diff(("--raw", "-z", "--patch"), tuple(asked), MAX_DIFF_NAMES_BYTES + MAX_DIFF_BYTES)
    except GitFailure as failure:
        if failure.kind == NOT_INSTALLED:
            return {"status": "no_git", "message": "Git is not installed on the host."}
        if failure.kind == NOT_REPO:
            return {"status": "not_repo", "message": "The repository folder was not found."}
        raise refusal(failure) from None
    too_large = {"status": "too_large", "message": "This diff is too large to show."}
    if output.truncated:
        return too_large
    # A comparison outside the index ends with 1 when the files differ.
    split = ([], output.data) if untracked else split_named_patch(output.data)
    if output.code not in ((0, 1) if untracked else (0,)) or split is None:
        raise GitError("Git could not produce this diff.", 500, "git_failed")
    names, patch = split
    if len(names) > MAX_DIFF_FILES or len(patch) > MAX_DIFF_BYTES:
        return too_large
    # The asked paths once more: a link can have taken the place of a folder since the first time.
    names += asked
    refuse_secrets(rule, root, names)
    if holds_iris_keys(patch) and any(os.path.basename(name).lower().startswith(IRIS_KEYS_NAME) for name in names):
        raise _path_denied()
    if not patch and _is_submodule(target):
        return {
            "status": "empty",
            "message": "Files inside this submodule were changed. Open a session in its folder to see them.",
        }
    return {"status": "ok", "diff": _text(patch)}


# --------------------------------------------------------------------------- HTTP handlers


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status, headers={"Cache-Control": "no-store"})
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


async def _answer(folder: Any, work: Callable[[], dict[str, Any]]) -> Any:
    try:
        return _json(await in_turn(folder, work))
    except GitError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        # The exception text is not forwarded: it can quote paths the caller did not ask about.
        logger.warning("iris-gateway-bridge: git route failed: %s", type(exc).__name__)
        return _error("Git could not be run in this folder.", 500, "git_failed")


async def handle_changes(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    query = getattr(request, "query", None) or {}
    return await _answer(query.get("cwd"), lambda: collect_changes(query.get("cwd")))


async def handle_diff(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    query = getattr(request, "query", None) or {}
    untracked = str(query.get("untracked") or "").strip().lower() in ("1", "true", "yes")
    return await _answer(
        query.get("root"),
        lambda: read_diff(query.get("root"), query.get("path"), query.get("old_path"), untracked),
    )


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", CHANGES_PATH, handle_changes),
    ("GET", DIFF_PATH, handle_diff),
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
        logger.warning("iris-gateway-bridge: route table layout changed upstream; git routes skipped")
        return False
    if getattr(orig, "_iris_git_changes_routes_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self)))
        return routes

    _wrapped_route_table._iris_git_changes_routes_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
