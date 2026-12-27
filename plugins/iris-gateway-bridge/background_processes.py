"""Background processes of a profile, for Iris: list them, read their output, stop or pause them.

Hermes tracks every ``terminal(background=true)`` spawn in one in-memory registry
(``terminal_backends.process_registry``, formerly ``tools.process_registry``). This module reads
that registry without changing Hermes:

- ``list_processes`` returns the running and recently exited processes of the calling profile.
- ``read_log`` returns a bounded tail of one process's combined stdout/stderr, or only what was
  written after a cursor the previous call returned.
- ``control`` stops, pauses or resumes one process.

Rules the module keeps:

- **Read-only viewing.** The registry's own ``poll`` / ``read_log`` mark a finished process as
  "seen", which cancels the notice the agent would get. Output is read from the buffer directly,
  so looking at a process in Iris never changes what the agent is told.
- **Stopping goes through Hermes.** ``stop`` calls the registry's ``kill_process`` (tree kill,
  recycled-PID guard, receipt), and leaves the completion notice in place so the agent learns
  that its process was stopped.
- **Pause is best effort.** The registry has no pause. Where ``psutil`` is importable and the
  process is a host process Hermes still owns, its tree is suspended and resumed; everywhere
  else ``can_pause`` is false and the call answers ``unsupported``.
- **Profile scope.** One gateway process can serve several profiles from one registry. A process
  is shown only when the session that spawned it belongs to the calling profile.
- **Degrade, never raise, on a missing registry.** A Hermes build without the registry answers
  ``supported: false`` with an empty list.
"""

from __future__ import annotations

import logging
import os
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

logger = logging.getLogger(__name__)

PROCESSES_API_VERSION = 1

DEFAULT_TAIL_LINES = 200
MAX_TAIL_LINES = 2000
DEFAULT_LOG_BYTES = 64 * 1024
MAX_LOG_BYTES = 256 * 1024
MAX_COMMAND_CHARS = 500
MAX_LABEL_CHARS = 80
MAX_PREVIEW_CHARS = 200
MAX_LISTED = 200
_STORED_BATCH_SIZE = 500

KILL_SOURCE = "iris.stop"
ACTIONS = ("stop", "pause", "resume")
_ACTION_ALIASES = {"kill": "stop", "terminate": "stop", "suspend": "pause", "continue": "resume"}

_ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")

# Processes this module suspended: process id -> the root PID it suspended. In memory only: after
# a gateway restart a still-suspended process reads as running and can be paused or resumed again.
_paused: dict[str, int] = {}
_paused_lock = threading.Lock()


# ── Hermes access (each seam is replaced by a stand-in in the tests) ──────────────────────────


def load_registry() -> Any:
    """Hermes's process registry singleton, or None when this Hermes build has none."""
    for module_name in ("terminal_backends.process_registry", "tools.process_registry"):
        try:
            module = __import__(module_name, fromlist=["process_registry"])
        except Exception:
            continue
        registry = getattr(module, "process_registry", None)
        if registry is not None and callable(getattr(registry, "list_sessions", None)):
            return registry
    return None


def load_psutil() -> Any:
    try:
        import psutil

        return psutil
    except Exception:
        return None


def multiplex_active() -> Optional[bool]:
    """Whether this gateway process serves several profiles; None when Hermes cannot say."""
    try:
        from agent.secret_scope import is_multiplex_active

        return bool(is_multiplex_active())
    except Exception:
        return None


def hermes_home() -> Path:
    """The calling profile's home. Hermes resolves it per call on a multi-profile gateway."""
    try:
        from hermes_constants import get_hermes_home

        return Path(get_hermes_home())
    except Exception:
        return Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes"))


def _strip_ansi(text: str) -> str:
    try:
        from utils.text import strip_ansi

        return strip_ansi(text)
    except Exception:
        return _ANSI_RE.sub("", text)


def _redact_command(command: str) -> str:
    try:
        from agent.redact import redact_sensitive_text

        return redact_sensitive_text(command, code_file=True)
    except Exception:
        return command


def _redact_output(text: str, command: str) -> str:
    if not text:
        return text
    try:
        from agent.redact import redact_terminal_output

        return redact_terminal_output(text, command)
    except Exception:
        return text


# ── Profile scope ─────────────────────────────────────────────────────────────────────────────


