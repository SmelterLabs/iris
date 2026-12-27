"""Optional, revision-checked transcript forks for the routed Hermes SQLite store."""

from __future__ import annotations

import functools
import hashlib
import json
import logging
import re
import time

from .running_sessions import _error, _json

logger = logging.getLogger(__name__)
ROUTE = "/api/iris/sessions/{session_id}/fork-through"
HEADER = "X-Iris-Fork-Revision"
STALE = "This transcript changed. Reload the transcript and choose the message again."
BUSY = "Wait for the active turn to finish, then reload the transcript."
UNAVAILABLE = "Fork from here needs a compatible Iris gateway bridge and session store. Use /fork for the entire chat."
INCOMPLETE = "This point would leave an incomplete tool exchange. Choose another message."


class Refused(Exception):
    pass


def _revision(scope, sid, count, last, revision):
    # The gateway's conversation_revision fingerprint, bound to this profile and session.
    raw = json.dumps([scope.hermes_home_key, sid, count, last, revision])
    return hashlib.sha256(raw.encode()).hexdigest()


def _authenticated(adapter, request):
    check = getattr(adapter, "_check_auth", None)
    expected = getattr(adapter, "_expected_api_key", None)
    if not callable(check) or not callable(expected) or not expected():
        return _error("Gateway bearer authentication is required.", 503, "auth_unavailable")
    return check(request)


async def _page_revision(adapter, request):
    if request.headers.get(HEADER) != "1" or _authenticated(adapter, request) is not None:
        return None
    sid = request.match_info["session_id"]
    store = adapter._store_beside(await adapter._ensure_store_async())
    if not store or store.read_only or not callable(getattr(store.messages._store, "holder", None)):
        return None
    rev = await store.aio.messages.conversation_revision(sid, include_lineage=True)
    if tuple(rev.lineage_ids) != (sid,):
        return "lineage"
    return _revision(store.scope, sid, rev.active_count, rev.max_active_id, rev.transcript_revision)


def _prefix(conn, sid, through, decode):
    """Read all active ids up to the physical row, independent of the UI page size."""
    boundary = conn.execute(
        "SELECT id, session_id, active, role, display_kind, tool_calls, content FROM messages WHERE id = ?",
        (through,),
    ).fetchone()
    if boundary is None or boundary["session_id"] != sid or boundary["active"] != 1:
        raise Refused(STALE)
    boundary_role = boundary["role"]
    raw_boundary_calls = boundary["tool_calls"]
    boundary_calls = (json.loads(raw_boundary_calls) or []) if raw_boundary_calls else []
    if not isinstance(boundary_calls, list) or (boundary_calls and boundary_role != "assistant"):
        raise Refused(INCOMPLETE)
    if boundary_role not in ("user", "assistant") or boundary["display_kind"] in (
        "hidden", "failed_turn", "model_switch", "async_delegation_complete", "process_complete",
    ):
        raise Refused(STALE)
    content = decode(boundary["content"])
    parts = content if isinstance(content, list) else [content]
    if not any(
        (isinstance(p, str) and p.strip()) or
        (isinstance(p, dict) and (p.get("text") or p.get("image_url"))) for p in parts
    ):
        raise Refused(STALE)

    # Prefer idx_messages_session_active (session_id, active, ...) when present so compacted
    # sessions do not scan inactive rows via idx_messages_session_id, and omit late columns
    # like display_kind so SQLite never walks overflow chains on non-boundary rows.
    use_active_index = False
    for idx in conn.execute("PRAGMA index_list('messages')").fetchall():
        if idx["name"] == "idx_messages_session_active" and not idx["partial"]:
            cols = [c["name"] for c in conn.execute("PRAGMA index_info('idx_messages_session_active')").fetchall()]
            use_active_index = cols[:2] == ["session_id", "active"]
            break
    index_hint = " INDEXED BY idx_messages_session_active" if use_active_index else ""

    ids = []
    pending = set()
    tools = 0
    for row in conn.execute(
        f"SELECT id, role, tool_call_id, tool_calls FROM messages{index_hint} "
        "WHERE session_id=? AND active=1 AND id<=? ORDER BY id",
        (sid, through),
    ):
        ids.append(row["id"])
        if row["id"] == through:
            if pending:
                raise Refused(INCOMPLETE)
            # Calls attached to a text reply follow its bubble. Do not copy their
            # requests without results, or extend the cut into the next activity.
            return ids, tools, bool(boundary_calls)
        role = row["role"]
        raw_calls = row["tool_calls"]
        calls = (json.loads(raw_calls) or []) if raw_calls else []
        if not isinstance(calls, list) or (calls and role != "assistant"):
            raise Refused(INCOMPLETE)
        if role == "tool":
            if row["tool_call_id"] not in pending:
                raise Refused(INCOMPLETE)
            pending.remove(row["tool_call_id"])
        elif calls:
            for call in calls:
                key = call.get("id") if isinstance(call, dict) else None
                if not isinstance(key, str) or not key or key in pending:
                    raise Refused(INCOMPLETE)
                pending.add(key)
                tools += 1
    raise Refused(STALE)


