"""Optional read-only single-query change-history backfill for Iris.

Route (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET /api/iris/sessions/{session_id}/change-messages``

When the Changes tab ("This session") or Environment tab ("Changed in this chat") opens on a
session with more than 200 messages, Iris otherwise walks up to 19 older
``GET /api/sessions/{id}/messages?limit=200&before_cursor=...`` pages sequentially, transferring
megabytes of prose, reasoning, and unrelated tool outputs only to discard them after extracting
file mutations and git commit markers.

This route performs a single read-only display-transcript scan via Hermes's canonical
``get_messages_page`` (preserving compaction deduplication, compression lineage, and
``before_cursor`` semantics) and compacts the rows down to only the minimal mutating tool calls,
git-relevant shell calls, and matching tool results that Iris's ``sessionChanges.ts`` parser
consumes. Keeping all file/commit extraction in TypeScript guarantees exact parity with the
paged fallback.
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import re
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from .running_sessions import _error

logger = logging.getLogger(__name__)

CHANGE_MESSAGES_API_VERSION = 1
ROUTE_PATH = "/api/iris/sessions/{session_id}/change-messages"
MAX_SESSION_ID_CHARS = 512
DEFAULT_SCAN_LIMIT = 3_800
MAX_SCAN_LIMIT = 10_000
# Safely under Iris's MAX_MESSAGES_BYTES (64 MiB); larger responses fall back to paged reads.
MAX_RESPONSE_BYTES = 16 * 1024 * 1024
MAX_PREVIEW_LINE_CHARS = 4_096

# Mirrors src/lib/sessionChanges.ts tool classification and argument keys.
_CREATE_TOOLS = frozenset({
    "write_file",
    "create_file",
    "write_to_file",
    "save_file",
    "create_or_update_file",
    "overwrite_file",
})
_EDIT_TOOLS = frozenset({
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
    "str_replace",
    "str_replace_editor",
    "insert_text",
    "update_file",
    "modify_file",
    "append_file",
})
_DELETE_TOOLS = frozenset({"delete_file", "remove_file", "unlink_file", "rm_file"})
_MOVE_TOOLS = frozenset({"move_file", "rename_file"})
_PATCH_TOOLS = frozenset({"patch", "apply_patch", "apply_diff"})
_MUTATING_TOOLS = _CREATE_TOOLS | _EDIT_TOOLS | _DELETE_TOOLS | _MOVE_TOOLS | _PATCH_TOOLS
_SHELL_TOOLS = frozenset({
    "terminal",
    "bash",
    "shell",
    "run_command",
    "execute_command",
    "run_terminal_cmd",
    "powershell",
})

_SINGLE_PATH_KEYS: tuple[str, ...] = (
    "path",
    "file_path",
    "target_file",
    "filepath",
    "filename",
    "file",
    "target_path",
    "TargetFile",
    "Path",
    "AbsolutePath",
)
_ALL_PATH_KEYS: tuple[str, ...] = _SINGLE_PATH_KEYS + (
    "new_path",
    "destination",
    "dest",
    "dst",
    "to",
    "target",
    "new_file_path",
    "dest_path",
    "old_path",
    "source",
    "src",
    "from",
    "source_path",
    "old_file_path",
    "command",
    "mode",
)
_PATCH_TEXT_KEYS: tuple[str, ...] = (
    "patch",
    "diff",
    "input",
    "content",
    "patch_text",
    "unified_diff",
)
_SHELL_KEYS: tuple[str, ...] = ("command", "cmd", "CommandLine", "workdir", "cwd", "Cwd")
_ERROR_KEYS: tuple[str, ...] = ("exit_code", "success", "error", "message", "ok", "status")
_SHELL_OUTPUT_KEYS: tuple[str, ...] = ("output", "stdout", "result", "content")
_HARMLESS_OR_CHDIR = frozenset({
    "echo",
    "pwd",
    "ls",
    "cat",
    "head",
    "tail",
    "true",
    "cd",
    "pushd",
    "popd",
    "set-location",
})

# Mirrors src/lib/sessionCommits.ts git status/commit summary lines and state-changing git verbs.
_GIT_OUTPUT_LINE_RE = re.compile(
    r"^(?:"
    r"\[[^\]\n]+ [0-9a-f]{7,64}\] |"
    r"\s*\d+ files? changed\b|"
    r" (?:create|delete) mode \d+ |"
    r" rename .+ \(\d+%\)$|"
    r"\s+(?:modified|new file|deleted|renamed):\s+|"
    r" ?[MADRC]{1,2} +\S"
    r")"
)
_GIT_STATE_CMD_RE = re.compile(
    r"\bgit(?:\.exe)?\b.*\b(?:"
    r"status|add|stage|commit|checkout|switch|restore|reset|stash|clean|"
    r"rm|mv|apply|merge|rebase|pull|revert|cherry-pick"
    r")\b",
    re.IGNORECASE | re.DOTALL,
)
_GIT_RESET_STATUS_RE = re.compile(
    r"\b(?:commit|checkout|switch|restore|reset|stash|clean|rm|mv|apply|merge|rebase|pull|revert|cherry-pick)\b",
    re.IGNORECASE,
)
_FIRST_TOKEN_RE = re.compile(r"^\s*([A-Za-z0-9_./\\-]+)")


def _authenticated(adapter: Any, request: Any) -> Any:
    check = getattr(adapter, "_check_auth", None)
    expected = getattr(adapter, "_expected_api_key", None)
    if not callable(check) or not callable(expected) or not expected():
        return _error("Gateway bearer authentication is required.", 503, "auth_unavailable")
    return check(request)


def _valid_session_id(session_id: Any) -> bool:
    if not isinstance(session_id, str) or not session_id or len(session_id) > MAX_SESSION_ID_CHARS:
        return False
    if session_id in (".", ".."):
        return False
    if any(ch in "/\\?#%" or ord(ch) < 32 or ord(ch) == 127 for ch in session_id):
        return False
    return True


def _json_bytes_response(encoded: bytes, status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.Response(body=encoded, status=status, content_type="application/json", charset="utf-8")
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(status=status, body=encoded, text=encoded.decode("utf-8"))


def _to_thread_runner(adapter: Any) -> Any:
    try:
        from gateway.platforms.api_server_drain import drain_gate

        gate = drain_gate(adapter)
        if gate is not None and callable(getattr(gate, "to_thread", None)):
            return gate.to_thread
    except Exception:
        pass
    return asyncio.to_thread


def _load_transcript_paging() -> tuple[Any, Any, Any] | None:
    try:
        from persistence.conversation.messages import TranscriptCursor, TranscriptView
        from persistence.sqlite.conversation._store.transcript_paging import get_messages_page

        return get_messages_page, TranscriptView, TranscriptCursor
    except ImportError:
        return None


def _base_tool_name(raw_name: Any) -> str:
    if not isinstance(raw_name, str):
        return ""
    lower = raw_name.strip().lower()
    if not lower:
        return ""
    if "__" in lower:
        parts = [part for part in lower.split("__") if part]
        return parts[-1] if parts else lower
    cut = max(lower.rfind("."), lower.rfind(":"), lower.rfind("/"))
    return lower[cut + 1 :] if cut >= 0 else lower


def _parse_json_object(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not (trimmed.startswith("{") and trimmed.endswith("}")):
        return None
    try:
        parsed = json.loads(trimmed)
    except Exception:
        return None
    return parsed if isinstance(parsed, dict) else None


def _compact_patch_text(text: str) -> str:
    if len(text) <= 512:
        return text
    return "\n".join(
        line
        for line in text.splitlines()
        if line.startswith(("*** ", "--- ", "+++ ", "@@"))
    )


def _slim_path_list(items: list[Any]) -> list[Any]:
    out: list[Any] = []
    for item in items:
        if isinstance(item, str):
            out.append(item)
        elif isinstance(item, dict):
            slim = {k: item[k] for k in _SINGLE_PATH_KEYS if k in item and isinstance(item[k], str)}
            if slim:
                out.append(slim)
    return out


def _text_from_content(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, str) and part:
                parts.append(part)
            elif isinstance(part, dict):
                text = part.get("text")
                if isinstance(text, str) and text:
                    parts.append(text)
        return "\n".join(parts)
    return ""


def _definitely_clears_listed(cmd: str) -> bool:
    match = _FIRST_TOKEN_RE.match(cmd)
    if not match:
        return False
    tok = match.group(1).lower()
    if tok in _HARMLESS_OR_CHDIR or tok in ("git", "git.exe"):
        return False
    return "=" not in tok


def _compact_mutating_result(content: str, tool_base: str) -> str:
    trimmed = content.strip()
    parsed = _parse_json_object(trimmed)
    if parsed is None:
        return trimmed[:256]
    slim: dict[str, Any] = {k: parsed[k] for k in _ERROR_KEYS if k in parsed}
    for k in _ALL_PATH_KEYS:
        if k in parsed and isinstance(parsed[k], str):
            slim[k] = parsed[k]
    for lk in ("paths", "files"):
        val = parsed.get(lk)
        if isinstance(val, list):
            slim[lk] = _slim_path_list(val)
    if tool_base in _PATCH_TOOLS:
        for pk in _PATCH_TEXT_KEYS:
            val = parsed.get(pk)
            if isinstance(val, str):
                slim[pk] = _compact_patch_text(val)
    for k in ("error", "message"):
        val = slim.get(k)
        if isinstance(val, str):
            slim[k] = val.strip()[:256]
    return json.dumps(slim, separators=(",", ":"))


def _compact_git_result(content: str) -> str:
    text = content
    parsed = _parse_json_object(content)
    if parsed is not None:
        text = ""
        for k in _SHELL_OUTPUT_KEYS:
            val = parsed.get(k)
            if isinstance(val, str):
                text = val
                break
    return "\n".join(line for line in text.splitlines() if _GIT_OUTPUT_LINE_RE.match(line))


def compact_change_messages(rows: Any) -> list[dict[str, Any]]:
    """Filter and compact display transcript rows down to minimal change-relevant messages.

    Output entries use the standard ``PersistedMessage`` wire shape so Iris's
    ``extractSessionFilesFromMessages`` produces identical file-mutation and commit results
    without duplicating path/error/commit heuristics in Python.
    """
    out: list[dict[str, Any]] = []
    # Pending tool calls whose matching ``role='tool'`` row must be kept.
    needed_by_id: dict[str, tuple[str, str]] = {}
    unmatched: list[tuple[str, str]] = []
    has_pending_status = False

    for raw_row in rows:
        row = raw_row.as_wire_row() if hasattr(raw_row, "as_wire_row") else raw_row
        if not isinstance(row, dict):
            continue
        role = row.get("role")
        if role == "assistant":
            raw_calls = row.get("tool_calls")
            if isinstance(raw_calls, str):
                try:
                    raw_calls = json.loads(raw_calls)
                except Exception:
                    raw_calls = None
            if not isinstance(raw_calls, list) or not raw_calls:
                continue
            kept_calls: list[dict[str, Any]] = []
            for tc in raw_calls:
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                name = fn.get("name") if isinstance(fn.get("name"), str) else tc.get("name")
                if not isinstance(name, str) or not name:
                    continue
                base = _base_tool_name(name)
                if base not in _MUTATING_TOOLS and base not in _SHELL_TOOLS:
                    continue
                raw_cid = tc.get("id")
                cid = raw_cid if isinstance(raw_cid, str) and raw_cid else None
                raw_args = fn.get("arguments") if "arguments" in fn else tc.get("arguments")
                args_obj = _parse_json_object(raw_args)

                if base in _SHELL_TOOLS:
                    slim_shell: dict[str, str] = {}
                    cmd = ""
                    if args_obj is not None:
                        slim_shell = {
                            k: args_obj[k]
                            for k in _SHELL_KEYS
                            if k in args_obj and isinstance(args_obj[k], str)
                        }
                        cmd = (
                            slim_shell.get("command")
                            or slim_shell.get("cmd")
                            or slim_shell.get("CommandLine")
                            or ""
                        )
                    if not cmd.strip():
                        continue
                    if _GIT_STATE_CMD_RE.search(cmd):
                        is_status = bool(re.search(r"\bstatus\b", cmd, re.IGNORECASE))
                        is_commit = bool(re.search(r"\bcommit\b", cmd, re.IGNORECASE))
                        if is_status:
                            has_pending_status = True
                        elif _GIT_RESET_STATUS_RE.search(cmd):
                            has_pending_status = False
                        kept_calls.append({
                            "id": cid,
                            "function": {
                                "name": name,
                                "arguments": json.dumps(slim_shell, separators=(",", ":")),
                            },
                        })
                        if is_status or is_commit:
                            if cid:
                                needed_by_id[cid] = ("git", base)
                            else:
                                unmatched.append((base, "git"))
                    elif has_pending_status:
                        if _definitely_clears_listed(cmd):
                            has_pending_status = False
                            barrier_args = '{"command":"run"}'
                        else:
                            barrier_args = json.dumps(
                                slim_shell if len(cmd) <= 512 else {"command": "run"},
                                separators=(",", ":"),
                            )
                        kept_calls.append({
                            "id": cid,
                            "function": {"name": name, "arguments": barrier_args},
                        })
                    continue

                # File-mutating tool call.
                if args_obj is not None:
                    slim_args: dict[str, Any] = {k: args_obj[k] for k in _ALL_PATH_KEYS if k in args_obj}
                    for lk in ("paths", "files"):
                        val = args_obj.get(lk)
                        if isinstance(val, list):
                            slim_args[lk] = _slim_path_list(val)
                    if base in _PATCH_TOOLS:
                        for pk in _PATCH_TEXT_KEYS:
                            val = args_obj.get(pk)
                            if isinstance(val, str):
                                slim_args[pk] = _compact_patch_text(val)
                    new_args: Any = json.dumps(slim_args, separators=(",", ":"))
                elif isinstance(raw_args, str):
                    if base in _PATCH_TOOLS:
                        new_args = _compact_patch_text(raw_args)
                    else:
                        first_line = raw_args.splitlines()[0] if raw_args else ""
                        new_args = first_line[:MAX_PREVIEW_LINE_CHARS]
                else:
                    new_args = raw_args
                kept_calls.append({
                    "id": cid,
                    "function": {"name": name, "arguments": new_args},
                })
                if cid:
                    needed_by_id[cid] = ("mut", base)
                else:
                    unmatched.append((base, "mut"))

            if kept_calls:
                out.append({
                    "role": "assistant",
                    "content": "",
                    "tool_calls": kept_calls,
                })
            continue

        if role == "tool":
            raw_cid = row.get("tool_call_id")
            cid = raw_cid if isinstance(raw_cid, str) and raw_cid else None
            matched = needed_by_id.pop(cid, None) if cid else None
            if matched is None and unmatched:
                tb = _base_tool_name(row.get("tool_name") or "")
                for idx, (ub, ukind) in enumerate(unmatched):
                    if not tb or ub == tb:
                        matched = (ukind, ub)
                        unmatched.pop(idx)
                        break
            if matched is None:
                continue
            kind, tool_base = matched
            text = _text_from_content(row.get("content"))
            compacted = _compact_git_result(text) if kind == "git" else _compact_mutating_result(text, tool_base)
            entry: dict[str, Any] = {
                "role": "tool",
                "content": compacted,
            }
            if cid:
                entry["tool_call_id"] = cid
            tool_name = row.get("tool_name")
            if isinstance(tool_name, str) and tool_name:
                entry["tool_name"] = tool_name
            out.append(entry)

    return out


def _build_payload(
    resolved_id: str,
    rows: Any,
    *,
    limit: int,
    has_more: bool,
    next_cursor: Any,
) -> dict[str, Any]:
    compacted = compact_change_messages(rows)
    if isinstance(next_cursor, str):
        encoded_cursor: str | None = next_cursor or None
    elif next_cursor is not None and callable(getattr(next_cursor, "encode", None)):
        raw_encoded = next_cursor.encode()
        encoded_cursor = (
            raw_encoded.decode("utf-8")
            if isinstance(raw_encoded, bytes)
            else (raw_encoded if isinstance(raw_encoded, str) and raw_encoded else None)
        )
    else:
        encoded_cursor = None
    return {
        "bridge": {"version": CHANGE_MESSAGES_API_VERSION},
        "object": "list",
        "session_id": resolved_id,
        "data": compacted,
        "pagination": {
            "limit": limit,
            "scanned": len(rows),
            "returned": len(compacted),
            "has_more": bool(has_more),
            "next_cursor": encoded_cursor if has_more else None,
        },
    }


def _encode_payload(
    payload: dict[str, Any],
    *,
    max_bytes: int,
) -> tuple[bytes | None, str | None]:
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    if len(encoded) > max_bytes:
        return None, f"Change messages exceed single-request limit of {max_bytes} bytes."
    return encoded, None


def _read_and_encode_from_holder(
    holder: Any,
    resolved_id: str,
    get_messages_page_fn: Any,
    display_view: Any,
    *,
    limit: int,
    before_cursor: Any,
    max_bytes: int,
) -> tuple[bytes | None, str | None]:
    rows, has_more, next_cursor = get_messages_page_fn(
        holder,
        resolved_id,
        view=display_view,
        limit=limit,
        offset=0,
        latest=True,
        before_cursor=before_cursor,
        include_ancestors=True,
        with_pagination=True,
    )
    payload = _build_payload(
        resolved_id,
        rows,
        limit=limit,
        has_more=has_more,
        next_cursor=next_cursor,
    )
    return _encode_payload(payload, max_bytes=max_bytes)


def read_change_messages_for_db(
    db_path: Path,
    session_id: str,
    *,
    before_cursor: str | None = None,
    limit: int = DEFAULT_SCAN_LIMIT,
) -> dict[str, Any]:
    """Read compacted change messages directly from a profile's SQLite ``state.db`` (read-only).

    Used by ``plugin_rpc.py`` for native WebSocket hosts.
    """
    if not _valid_session_id(session_id):
        raise ValueError("Invalid session id.")
    if type(limit) is not int or limit < 0:
        raise ValueError("limit must be a non-negative integer")
    clamped_limit = min(limit, MAX_SCAN_LIMIT)
    paging = _load_transcript_paging()
    if paging is None:
        raise RuntimeError("Hermes transcript paging is unavailable.")
    get_messages_page_fn, transcript_view, cursor_cls = paging
    parsed_cursor = None
    if before_cursor is not None and before_cursor.strip():
        parsed_cursor = cursor_cls.decode(before_cursor.strip())

    from persistence.sqlite._holder import StoreHolder
    from persistence.sqlite.conversation._store.messages import resolve_resume_session_id

    if not db_path.exists():
        raise LookupError(f"Session not found: {session_id}")
    holder = StoreHolder(Path(db_path), read_only=True)
    try:
        exists = holder._read_one("SELECT 1 FROM sessions WHERE id = ?", (session_id,))
        if exists is None:
            raise LookupError(f"Session not found: {session_id}")
        resolved_id = resolve_resume_session_id(holder, session_id) or session_id
        rows, has_more, next_cursor = get_messages_page_fn(
            holder,
            resolved_id,
            view=transcript_view.DISPLAY,
            limit=clamped_limit,
            offset=0,
            latest=True,
            before_cursor=parsed_cursor,
            include_ancestors=True,
            with_pagination=True,
        )
        return _build_payload(
            resolved_id,
            rows,
            limit=clamped_limit,
            has_more=has_more,
            next_cursor=next_cursor,
        )
    finally:
        holder.close()


async def _resolve_store(adapter: Any) -> Any:
    ensure = getattr(adapter, "_ensure_store_async", None)
    if not callable(ensure):
        return None
    base = await ensure()
    beside = getattr(adapter, "_store_beside", None)
    return beside(base) if callable(beside) else base


def _parse_limit(raw_limit: Any) -> tuple[int | None, Any]:
    if raw_limit is None or raw_limit == "":
        return DEFAULT_SCAN_LIMIT, None
    try:
        parsed = int(raw_limit)
    except (TypeError, ValueError):
        return None, _error("limit must be a non-negative integer", 400, "invalid_pagination")
    if parsed < 0:
        return None, _error("limit must be a non-negative integer", 400, "invalid_pagination")
    return min(parsed, MAX_SCAN_LIMIT), None


async def handle_change_messages(
    adapter: Any,
    request: Any,
    *,
    max_bytes: int = MAX_RESPONSE_BYTES,
) -> Any:
    if (denied := _authenticated(adapter, request)) is not None:
        return denied

    session_id = request.match_info.get("session_id", "")
    if not _valid_session_id(session_id):
        return _error("Invalid session id.", 400, "invalid_session_id")

    query = getattr(request, "query", None) or {}
    limit, limit_err = _parse_limit(query.get("limit"))
    if limit_err is not None or limit is None:
        return limit_err

    raw_cursor = query.get("before_cursor")
    cursor_text = raw_cursor.strip() if isinstance(raw_cursor, str) and raw_cursor.strip() else None

    try:
        store = await _resolve_store(adapter)
    except Exception:
        logger.warning("iris-gateway-bridge: session store unavailable during change-messages", exc_info=True)
        return _error("Session store unavailable.", 503, "store_unavailable")
    if store is None:
        return _error("Session store unavailable.", 503, "store_unavailable")

    try:
        session = await store.aio.sessions.get(session_id)
    except Exception:
        logger.warning("iris-gateway-bridge: session lookup failed during change-messages", exc_info=True)
        return _error("Change messages unavailable.", 503, "change_messages_unavailable")
    if session is None:
        return _error(f"Session not found: {session_id}", 404, "session_not_found")

    lineage = getattr(store.aio, "lineage", None)
    resolve_target = getattr(lineage, "resolve_resume_target", None)
    resolved_id = await resolve_target(session_id) if callable(resolve_target) else session_id

    messages_repo = getattr(store, "messages", None)
    inner_store = getattr(messages_repo, "_store", None)
    holder_fn = getattr(inner_store, "holder", None)
    paging = _load_transcript_paging() if callable(holder_fn) else None

    parsed_cursor: Any = cursor_text
    if cursor_text is not None and paging is not None:
        try:
            parsed_cursor = paging[2].decode(cursor_text)
        except ValueError as exc:
            return _error(str(exc), 400, "invalid_pagination")

    try:
        if callable(holder_fn) and paging is not None:
            get_messages_page_fn, transcript_view, _ = paging
            holder = holder_fn()
            to_thread = _to_thread_runner(adapter)
            encoded, too_large = await to_thread(
                _read_and_encode_from_holder,
                holder,
                resolved_id,
                get_messages_page_fn,
                transcript_view.DISPLAY,
                limit=limit,
                before_cursor=parsed_cursor,
                max_bytes=max_bytes,
            )
        else:
            try:
                from persistence.conversation.messages import TranscriptCursor, TranscriptRead, TranscriptView

                if cursor_text is not None:
                    try:
                        parsed_cursor = TranscriptCursor.decode(cursor_text)
                    except ValueError as exc:
                        return _error(str(exc), 400, "invalid_pagination")
                read_req: Any = TranscriptRead(
                    view=TranscriptView.DISPLAY,
                    limit=limit,
                    offset=0,
                    latest=True,
                    before_cursor=parsed_cursor,
                    include_lineage=True,
                )
            except ImportError:
                read_req = SimpleNamespace(
                    view="display",
                    limit=limit,
                    offset=0,
                    latest=True,
                    before_cursor=parsed_cursor,
                    include_lineage=True,
                )
            page = await store.aio.messages.read_transcript_page(resolved_id, read_req)
            rows = getattr(page, "rows", page)
            has_more = bool(getattr(page, "has_more", False))
            next_cursor = getattr(page, "next_cursor", None)
            payload = _build_payload(
                resolved_id,
                rows,
                limit=limit,
                has_more=has_more,
                next_cursor=next_cursor,
            )
            encoded, too_large = _encode_payload(payload, max_bytes=max_bytes)
    except ValueError as exc:
        return _error(str(exc), 400, "invalid_pagination")
    except Exception:
        logger.warning("iris-gateway-bridge: change-messages failed for %s", session_id, exc_info=True)
        return _error("Change messages failed.", 500, "change_messages_failed")

    if too_large is not None or encoded is None:
        return _error(too_large or "Change messages exceed single-request limit.", 413, "change_messages_too_large")
    return _json_bytes_response(encoded, status=200)


def install(adapter_cls: Any) -> bool:
    """Mount ``GET /api/iris/sessions/{session_id}/change-messages`` idempotently on ``adapter_cls``."""
    if adapter_cls is None:
        return False
    table = adapter_cls.__dict__.get("_http_route_table")
    if not callable(table):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; change-messages skipped")
        return False
    if getattr(table, "_iris_session_changes_patched", False):
        return True

    @functools.wraps(table)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(table(self, *args, **kwargs))
        if not any(len(row) >= 2 and (row[0], row[1]) == ("GET", ROUTE_PATH) for row in routes):
            async def _route(request: Any, __adapter: Any = self) -> Any:
                return await handle_change_messages(__adapter, request)

            _route.__name__ = "iris_handle_session_change_messages"
            routes.append(("GET", ROUTE_PATH, _route))
        return routes

    _wrapped_route_table._iris_session_changes_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