class ProfileScope:
    """Decides whether a process belongs to the calling profile, and to one of its sessions.

    A single-profile gateway owns every process in its registry. A multi-profile gateway (or a
    Hermes that cannot say which it is) shows a process only when the session that spawned it is
    live in this profile or stored in this profile's ``state.db``.
    """

    def __init__(
        self,
        *,
        multiplexed: Optional[bool],
        db_path: Optional[Path],
        live_session_ids: Iterable[str] = (),
    ) -> None:
        self._filtering = multiplexed is not False
        self._db_path = db_path
        self._live = {str(s) for s in live_session_ids if s}
        self._known: dict[str, bool] = {}
        self._conn: Optional[sqlite3.Connection] = None
        self._conn_depth = 0
        self._conn_unavailable = False

    def __enter__(self) -> ProfileScope:
        self._conn_depth += 1
        return self

    def __exit__(self, *_exc: object) -> None:
        self._conn_depth = max(0, self._conn_depth - 1)
        if self._conn_depth == 0:
            self.close()

    def close(self) -> None:
        conn = self._conn
        self._conn = None
        self._conn_unavailable = False
        if conn is not None:
            conn.close()

    def _connect(self) -> Optional[sqlite3.Connection]:
        path = self._db_path
        if path is None or not Path(path).is_file():
            return None
        try:
            return sqlite3.connect(f"file:{Path(path).as_posix()}?mode=ro", uri=True)
        except sqlite3.Error:
            return None

    def _acquire_conn(self) -> tuple[Optional[sqlite3.Connection], bool]:
        if self._conn_depth > 0:
            if self._conn is None and not self._conn_unavailable:
                self._conn = self._connect()
                if self._conn is None:
                    self._conn_unavailable = True
            return self._conn, False
        return self._connect(), True

    def _load_stored(self, session_ids: Iterable[str]) -> None:
        missing = list(dict.fromkeys(sid for sid in session_ids if sid and sid not in self._known))
        if not missing:
            return
        found: set[str] = set()
        conn, should_close = self._acquire_conn()
        if conn is not None:
            try:
                for start in range(0, len(missing), _STORED_BATCH_SIZE):
                    chunk = missing[start : start + _STORED_BATCH_SIZE]
                    placeholders = ",".join("?" * len(chunk))
                    rows = conn.execute(
                        f"SELECT id FROM sessions WHERE id IN ({placeholders})",
                        chunk,
                    ).fetchall()
                    found.update(row[0] for row in rows)
            except sqlite3.Error:
                pass
            finally:
                if should_close:
                    conn.close()
        for sid in missing:
            self._known[sid] = sid in found

    def prefetch(self, candidate_session_ids: Iterable[Iterable[str]]) -> None:
        if not self._filtering:
            return
        needed: list[str] = []
        for sids in candidate_session_ids:
            sids_list = list(sids)
            if not sids_list or any(sid in self._live or self._known.get(sid) is True for sid in sids_list):
                continue
            for sid in sids_list:
                if sid not in self._known:
                    needed.append(sid)
        if needed:
            self._load_stored(needed)

    def _stored(self, session_id: str) -> bool:
        if not session_id:
            return False
        if session_id not in self._known:
            self._load_stored((session_id,))
        return self._known[session_id]

    def owns(self, proc: Any) -> bool:
        if not self._filtering:
            return True
        sids = _session_ids(proc)
        if not sids:
            return False
        if any(sid in self._live or self._known.get(sid) is True for sid in sids):
            return True
        unknown = [sid for sid in sids if sid not in self._known]
        if unknown:
            self._load_stored(unknown)
        return any(self._known.get(sid) is True for sid in sids)

    def lineage(self, session_id: str) -> frozenset[str]:
        """``session_id`` plus the stored sessions it continues by compression. A process keeps
        the id it was spawned under, while the conversation moves on to a new id each time its
        history is compressed."""
        ids = {session_id}
        conn, should_close = self._acquire_conn()
        if conn is None:
            return frozenset(ids)
        try:
            current = session_id
            for _ in range(200):
                row = conn.execute(
                    "SELECT parent_session_id FROM sessions WHERE id = ?", (current,)
                ).fetchone()
                if row is None:
                    self._known[current] = False
                    break
                self._known[current] = True
                parent_id = row[0]
                if not parent_id or parent_id in ids:
                    break
                parent = conn.execute("SELECT end_reason FROM sessions WHERE id = ?", (parent_id,)).fetchone()
                if parent is None:
                    self._known[parent_id] = False
                    break
                self._known[parent_id] = True
                if parent[0] != "compression":
                    break
                ids.add(parent_id)
                current = parent_id
        except sqlite3.Error:
            pass
        finally:
            if should_close:
                conn.close()
        return frozenset(ids)


