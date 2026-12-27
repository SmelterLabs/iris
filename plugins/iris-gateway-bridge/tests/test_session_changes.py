"""Tests for the optional single-query session change-messages route in ``session_changes.py``."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

spec = importlib.util.spec_from_file_location(
    "changes_test_bridge",
    Path(__file__).resolve().parents[1] / "__init__.py",
)
assert spec and spec.loader
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)
from changes_test_bridge import plugin_rpc, running_sessions, session_changes as mod  # noqa: E402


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
    def __init__(
        self,
        sessions: dict[str, dict],
        messages: dict[str, list[dict]],
        *,
        lineage: dict[str, str] | None = None,
        has_more: bool = False,
        next_cursor: str | None = None,
    ):
        self._sessions = sessions
        self._messages = messages
        self._lineage = lineage or {}
        self._has_more = has_more
        self._next_cursor = next_cursor
        self.read_calls: list[tuple[str, object]] = []

        async def _get_session(sid: str):
            return self._sessions.get(sid)

        async def _resolve_target(sid: str):
            return self._lineage.get(sid, sid)

        async def _read_transcript_page(sid: str, req):
            self.read_calls.append((sid, req))
            return SimpleNamespace(
                rows=[_WireRow(r) for r in self._messages.get(sid, [])],
                has_more=self._has_more,
                next_cursor=self._next_cursor,
            )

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


def _request(session_id: str, *, query: dict | None = None, allowed: bool = True):
    return SimpleNamespace(
        match_info={"session_id": session_id},
        query=query or {},
        allowed=allowed,
    )


def test_install_mounts_route_idempotently():
    class DummyAdapter:
        def _http_route_table(self):
            return [("GET", "/health", None)]

    assert mod.install(DummyAdapter) is True
    assert mod.install(DummyAdapter) is True
    routes = DummyAdapter()._http_route_table()
    matches = [row for row in routes if row[:2] == ("GET", mod.ROUTE_PATH)]
    assert len(matches) == 1


def test_auth_and_session_validation_enforced():
    store = _FakeStore({"s1": {"id": "s1"}}, {"s1": []})

    no_auth_adapter = _Adapter(store, api_key="")
    res = asyncio.run(mod.handle_change_messages(no_auth_adapter, _request("s1")))
    assert res.status == 503
    assert _body(res)["error"]["code"] == "auth_unavailable"

    adapter = _Adapter(store)
    denied = asyncio.run(mod.handle_change_messages(adapter, _request("s1", allowed=False)))
    assert denied.status == 401

    bad_id = asyncio.run(mod.handle_change_messages(adapter, _request("../escape")))
    assert bad_id.status == 400
    assert _body(bad_id)["error"]["code"] == "invalid_session_id"

    bad_limit = asyncio.run(mod.handle_change_messages(adapter, _request("s1", query={"limit": "-5"})))
    assert bad_limit.status == 400
    assert _body(bad_limit)["error"]["code"] == "invalid_pagination"

    missing = asyncio.run(mod.handle_change_messages(adapter, _request("unknown")))
    assert missing.status == 404
    err = _body(missing)["error"]
    assert err["type"] == "iris_bridge_error"
    assert err["code"] == "session_not_found"


def test_compacts_mutating_patch_git_and_drops_prose_and_reads():
    huge_body = "x" * 100_000
    rows = [
        {"id": 1, "role": "user", "content": "Please edit files. " + huge_body},
        {
            "id": 2,
            "role": "assistant",
            "content": "Thinking... " + huge_body,
            "reasoning": huge_body,
            "tool_calls": [
                {
                    "id": "tc-read",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": json.dumps({"path": "README.md"})},
                },
                {
                    "id": "tc-write",
                    "type": "function",
                    "function": {
                        "name": "write_file",
                        "arguments": json.dumps({"path": "src/new.ts", "content": huge_body}),
                    },
                },
                {
                    "id": "tc-fail",
                    "type": "function",
                    "function": {
                        "name": "edit_file",
                        "arguments": json.dumps({"path": "src/bad.ts", "old_string": "a", "new_string": "b"}),
                    },
                },
            ],
        },
        {"id": 3, "role": "tool", "tool_call_id": "tc-read", "tool_name": "read_file", "content": huge_body},
        {
            "id": 4,
            "role": "tool",
            "tool_call_id": "tc-write",
            "tool_name": "write_file",
            "content": json.dumps({"ok": True, "diff": huge_body}),
        },
        {
            "id": 5,
            "role": "tool",
            "tool_call_id": "tc-fail",
            "tool_name": "edit_file",
            "content": json.dumps({"success": False, "error": "permission denied" + ("!" * 400)}),
        },
        # V4A patch call with giant hunk body
        {
            "id": 6,
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "tc-patch",
                    "function": {
                        "name": "apply_patch",
                        "arguments": json.dumps({
                            "patch": "*** Begin Patch\n*** Update File: src/app.ts\n@@ -1,1 +1,1 @@\n+" + huge_body + "\n*** End Patch",
                        }),
                    },
                }
            ],
        },
        {"id": 7, "role": "tool", "tool_call_id": "tc-patch", "tool_name": "apply_patch", "content": "{\"ok\":true}"},
        # Non-git terminal call (before any git status) is dropped
        {
            "id": 8,
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "tc-test",
                    "function": {"name": "terminal", "arguments": json.dumps({"command": "pytest -q"})},
                }
            ],
        },
        {"id": 9, "role": "tool", "tool_call_id": "tc-test", "tool_name": "terminal", "content": huge_body},
        # Git commit with huge hook output before commit summary
        {
            "id": 10,
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "tc-commit",
                    "function": {
                        "name": "terminal",
                        "arguments": json.dumps({"command": "git add src/new.ts && git commit -m 'add'"}),
                    },
                }
            ],
        },
        {
            "id": 11,
            "role": "tool",
            "tool_call_id": "tc-commit",
            "tool_name": "terminal",
            "content": json.dumps({
                "output": "running hook...\n" + ("noise line\n" * 500) + "[main abc1234] add\n 1 file changed, 1 insertion(+)\n create mode 100644 src/new.ts\n",
                "exit_code": 0,
            }),
        },
        # Corrupted tool_calls JSON is ignored gracefully
        {"id": 12, "role": "assistant", "content": "", "tool_calls": "{not valid json"},
    ]
    store = _FakeStore({"s1": {"id": "s1"}}, {"s1": rows}, has_more=True, next_cursor="cur-99")
    adapter = _Adapter(store)
    res = asyncio.run(mod.handle_change_messages(adapter, _request("s1", query={"limit": "500"})))
    assert res.status == 200
    body = _body(res)
    assert body["bridge"]["version"] == 1
    assert body["pagination"]["has_more"] is True
    assert body["pagination"]["next_cursor"] == "cur-99"
    assert body["pagination"]["scanned"] == len(rows)

    # Wire payload stripped all 100 KB blobs
    raw_bytes = len(res.body)
    assert raw_bytes < 4_000

    # Verify kept tool calls and compacted results
    assistant_calls = [
        tc
        for msg in body["data"]
        if msg["role"] == "assistant"
        for tc in msg["tool_calls"]
    ]
    call_ids = [tc["id"] for tc in assistant_calls]
    assert call_ids == ["tc-write", "tc-fail", "tc-patch", "tc-commit"]
    write_args = json.loads(assistant_calls[0]["function"]["arguments"])
    assert write_args == {"path": "src/new.ts"}
    patch_args = json.loads(assistant_calls[2]["function"]["arguments"])
    assert "*** Update File: src/app.ts" in patch_args["patch"]
    assert huge_body not in patch_args["patch"]

    tool_results = {msg["tool_call_id"]: msg["content"] for msg in body["data"] if msg["role"] == "tool"}
    assert set(tool_results.keys()) == {"tc-write", "tc-fail", "tc-patch", "tc-commit"}
    assert json.loads(tool_results["tc-write"]) == {"ok": True}
    fail_res = json.loads(tool_results["tc-fail"])
    assert fail_res["success"] is False
    assert fail_res["error"].startswith("permission denied")
    assert len(fail_res["error"]) <= 256
    assert "[main abc1234] add" in tool_results["tc-commit"]
    assert "create mode 100644 src/new.ts" in tool_results["tc-commit"]
    assert "noise line" not in tool_results["tc-commit"]


def test_preserves_git_status_and_clearing_barrier_order():
    rows = [
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "s1", "function": {"name": "terminal", "arguments": json.dumps({"command": "git status -s"})}},
            ],
        },
        {"role": "tool", "tool_call_id": "s1", "content": " M src/a.ts\n"},
        # Non-harmless command after git status MUST be preserved as a clearing barrier
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "s2", "function": {"name": "terminal", "arguments": json.dumps({"command": "python scripts/build.py"})}},
            ],
        },
        {"role": "tool", "tool_call_id": "s2", "content": "ok"},
        # A second non-git command after the barrier can be dropped
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "s3", "function": {"name": "terminal", "arguments": json.dumps({"command": "npm test"})}},
            ],
        },
        {"role": "tool", "tool_call_id": "s3", "content": "pass"},
    ]
    compacted = mod.compact_change_messages(rows)
    ids = [tc["id"] for m in compacted if m["role"] == "assistant" for tc in m["tool_calls"]]
    assert ids == ["s1", "s2"]


def test_413_too_large_triggers_typed_bridge_error():
    rows = [
        {
            "role": "assistant",
            "tool_calls": [
                {"id": f"c-{i}", "function": {"name": "write_file", "arguments": json.dumps({"path": f"src/file-{i}.ts"})}}
                for i in range(40)
            ],
        }
    ]
    store = _FakeStore({"s1": {"id": "s1"}}, {"s1": rows})
    res = asyncio.run(mod.handle_change_messages(_Adapter(store), _request("s1"), max_bytes=256))
    assert res.status == 413
    err = _body(res)["error"]
    assert err["type"] == "iris_bridge_error"
    assert err["code"] == "change_messages_too_large"


def test_plugin_rpc_registers_and_delegates(monkeypatch, tmp_path):
    called: list[tuple] = []

    def fake_read(db_path, session_id, *, before_cursor=None, limit=mod.DEFAULT_SCAN_LIMIT):
        called.append((db_path, session_id, before_cursor, limit))
        return {"bridge": {"version": 1}, "data": [], "pagination": {"has_more": False}}

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(mod, "read_change_messages_for_db", fake_read)
    assert any(name == "session_change_messages" for name, _ in plugin_rpc.RPC_METHODS)
    out = plugin_rpc.rpc_session_change_messages({
        "session_id": "sess-1",
        "before_cursor": "cur-1",
        "limit": 600,
    })
    assert out["bridge"]["version"] == 1
    assert called == [(tmp_path / "state.db", "sess-1", "cur-1", 600)]

    with pytest.raises(ValueError):
        plugin_rpc.rpc_session_change_messages({})
    with pytest.raises(ValueError):
        plugin_rpc.rpc_session_change_messages({"session_id": "sess-1", "limit": -1})


def test_live_hermes_store_cursor_and_parity(tmp_path):
    try:
        from persistence.sqlite._holder import StoreHolder
        from persistence.sqlite.conversation._store.transcript_paging import get_messages_page
        from persistence.conversation.messages import TranscriptView
    except ImportError:
        pytest.skip("Hermes persistence is not importable in this environment")

    db_path = tmp_path / "state.db"
    holder = StoreHolder(db_path)
    try:
        def seed(conn):
            conn.execute(
                "INSERT INTO sessions (id, source, started_at, title, message_count) VALUES (?, 'api_server', 1000.0, 'Fixture', 0)",
                ("sess-live",),
            )
            # Seed 25 messages: 15 earlier (with edits + prose + failed edit + git commit) + 10 recent
            ts = 1000.0
            for i in range(1, 26):
                ts += 1.0
                if i == 2:
                    conn.execute(
                        "INSERT INTO messages (session_id, role, content, tool_calls, timestamp, active, display_order) VALUES (?, 'assistant', ?, ?, ?, 1, ?)",
                        ("sess-live", "prose" * 500, json.dumps([{"id": "c-old", "function": {"name": "write_file", "arguments": json.dumps({"path": "src/old.ts", "content": "a" * 5000})}}]), ts, i),
                    )
                elif i == 3:
                    conn.execute(
                        "INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp, active, display_order) VALUES (?, 'tool', ?, 'c-old', 'write_file', ?, 1, ?)",
                        ("sess-live", json.dumps({"ok": True, "diff": "d" * 5000}), ts, i),
                    )
                elif i == 20:
                    conn.execute(
                        "INSERT INTO messages (session_id, role, content, tool_calls, timestamp, active, display_order) VALUES (?, 'assistant', '', ?, ?, 1, ?)",
                        ("sess-live", json.dumps([{"id": "c-new", "function": {"name": "edit_file", "arguments": json.dumps({"path": "src/new.ts"})}}]), ts, i),
                    )
                else:
                    conn.execute(
                        "INSERT INTO messages (session_id, role, content, timestamp, active, display_order) VALUES (?, 'user', ?, ?, 1, ?)",
                        ("sess-live", f"msg {i} " + ("z" * 200), ts, i),
                    )
            conn.execute("UPDATE sessions SET message_count = 25 WHERE id = 'sess-live'")

        holder._execute_write(seed)
        _, has_more, cursor = get_messages_page(
            holder, "sess-live", view=TranscriptView.DISPLAY, limit=10, latest=True, with_pagination=True
        )
        assert has_more is True and cursor is not None
    finally:
        holder.close()

    # Read older history before cursor in one read-only call
    result = mod.read_change_messages_for_db(
        db_path,
        "sess-live",
        before_cursor=cursor.encode(),
        limit=100,
    )
    assert result["pagination"]["has_more"] is False
    assert result["pagination"]["scanned"] == 15
    assert result["pagination"]["returned"] == 2
    assert result["data"][0]["tool_calls"][0]["id"] == "c-old"
    assert json.loads(result["data"][0]["tool_calls"][0]["function"]["arguments"]) == {"path": "src/old.ts"}
    assert result["data"][1]["tool_call_id"] == "c-old"