def _publish(conn, scope, sid, through, revision, child, *, idle, clone, decode, next_title):
    # Only return fields intended for the session API. No routing keys, provider
    # secrets, prompt, usage, outstanding work or permission state cross the wire.
    fields = """id, source, parent_session_id, started_at, model, title, cwd,
                git_branch, git_repo_root, billing_provider, message_count"""
    existing = conn.execute(f"SELECT {fields} FROM sessions WHERE id=?", (child,)).fetchone()
    if existing:
        if existing["parent_session_id"] != sid or existing["source"] != "api_server":
            raise Refused(STALE)
        return dict(existing)
    parent = conn.execute("SELECT transcript_revision, end_reason, title FROM sessions WHERE id=?", (sid,)).fetchone()
    if not parent or parent["end_reason"] == "compression":
        raise Refused(STALE)
    idle()
    count, last = conn.execute(
        "SELECT COUNT(*), COALESCE(MAX(id),0) FROM messages WHERE session_id=? AND active=1", (sid,)
    ).fetchone()
    if revision != _revision(scope, sid, count, last, parent["transcript_revision"]):
        raise Refused(STALE)
    ids, tools, cut_calls = _prefix(conn, sid, through, decode)
    conn.execute(
        """INSERT INTO sessions
           (id, source, created_source, parent_session_id, started_at, title, title_source,
            model, system_prompt, system_prompt_hash, cwd, git_branch, git_repo_root, project_id,
            profile_name, billing_provider, message_count, tool_call_count, model_config)
           SELECT ?, 'api_server', 'api_server', id, ?, ?, 'derived',
                  model, system_prompt, system_prompt_hash, cwd, git_branch, git_repo_root, project_id,
                  profile_name, billing_provider, ?, ?, ?
           FROM sessions WHERE id=?""",
        (child, time.time(), next_title(conn, parent["title"] or "Fork"), len(ids), tools,
         json.dumps({"_branched_from": sid}), sid),
    )
    for start in range(0, len(ids), 500):
        clone(ids[start:start + 500])
    copied, tail = conn.execute("SELECT COUNT(*), MAX(id) FROM messages WHERE session_id=?", (child,)).fetchone()
    if copied != len(ids):
        raise Refused(STALE)
    if cut_calls:
        conn.execute(
            """UPDATE messages SET tool_calls=NULL, tool_call_uids=NULL, finish_reason='stop',
               api_content=NULL, codex_message_items=NULL WHERE session_id=? AND id=?""", (child, tail)
        )
    conn.execute("UPDATE sessions SET model_config=? WHERE id=?",
                 (json.dumps({"_branched_from": sid, "_fork_after_row_id": tail}), child))
    return dict(conn.execute(f"SELECT {fields} FROM sessions WHERE id=?", (child,)).fetchone())


def _fork(store, sid, through, revision, request_id, running):
    # Use Hermes's writer, lease/admission guards and lossless clone primitive.
    # No fallback to a filesystem path, a default profile, or stock /fork.
    from persistence.sqlite._schema import next_title_in_lineage
    from persistence.sqlite.authority._runtime_guards import require_idle
    from persistence.sqlite.conversation._store.messages import _clone_message_rows, _decode_content

    holder = store.messages._store.holder()
    digest = hashlib.sha256(json.dumps([sid, through, revision, request_id]).encode()).hexdigest()
    child = "api_" + digest[:32]

    def write(conn):
        def idle():
            if running(sid):
                raise Refused(BUSY)
            try:
                require_idle(holder, conn, [sid])
            except Exception as exc:
                raise Refused(BUSY) from exc

        return _publish(conn, store.scope, sid, through, revision, child, idle=idle,
                        clone=lambda ids: _clone_message_rows(holder, conn, ids, session_id=child),
                        decode=_decode_content, next_title=next_title_in_lineage)

    return holder._execute_write(write)


async def handle(adapter, request):
    if (denied := _authenticated(adapter, request)) is not None:
        return denied
    sid = request.match_info["session_id"]
    body, error = await adapter._read_json_body(request)
    if error is not None:
        return error
    through = body.get("message_id")
    revision = body.get("revision")
    request_id = body.get("request_id")
    if (type(through) is not int or not 0 < through < 2**53
            or not isinstance(revision, str) or not re.fullmatch("[0-9a-f]{64}", revision)
            or not isinstance(request_id, str) or not re.fullmatch("[0-9a-f]{32}", request_id)):
        return _error("A saved message and transcript revision are required.", 400, "invalid_boundary")
    try:
        from gateway.platforms.api_server_drain import drain_gate

        store = adapter._store_beside(await adapter._ensure_store_async())
        if not store or store.read_only:
            raise Refused(UNAVAILABLE)
        if await store.aio.lineage.resolve_resume_target(sid) != sid:
            raise Refused(STALE)
        session = await drain_gate(adapter).to_thread(
            _fork, store, sid, through, revision, request_id, adapter._iris_running.is_running,
        )
        return _json({"session": session, "through_message_id": through, "revision": revision}, 201)
    except Refused as exc:
        return _error(str(exc), 409, "fork_refused")
    except Exception:
        logger.warning("Iris message fork unavailable", exc_info=True)
        return _error(UNAVAILABLE, 503, "fork_unavailable")


def install(adapter_cls):
    if adapter_cls is None or not hasattr(adapter_cls, "_iris_running"):
        return False
    table = adapter_cls.__dict__.get("_http_route_table")
    messages = adapter_cls.__dict__.get("_handle_session_messages")
    if not callable(table) or not callable(messages):
        return False
    if getattr(table, "_iris_message_forks", False):
        return True

    @functools.wraps(messages)
    async def page(self, request):
        # Capture BEFORE reading. Any concurrent write then invalidates the cut.
        try:
            revision = await _page_revision(self, request)
        except Exception:
            revision = None
        response = await messages(self, request)
        if revision and response.status == 200:
            response.headers[HEADER] = revision
        return response

    @functools.wraps(table)
    def routes(self, *args, **kwargs):
        async def iris_fork_through(request):
            return await handle(self, request)

        return [*table(self, *args, **kwargs), ("POST", ROUTE, iris_fork_through)]

    routes._iris_message_forks = True
    adapter_cls._handle_session_messages = page
    adapter_cls._http_route_table = routes
    return True