def current_scope(live_session_ids: Iterable[str] = ()) -> ProfileScope:
    return ProfileScope(
        multiplexed=multiplex_active(),
        db_path=hermes_home() / "state.db",
        live_session_ids=live_session_ids,
    )


def _session_ids(proc: Any) -> list[str]:
    """The ids that tie a process to a conversation: the stored session that spawned it, then
    the gateway session key (the same id for chats opened by a desktop client)."""
    ids = []
    for attr in ("parent_session_id", "session_key"):
        value = getattr(proc, attr, "")
        if isinstance(value, str) and value.strip() and value.strip() not in ids:
            ids.append(value.strip())
    return ids


# ── Reading one process ───────────────────────────────────────────────────────────────────────


def _lock_of(proc: Any) -> Any:
    lock = getattr(proc, "_lock", None)
    return lock if hasattr(lock, "__enter__") else threading.Lock()


def _number(value: Any) -> Optional[float]:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0 else None


_COMMENT_PRAGMA_RE = re.compile(
    r"^(?:!|\s*[-=*_~]{3,}\s*$|\s*(?:noqa|type:|pylint:|ruff:|pyright:|mypy:|eslint-|prettier-|biome-|ts-|coding[:=]|-\*-|fmt:|isort:|pragma:|shellcheck\b))",
    re.IGNORECASE,
)


def _clip_label(text: str) -> str:
    collapsed = " ".join(text.split())
    return collapsed if len(collapsed) <= MAX_LABEL_CHARS else collapsed[: MAX_LABEL_CHARS - 1] + "…"


def _label(command: str, explicit_label: Any = None) -> str:
    if isinstance(explicit_label, str):
        explicit = _clip_label(explicit_label)
        if explicit:
            return explicit
    lines = [" ".join(line.split()) for line in command.splitlines()]
    non_empty = [line for line in lines if line]
    if not non_empty:
        return ""
    if len(non_empty) >= 2 and non_empty[0].startswith("#"):
        after_hash = non_empty[0][1:]
        if not _COMMENT_PRAGMA_RE.match(after_hash):
            cleaned = re.sub(r"^#+\s*", "", after_hash).strip()
            if cleaned and any(ch.isalnum() for ch in cleaned):
                return _clip_label(cleaned)
    return _clip_label(non_empty[0])


def _last_line(text: str) -> str:
    for line in reversed(text.splitlines()):
        collapsed = " ".join(line.split())
        if collapsed:
            return collapsed[-MAX_PREVIEW_CHARS:]
    return ""


def _is_paused(proc: Any) -> bool:
    proc_id = str(getattr(proc, "id", "") or "")
    with _paused_lock:
        pid = _paused.get(proc_id)
        if pid is None:
            return False
        if getattr(proc, "exited", False) or getattr(proc, "pid", None) != pid:
            _paused.pop(proc_id, None)
            return False
    return True


def _status(proc: Any) -> str:
    paused = _is_paused(proc)  # also forgets the mark of a process that has exited
    if getattr(proc, "exited", False):
        return "killed" if getattr(proc, "completion_reason", "") == "killed" else "exited"
    return "paused" if paused else "running"


def _pid_is_ours(registry: Any, proc: Any, psutil: Any) -> bool:
    """True when the recorded PID is alive and still the process Hermes spawned (its kernel
    start time matches), so a recycled PID is never signalled."""
    pid = getattr(proc, "pid", None)
    if not isinstance(pid, int) or pid <= 0:
        return False
    check = getattr(registry, "_host_pid_is_ours", None)
    if callable(check):
        try:
            return bool(check(pid, getattr(proc, "host_start_time", None)))
        except Exception:
            return False
    try:
        return bool(psutil.pid_exists(pid))
    except Exception:
        return False


