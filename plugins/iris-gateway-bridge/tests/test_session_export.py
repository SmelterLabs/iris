"""Tests for the optional single-query transcript export route in ``session_export.py``."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

spec = importlib.util.spec_from_file_location(
    "export_test_bridge",
    Path(__file__).resolve().parents[1] / "__init__.py",
)
assert spec and spec.loader
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)
from export_test_bridge import running_sessions, session_export as export_mod  # noqa: E402


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


class _WireRow:
    def __init__(self, row: dict):
        self._row = row

    def as_wire_row(self) -> dict:
        return dict(self._row)


class _FakeStore:
    def __init__(self, sessions: dict[str, dict], messages: dict[str, list[dict]], lineage: dict[str, str] | None = None):
        self._sessions = sessions
        self._messages = messages
        self._lineage = lineage or {}
        self.read_calls: list[tuple[str, object]] = []

        async def _get_session(sid: str):
            return self._sessions.get(sid)

        async def _resolve_target(sid: str):
            return self._lineage.get(sid, sid)

        async def _read_transcript_page(sid: str, req):
            self.read_calls.append((sid, req))
            return SimpleNamespace(rows=[_WireRow(r) for r in self._messages.get(sid, [])])

        self.aio = SimpleNamespace(
            sessions=SimpleNamespace(get=_get_session),
            lineage=SimpleNamespace(resolve_resume_target=_resolve_target),
            messages=SimpleNamespace(read_transcript_page=_read_transcript_page),
        )


class _Adapter:
    def __init__(self, store=None, *, api_key: str = "fixture-key"):
        self._store = store
        self._api_key = api_key

    def _expected_api_key(self):
        return self._api_key

    def _check_auth(self, request):
        if not getattr(request, "allowed", True):
            return running_sessions._error("unauthorized", 401, "unauthorized")
        return None

    async def _ensure_store_async(self):
        return self._store

    def _store_beside(self, store):
        return store

    def _http_route_table(self):
        return [("GET", "/health", None)]

    @staticmethod
    def _message_response(message: dict) -> dict:
        safe = ("id", "session_id", "role", "content", "tool_call_id", "tool_calls", "tool_name", "timestamp")
        return {k: message[k] for k in safe if k in message}


def _request(session_id: str, *, allowed: bool = True):
    return SimpleNamespace(match_info={"session_id": session_id}, allowed=allowed)


def test_install_adds_export_route_idempotently_and_rejects_unknown_layout():
    class Adapter(_Adapter):
        def _http_route_table(self):
            return [("GET", "/health", None)]

    assert export_mod.install(Adapter) is True
    assert export_mod.install(Adapter) is True
    adapter = Adapter()
    routes = adapter._http_route_table()
    assert [row[1] for row in routes].count(export_mod.ROUTE_PATH) == 1

    class NoTable:
        pass

    assert export_mod.install(NoTable) is False
    assert export_mod.install(None) is False


def test_export_requires_auth_and_fails_closed():
    store = _FakeStore({"sess-1": {"id": "sess-1"}}, {"sess-1": [{"id": 1, "role": "user", "content": "hi"}]})

    class NoAuth:
        pass

    resp = asyncio.run(export_mod.handle_export(NoAuth(), _request("sess-1")))
    assert resp.status == 503
    assert _body(resp)["error"]["type"] == "iris_bridge_error"

    no_key_adapter = _Adapter(store, api_key="")
    resp = asyncio.run(export_mod.handle_export(no_key_adapter, _request("sess-1")))
    assert resp.status == 503

    adapter = _Adapter(store)
    denied = asyncio.run(export_mod.handle_export(adapter, _request("sess-1", allowed=False)))
    assert denied.status == 401
    assert "data" not in _body(denied)


@pytest.mark.parametrize("bad_id", ["", ".", "..", "a/b", "a\\b", "a?b", "a#b", "a%20b", "a\nb", "x" * 513])
def test_export_rejects_invalid_session_ids(bad_id):
    adapter = _Adapter(_FakeStore({}, {}))
    resp = asyncio.run(export_mod.handle_export(adapter, _request(bad_id)))
    assert resp.status == 400
    body = _body(resp)
    assert body["error"]["type"] == "iris_bridge_error"
    assert body["error"]["code"] == "invalid_session_id"


def test_export_returns_bridge_typed_404_for_unknown_session_and_503_without_store():
    adapter = _Adapter(_FakeStore({}, {}))
    resp = asyncio.run(export_mod.handle_export(adapter, _request("missing-sess")))
    assert resp.status == 404
    body = _body(resp)
    assert body["error"]["type"] == "iris_bridge_error"
    assert body["error"]["code"] == "session_not_found"

    no_store = _Adapter(None)
    resp = asyncio.run(export_mod.handle_export(no_store, _request("sess-1")))
    assert resp.status == 503
    assert _body(resp)["error"]["code"] == "store_unavailable"


def test_export_reads_whole_transcript_in_one_call_and_projects_safe_fields():
    rows = [
        {"id": 1, "session_id": "tip", "role": "user", "content": "first", "api_content": "internal"},
        {"id": 2, "session_id": "tip", "role": "assistant", "content": "second", "secret_blob": "drop"},
    ]
    store = _FakeStore({"sess-old": {"id": "sess-old"}}, {"tip": rows}, lineage={"sess-old": "tip"})
    adapter = _Adapter(store)
    resp = asyncio.run(export_mod.handle_export(adapter, _request("sess-old")))
    assert resp.status == 200
    body = _body(resp)
    assert body["bridge"] == {"version": 1}
    assert body["object"] == "list"
    assert body["session_id"] == "tip"
    assert body["pagination"] == {
        "limit": None,
        "offset": 0,
        "order": "oldest",
        "returned": 2,
        "has_more": False,
        "next_cursor": None,
    }
    assert body["data"] == [
        {"id": 1, "session_id": "tip", "role": "user", "content": "first"},
        {"id": 2, "session_id": "tip", "role": "assistant", "content": "second"},
    ]
    # Single-query invariant: exactly one store read with limit=None, latest=False, include_lineage=True.
    assert len(store.read_calls) == 1
    called_sid, req = store.read_calls[0]
    assert called_sid == "tip"
    assert req.limit is None
    assert req.latest is False
    assert req.include_lineage is True


def test_export_enforces_message_and_byte_safety_limits():
    rows = [{"id": i, "role": "user", "content": "payload-" + "x" * 64} for i in range(1, 6)]
    store = _FakeStore({"sess-1": {"id": "sess-1"}}, {"sess-1": rows})
    adapter = _Adapter(store)

    resp = asyncio.run(export_mod.handle_export(adapter, _request("sess-1"), max_messages=3))
    assert resp.status == 413
    assert _body(resp)["error"]["type"] == "iris_bridge_error"
    assert _body(resp)["error"]["code"] == "export_too_large"

    resp = asyncio.run(export_mod.handle_export(adapter, _request("sess-1"), max_bytes=200))
    assert resp.status == 413
    assert _body(resp)["error"]["type"] == "iris_bridge_error"
    assert _body(resp)["error"]["code"] == "export_too_large"


def test_single_query_export_matches_paged_before_cursor_on_compressed_lineage(tmp_path, monkeypatch):
    """When Hermes persistence is importable, verify 100% parity on a real SQLite compressed lineage."""
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    assembly = pytest.importorskip("persistence_assembly")
    from gateway.platforms.api_server import APIServerAdapter
    from persistence.sqlite.conversation._store.transcript_paging import (
        TranscriptView,
        get_messages_page,
    )

    with assembly.open_persistence(assembly.profile_scope(home=tmp_path), eager=True) as store:
        holder = store.messages._store.holder()

        def _seed(conn):
            conn.execute(
                "INSERT INTO sessions (id, source, started_at, title, end_reason) VALUES (?, 'api_server', ?, NULL, ?)",
                ("seg-1", 1700000000.0, "compression"),
            )
            conn.execute(
                "INSERT INTO sessions (id, source, parent_session_id, started_at, title, end_reason) VALUES (?, 'api_server', ?, ?, NULL, ?)",
                ("seg-2", "seg-1", 1700001000.0, "compression"),
            )
            conn.execute(
                "INSERT INTO sessions (id, source, parent_session_id, started_at, title) VALUES (?, 'api_server', ?, ?, ?)",
                ("seg-3", "seg-2", 1700002000.0, "Lineage Demo"),
            )
            ts = 1700000001.0
            for seg_idx, sid in enumerate(("seg-1", "seg-2", "seg-3")):
                for i in range(180):
                    role = "user" if i % 3 == 0 else ("assistant" if i % 3 == 1 else "tool")
                    tool_calls = json.dumps([{"id": f"call-{seg_idx}-{i}", "function": {"name": "read_file"}}]) if role == "assistant" else None
                    tool_call_id = f"call-{seg_idx}-{i - 1}" if role == "tool" else None
                    tool_name = "read_file" if role == "tool" else None
                    conn.execute(
                        """INSERT INTO messages
                           (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp, active)
                           VALUES (?, ?, ?, ?, ?, ?, ?, 1)""",
                        (sid, role, f"{sid}-msg-{i}", tool_call_id, tool_calls, tool_name, ts),
                    )
                    ts += 1.0

        holder._execute_write(_seed)

        # Paged reference (200-row before_cursor loop, identical to old readWholeTranscript).
        pages = []
        cursor = None
        page_calls = 0
        while True:
            page_rows, has_more, cursor = get_messages_page(
                holder,
                "seg-3",
                view=TranscriptView.DISPLAY,
                limit=200,
                latest=True,
                before_cursor=cursor,
                include_ancestors=True,
            )
            page_calls += 1
            pages.append([APIServerAdapter._message_response(r) for r in page_rows])
            if not has_more or not cursor:
                break
        paged_messages = [m for page in reversed(pages) for m in page]
        assert page_calls == 3
        assert len(paged_messages) == 540

        # Single-query export via bridge handler (starting from seg-1 tests lineage tip resolution too).
        class _RealAdapter(_Adapter):
            @staticmethod
            def _message_response(message: dict) -> dict:
                return APIServerAdapter._message_response(message)

        adapter = _RealAdapter(store)
        resp = asyncio.run(export_mod.handle_export(adapter, _request("seg-1")))
        assert resp.status == 200
        body = _body(resp)
        assert body["session_id"] == "seg-3"
        assert body["data"] == paged_messages
        assert body["pagination"]["returned"] == 540
        assert body["pagination"]["has_more"] is False
