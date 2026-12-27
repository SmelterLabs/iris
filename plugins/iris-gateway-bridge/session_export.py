"""Optional read-only single-query transcript export for Iris.

Route (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET /api/iris/sessions/{session_id}/export``

Whole-chat exports over stock ``GET /api/sessions/{id}/messages`` walk backward page by page via
``before_cursor``. On compressed-lineage conversations, each page re-walks the lineage
(O(pages * rows)) and pays one HTTP round trip per page. This route reads the entire display
transcript in a single read-only query in chronological (oldest-first) order, using the same
Hermes lineage resolution and ``_message_response`` projection as the paged messages route.
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
from types import SimpleNamespace
from typing import Any

from .running_sessions import _error

logger = logging.getLogger(__name__)

EXPORT_API_VERSION = 1
ROUTE_PATH = "/api/iris/sessions/{session_id}/export"
MAX_SESSION_ID_CHARS = 512
MAX_EXPORT_MESSAGES = 50_000
# Safely under Iris's MAX_MESSAGES_BYTES (64 MiB); larger chats fall back to paged reads.
MAX_EXPORT_BYTES = 60 * 1024 * 1024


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


def _load_transcript_paging() -> tuple[Any, Any] | None:
    try:
        from persistence.sqlite.conversation._store.transcript_paging import (
            TranscriptView,
            get_messages_page,
        )

        return get_messages_page, TranscriptView
    except ImportError:
        return None


def _read_and_encode_from_holder(
    holder: Any,
    resolved_id: str,
    project: Any,
    get_messages_page_fn: Any,
    display_view: Any,
    *,
    max_messages: int,
    max_bytes: int,
) -> tuple[bytes | None, str | None]:
    rows, _, _ = get_messages_page_fn(
        holder,
        resolved_id,
        view=display_view,
        limit=None,
        offset=0,
        latest=False,
        include_ancestors=True,
        with_pagination=False,
    )
    return _encode_export_rows(resolved_id, rows, project, max_messages=max_messages, max_bytes=max_bytes)


def _encode_export_rows(
    resolved_id: str,
    rows: Any,
    project: Any,
    *,
    max_messages: int,
    max_bytes: int,
) -> tuple[bytes | None, str | None]:
    if len(rows) > max_messages:
        return None, f"Transcript exceeds single-export limit of {max_messages} messages."
    projected = [
        project(row.as_wire_row() if hasattr(row, "as_wire_row") else row)
        for row in rows
    ]
    payload = {
        "bridge": {"version": EXPORT_API_VERSION},
        "object": "list",
        "session_id": resolved_id,
        "data": projected,
        "pagination": {
            "limit": None,
            "offset": 0,
            "order": "oldest",
            "returned": len(projected),
            "has_more": False,
            "next_cursor": None,
        },
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    if len(encoded) > max_bytes:
        return None, f"Transcript exceeds single-export limit of {max_bytes} bytes."
    return encoded, None


async def _resolve_store(adapter: Any) -> Any:
    ensure = getattr(adapter, "_ensure_store_async", None)
    if not callable(ensure):
        return None
    base = await ensure()
    beside = getattr(adapter, "_store_beside", None)
    return beside(base) if callable(beside) else base


async def handle_export(
    adapter: Any,
    request: Any,
    *,
    max_messages: int = MAX_EXPORT_MESSAGES,
    max_bytes: int = MAX_EXPORT_BYTES,
) -> Any:
    if (denied := _authenticated(adapter, request)) is not None:
        return denied

    session_id = request.match_info.get("session_id", "")
    if not _valid_session_id(session_id):
        return _error("Invalid session id.", 400, "invalid_session_id")

    try:
        store = await _resolve_store(adapter)
    except Exception:
        logger.warning("iris-gateway-bridge: session store unavailable during export", exc_info=True)
        return _error("Session store unavailable.", 503, "store_unavailable")
    if store is None:
        return _error("Session store unavailable.", 503, "store_unavailable")

    try:
        session = await store.aio.sessions.get(session_id)
    except Exception:
        logger.warning("iris-gateway-bridge: session lookup failed during export", exc_info=True)
        return _error("Session export unavailable.", 503, "export_unavailable")
    if session is None:
        return _error(f"Session not found: {session_id}", 404, "session_not_found")

    lineage = getattr(store.aio, "lineage", None)
    resolve_target = getattr(lineage, "resolve_resume_target", None)
    resolved_id = await resolve_target(session_id) if callable(resolve_target) else session_id

    project_fn = getattr(adapter, "_message_response", None)
    project = project_fn if callable(project_fn) else (lambda row: dict(row))

    messages_repo = getattr(store, "messages", None)
    inner_store = getattr(messages_repo, "_store", None)
    holder_fn = getattr(inner_store, "holder", None)

    paging = _load_transcript_paging() if callable(holder_fn) else None
    try:
        if callable(holder_fn) and paging is not None:
            get_messages_page_fn, transcript_view = paging
            holder = holder_fn()
            to_thread = _to_thread_runner(adapter)
            encoded, too_large = await to_thread(
                _read_and_encode_from_holder,
                holder,
                resolved_id,
                project,
                get_messages_page_fn,
                transcript_view.DISPLAY,
                max_messages=max_messages,
                max_bytes=max_bytes,
            )
        else:
            try:
                from persistence.conversation.messages import TranscriptRead, TranscriptView

                read_req: Any = TranscriptRead(
                    view=TranscriptView.DISPLAY,
                    limit=None,
                    offset=0,
                    latest=False,
                    include_lineage=True,
                )
            except ImportError:
                read_req = SimpleNamespace(
                    view="display",
                    limit=None,
                    offset=0,
                    latest=False,
                    include_lineage=True,
                )
            page = await store.aio.messages.read_transcript_page(resolved_id, read_req)
            rows = getattr(page, "rows", page)
            encoded, too_large = _encode_export_rows(
                resolved_id,
                rows,
                project,
                max_messages=max_messages,
                max_bytes=max_bytes,
            )
    except Exception:
        logger.warning("iris-gateway-bridge: session export failed for %s", session_id, exc_info=True)
        return _error("Session export failed.", 500, "export_failed")

    if too_large is not None or encoded is None:
        return _error(too_large or "Transcript exceeds single-export limit.", 413, "export_too_large")
    return _json_bytes_response(encoded, status=200)


def install(adapter_cls: Any) -> bool:
    """Mount ``GET /api/iris/sessions/{session_id}/export`` idempotently on ``adapter_cls``."""
    if adapter_cls is None:
        return False
    table = adapter_cls.__dict__.get("_http_route_table")
    if not callable(table):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; session export skipped")
        return False
    if getattr(table, "_iris_session_export_patched", False):
        return True

    @functools.wraps(table)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(table(self, *args, **kwargs))
        if not any(len(row) >= 2 and (row[0], row[1]) == ("GET", ROUTE_PATH) for row in routes):
            async def _route(request: Any, __adapter: Any = self) -> Any:
                return await handle_export(__adapter, request)

            _route.__name__ = "iris_handle_session_export"
            routes.append(("GET", ROUTE_PATH, _route))
        return routes

    _wrapped_route_table._iris_session_export_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