def _pausable(registry: Any, proc: Any, psutil: Any) -> bool:
    """Suspending needs a host PID that is the real job: not a sandbox PID, and not the
    short-lived launcher of a job that runs inside another subsystem."""
    if psutil is None or getattr(proc, "exited", False):
        return False
    if getattr(proc, "pid_scope", "host") != "host" or getattr(proc, "wsl_chain", False):
        return False
    return _pid_is_ours(registry, proc, psutil)


def describe(registry: Any, proc: Any, *, psutil: Any = None, now: Optional[float] = None) -> dict[str, Any]:
    """One process as Iris shows it."""
    now = time.time() if now is None else now
    raw_command = str(getattr(proc, "command", "") or "")
    command = _redact_command(raw_command)
    status = _status(proc)
    running = status in ("running", "paused")
    started_at = _number(getattr(proc, "started_at", None))
    exited_at = _number(getattr(proc, "exited_at", None)) if not running else None
    elapsed = None
    if started_at is not None:
        end = now if running else (exited_at or now)
        elapsed = max(0, int(end - started_at))
    with _lock_of(proc):
        tail = str(getattr(proc, "output_buffer", "") or "")[-2000:]
    sessions = _session_ids(proc)
    pid = getattr(proc, "pid", None)
    exit_code = getattr(proc, "exit_code", None)
    pausable = running and _pausable(registry, proc, psutil)
    return {
        "id": str(getattr(proc, "id", "") or ""),
        "command": command[:MAX_COMMAND_CHARS],
        "label": _label(command, getattr(proc, "label", None)),
        "session_id": sessions[0] if sessions else None,
        "session_key": str(getattr(proc, "session_key", "") or "") or None,
        "cwd": getattr(proc, "cwd", None) if isinstance(getattr(proc, "cwd", None), str) else None,
        "status": status,
        "started_at": started_at,
        "exited_at": exited_at,
        "elapsed_secs": elapsed,
        "pid": pid if isinstance(pid, int) else None,
        "exit_code": exit_code if isinstance(exit_code, int) and not running else None,
        "completion_reason": str(getattr(proc, "completion_reason", "") or "") if not running else None,
        "detached": bool(getattr(proc, "detached", False)),
        # True when secret redaction changed the command, so the text above is not runnable as is.
        "command_redacted": command != raw_command,
        "persist_on_release": getattr(proc, "persist_on_release", False) is True,
        "last_output_line": _last_line(_redact_output(_strip_ansi(tail), raw_command)),
        "can_stop": running,
        "can_pause": pausable and status == "running",
        "can_resume": pausable and status == "paused",
    }


def _unsupported(extra: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    payload = {
        "bridge": {"version": PROCESSES_API_VERSION},
        "supported": False,
        "reason": "process_registry_unavailable",
        "message": "This Hermes version does not expose its background process registry.",
    }
    payload.update(extra or {})
    return payload


def _find(registry: Any, scope: ProfileScope, process_id: str) -> Any:
    """The process with exactly this id when the calling profile owns it, else None."""
    get = getattr(registry, "get", None)
    if not callable(get):
        return None
    try:
        proc = get(process_id)
    except Exception:
        logger.debug("iris-gateway-bridge: process lookup failed", exc_info=True)
        return None
    # The registry also resolves unique prefixes; a control call must name the process in full.
    if proc is None or str(getattr(proc, "id", "") or "") != process_id or not scope.owns(proc):
        return None
    return proc


def _process_id(params: dict[str, Any]) -> str:
    raw = params.get("id")
    if raw is None:
        raw = params.get("process_id")
    value = raw.strip() if isinstance(raw, str) else ""
    if not value:
        raise ValueError("Expected 'id'.")
    return value


def _bounded_int(value: Any, default: int, lowest: int, highest: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return default
    return max(lowest, min(highest, value))


# ── List ──────────────────────────────────────────────────────────────────────────────────────


def list_processes(
    params: dict[str, Any],
    *,
    registry: Any = None,
    scope: Optional[ProfileScope] = None,
    psutil: Any = None,
    now: Optional[float] = None,
) -> dict[str, Any]:
    """Running processes first (newest first), then exited ones (most recently exited first).

    ``session_id`` narrows the list to one conversation; ``include_exited: false`` leaves out
    finished processes (Hermes keeps those for about half an hour).
    """
    if registry is None:
        return _unsupported({"processes": []})
    scope = scope if scope is not None else current_scope()
    include_exited = params.get("include_exited") is not False
    wanted = params.get("session_id")
    wanted_id = wanted.strip() if isinstance(wanted, str) and wanted.strip() else None
    now = time.time() if now is None else now

    try:
        entries = list(registry.list_sessions())
    except Exception as exc:
        logger.warning("iris-gateway-bridge: process registry listing failed: %s", exc)
        return _unsupported({"processes": [], "reason": "process_registry_failed", "message": str(exc)})

    candidates: list[tuple[Any, list[str]]] = []
    for entry in entries:
        proc_id = entry.get("session_id") if isinstance(entry, dict) else None
        if not isinstance(proc_id, str) or not proc_id:
            continue
        try:
            proc = registry.get(proc_id)
        except Exception:
            proc = None
        if proc is None:
            continue
        if not include_exited and getattr(proc, "exited", False):
            continue
        candidates.append((proc, _session_ids(proc)))

    owned: list[Any] = []
    if candidates:
        with scope:
            if wanted_id is not None:
                wanted_ids = scope.lineage(wanted_id)
                candidates = [(proc, sids) for proc, sids in candidates if wanted_ids.intersection(sids)]
            if candidates:
                scope.prefetch(sids for _, sids in candidates)
                owned = [proc for proc, _ in candidates if scope.owns(proc)]

    processes: list[dict[str, Any]] = []
    for proc in owned:
        item = describe(registry, proc, psutil=psutil, now=now)
        if not include_exited and item["status"] in ("exited", "killed"):
            continue
        processes.append(item)

    def order(item: dict[str, Any]) -> tuple:
        finished = item["status"] in ("exited", "killed")
        moment = (item["exited_at"] if finished else item["started_at"]) or 0.0
        return (finished, -moment, item["id"])

    processes.sort(key=order)
    return {
        "bridge": {"version": PROCESSES_API_VERSION},
        "supported": True,
        "capabilities": {"stop": True, "pause": psutil is not None, "log": True},
        "processes": processes[:MAX_LISTED],
        "truncated": len(processes) > MAX_LISTED,
    }


# ── Log ───────────────────────────────────────────────────────────────────────────────────────


def _cap_bytes(text: str, limit: int) -> tuple[str, bool]:
    data = text.encode("utf-8", errors="replace")
    if len(data) <= limit:
        return text, False
    return data[-limit:].decode("utf-8", errors="ignore"), True


def read_log(
    params: dict[str, Any],
    *,
    registry: Any = None,
    scope: Optional[ProfileScope] = None,
    psutil: Any = None,
) -> dict[str, Any]:
    """A bounded piece of a process's combined stdout/stderr.

    Without ``since`` it is the tail: the last ``tail_lines`` lines, at most ``max_bytes``. With
    ``since`` (the ``cursor`` of an earlier answer) it is only the output written after that
    point, or the tail again with ``reset: true`` when that point has left Hermes's rolling
    buffer. Text is ANSI-stripped and passed through Hermes's secret redaction.
    """
    process_id = _process_id(params)
    if registry is None:
        return _unsupported({"id": process_id, "output": ""})
    scope = scope if scope is not None else current_scope()
    proc = _find(registry, scope, process_id)
    if proc is None:
        return _not_found(process_id, {"output": ""})

    tail_lines = _bounded_int(params.get("tail_lines"), DEFAULT_TAIL_LINES, 1, MAX_TAIL_LINES)
    max_bytes = _bounded_int(params.get("max_bytes"), DEFAULT_LOG_BYTES, 1024, MAX_LOG_BYTES)
    since = params.get("since")
    since = since if isinstance(since, int) and not isinstance(since, bool) and since >= 0 else None

    with _lock_of(proc):
        buffer = str(getattr(proc, "output_buffer", "") or "")
        total = getattr(proc, "total_output_chars", None)
    # Older registries do not count what they ingested; the buffer length is the best cursor.
    cursor = total if isinstance(total, int) and total >= len(buffer) else len(buffer)
    buffer_start = cursor - len(buffer)

    reset = False
    if since is not None and buffer_start <= since <= cursor:
        raw, truncated = buffer[since - buffer_start:], False
    else:
        reset = since is not None
        lines = buffer.splitlines(keepends=True)
        raw, truncated = "".join(lines[-tail_lines:]), len(lines) > tail_lines or buffer_start > 0

    raw_command = str(getattr(proc, "command", "") or "")
    output, byte_capped = _cap_bytes(_redact_output(_strip_ansi(raw), raw_command), max_bytes)
    return {
        "bridge": {"version": PROCESSES_API_VERSION},
        "supported": True,
        "found": True,
        "id": process_id,
        "status": _status(proc),
        "exit_code": getattr(proc, "exit_code", None) if getattr(proc, "exited", False) else None,
        "output": output,
        "cursor": cursor,
        "reset": reset,
        "truncated": truncated or byte_capped,
        "process": describe(registry, proc, psutil=psutil),
    }


def _not_found(process_id: str, extra: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    payload = {
        "bridge": {"version": PROCESSES_API_VERSION},
        "supported": True,
        "found": False,
        "ok": False,
        "id": process_id,
        "status": "not_found",
        "code": "not_found",
        "message": "No such background process. It may have exited and been forgotten by the gateway.",
        "process": None,
    }
    payload.update(extra or {})
    return payload


# ── Control ───────────────────────────────────────────────────────────────────────────────────


def _tree(psutil: Any, pid: int) -> list[Any]:
    """The process and its descendants, root first."""
    root = psutil.Process(pid)
    try:
        children = list(root.children(recursive=True))
    except Exception:
        children = []
    return [root, *children]


def _suspend_tree(psutil: Any, pid: int) -> None:
    """Root first, so it cannot start new children while the rest is suspended. The root must
    suspend; a child that vanished meanwhile is not an error."""
    root, *children = _tree(psutil, pid)
    root.suspend()
    for child in children:
        try:
            child.suspend()
        except Exception:
            logger.debug("iris-gateway-bridge: could not suspend a child process", exc_info=True)


def _resume_tree(psutil: Any, pid: int) -> None:
    """Children first, so the root never wakes up to suspended children."""
    root, *children = _tree(psutil, pid)
    for child in reversed(children):
        try:
            child.resume()
        except Exception:
            logger.debug("iris-gateway-bridge: could not resume a child process", exc_info=True)
    root.resume()


def _answer(registry: Any, proc: Any, psutil: Any, action: str, *, ok: bool, code: str, message: str = "") -> dict[str, Any]:
    item = describe(registry, proc, psutil=psutil)
    return {
        "bridge": {"version": PROCESSES_API_VERSION},
        "supported": True,
        "found": True,
        "ok": ok,
        "id": item["id"],
        "action": action,
        "status": item["status"],
        "code": code,
        "message": message,
        "process": item,
    }


def _stop(registry: Any, proc: Any, psutil: Any) -> dict[str, Any]:
    process_id = str(proc.id)
    kill = getattr(registry, "kill_process", None)
    if not callable(kill):
        return _answer(registry, proc, psutil, "stop", ok=False, code="unsupported",
                       message="This Hermes version cannot stop background processes.")
    if _is_paused(proc) and psutil is not None and not _pid_is_ours(registry, proc, psutil):
        # The process ended behind Hermes's back and its PID may belong to something else now:
        # nothing is left to wake, and nothing is signalled here.
        with _paused_lock:
            _paused.pop(process_id, None)
    elif _is_paused(proc) and psutil is not None:
        # A suspended process cannot act on a terminate request; wake it so it can shut down in order.
        try:
            _resume_tree(psutil, proc.pid)
        except Exception:
            logger.debug("iris-gateway-bridge: resume before stop failed", exc_info=True)
        else:
            # It runs again from here on, whatever the stop below answers.
            with _paused_lock:
                _paused.pop(process_id, None)
    try:
        try:
            # consume_output=False keeps the agent's completion notice, so it learns of the stop.
            result = kill(process_id, source=KILL_SOURCE, consume_output=False)
        except TypeError:
            result = kill(process_id)
    except Exception as exc:
        return _answer(registry, proc, psutil, "stop", ok=False, code="stop_failed", message=str(exc))

    outcome = str(result.get("status") or "") if isinstance(result, dict) else ""
    if outcome in ("killed", "already_exited", "not_found"):
        with _paused_lock:
            _paused.pop(process_id, None)
    detail = str(result.get("error") or "") if isinstance(result, dict) else ""
    try:
        refreshed = registry.get(process_id)
    except Exception:
        refreshed = None
    target = refreshed if refreshed is not None and str(getattr(refreshed, "id", "")) == process_id else proc
    if outcome == "killed":
        return _answer(registry, target, psutil, "stop", ok=True, code="stopped")
    if outcome == "already_exited":
        return _answer(registry, target, psutil, "stop", ok=True, code="already_exited",
                       message="The process had already exited.")
    if outcome == "not_found":
        return _not_found(process_id, {"action": "stop"})
    return _answer(registry, target, psutil, "stop", ok=False, code="stop_failed",
                   message=detail or "The gateway could not stop the process.")


def _pause_or_resume(registry: Any, proc: Any, psutil: Any, action: str) -> dict[str, Any]:
    process_id = str(proc.id)
    if psutil is None:
        return _answer(registry, proc, psutil, action, ok=False, code="unsupported",
                       message="Pausing is not available on this gateway.")
    paused = _is_paused(proc)
    if action == "pause" and paused:
        return _answer(registry, proc, psutil, action, ok=True, code="already_paused")
    if action == "resume" and not paused:
        return _answer(registry, proc, psutil, action, ok=True, code="not_paused")
    if not _pausable(registry, proc, psutil):
        return _answer(registry, proc, psutil, action, ok=False, code="unsupported",
                       message="This process cannot be paused: the gateway holds no host process for it.")
    try:
        if action == "pause":
            _suspend_tree(psutil, proc.pid)
            with _paused_lock:
                _paused[process_id] = proc.pid
        else:
            _resume_tree(psutil, proc.pid)
            with _paused_lock:
                _paused.pop(process_id, None)
    except Exception as exc:
        return _answer(registry, proc, psutil, action, ok=False, code=f"{action}_failed", message=str(exc))
    return _answer(registry, proc, psutil, action, ok=True, code="paused" if action == "pause" else "resumed")


def control(
    params: dict[str, Any],
    *,
    registry: Any = None,
    scope: Optional[ProfileScope] = None,
    psutil: Any = None,
) -> dict[str, Any]:
    """Stop, pause or resume one process. Always answers with the process's status afterwards.

    ``ok`` says whether the process is now in the state the action asks for; ``code`` says how
    (``stopped``, ``already_exited``, ``paused``, ``already_paused``, ``resumed``, ``not_paused``)
    or why not (``not_found``, ``unsupported``, ``stop_failed``, ``pause_failed``, ``resume_failed``).
    """
    process_id = _process_id(params)
    raw_action = params.get("action")
    action = raw_action.strip().lower() if isinstance(raw_action, str) else ""
    action = _ACTION_ALIASES.get(action, action)
    if action not in ACTIONS:
        raise ValueError("Expected 'action' to be one of: stop, pause, resume.")
    if registry is None:
        return _unsupported({"ok": False, "id": process_id, "action": action, "code": "unsupported"})
    scope = scope if scope is not None else current_scope()
    proc = _find(registry, scope, process_id)
    if proc is None:
        return _not_found(process_id, {"action": action})
    if getattr(proc, "exited", False):
        with _paused_lock:
            _paused.pop(process_id, None)
        if action == "stop":
            return _answer(registry, proc, psutil, action, ok=True, code="already_exited",
                           message="The process had already exited.")
        return _answer(registry, proc, psutil, action, ok=False, code="already_exited",
                       message="The process has already exited.")
    if action == "stop":
        return _stop(registry, proc, psutil)
    return _pause_or_resume(registry, proc, psutil, action)


# ── Entry points for the RPC layer ────────────────────────────────────────────────────────────


def _call(fn: Callable[..., dict[str, Any]], params: dict[str, Any], live_session_ids: Iterable[str]) -> dict[str, Any]:
    registry = load_registry()
    if registry is None:
        return fn(params, registry=None)
    return fn(params, registry=registry, scope=current_scope(live_session_ids), psutil=load_psutil())


def rpc_list(params: dict[str, Any], live_session_ids: Iterable[str] = ()) -> dict[str, Any]:
    return _call(list_processes, params, live_session_ids)


def rpc_log(params: dict[str, Any], live_session_ids: Iterable[str] = ()) -> dict[str, Any]:
    return _call(read_log, params, live_session_ids)


def rpc_control(params: dict[str, Any], live_session_ids: Iterable[str] = ()) -> dict[str, Any]:
    return _call(control, params, live_session_ids)
