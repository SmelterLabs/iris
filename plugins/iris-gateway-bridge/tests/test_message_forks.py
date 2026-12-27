"""Synthetic histories only. When Hermes is on PYTHONPATH also exercise its real SQLite writer."""

import asyncio
import importlib.util
import json
import sqlite3
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

spec = importlib.util.spec_from_file_location("fork_test_bridge", Path(__file__).resolve().parents[1] / "__init__.py")
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)
from fork_test_bridge import message_forks as forks, running_sessions

SCOPE = SimpleNamespace(hermes_home_key="profile-alpha")
SID = "sample"
CHILD = "branch"
CALLS = json.dumps([{"id": "one"}, {"id": "two"}])


@pytest.fixture
def db():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript("""
        CREATE TABLE sessions(id PRIMARY KEY, source, created_source, parent_session_id, started_at,
          title, title_source, model, system_prompt, system_prompt_hash, cwd, git_branch, git_repo_root,
          project_id, profile_name, billing_provider, message_count, tool_call_count, model_config,
          transcript_revision DEFAULT 0, end_reason);
        CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id, role, content, display_kind,
          tool_call_id, tool_calls, tool_call_uids, finish_reason, api_content, codex_message_items,
          active DEFAULT 1);
        INSERT INTO sessions(id,source,model,cwd,project_id,system_prompt)
          VALUES ('sample','cli','model-a','/workspace/demo','demo','private prompt');
    """)
    conn.executemany("INSERT INTO messages(session_id, role, content, tool_call_id, tool_calls) VALUES (?,?,?,?,?)", [
        (SID, "user", "repeat", None, None),
        (SID, "assistant", "checking", None, CALLS),
        (SID, "tool", "result two", "two", None),
        (SID, "tool", "result one", "one", None),
        (SID, "assistant", "finished", None, None),
        (SID, "user", "repeat", None, None),
        (SID, "assistant", "future", None, None),
        ("elsewhere", "user", "repeat", None, None),
    ])
    conn.commit()
    yield conn
    conn.close()


def publish(db, through, *, rev=None, busy=False, fail=False):
    def clone(ids):
        for mid in ids:
            db.execute("""INSERT INTO messages(session_id,role,content,tool_call_id,tool_calls)
                          SELECT ?,role,content,tool_call_id,tool_calls FROM messages WHERE id=?""", (CHILD, mid))
            if fail:
                raise RuntimeError("write failed")

    def idle():
        if busy:
            raise forks.Refused(forks.BUSY)

    with db:
        return forks._publish(db, SCOPE, SID, through, rev or forks._revision(SCOPE, SID, 7, 7, 0),
                              CHILD, idle=idle, clone=clone, decode=lambda value: value,
                              next_title=lambda conn, title: title)


@pytest.mark.parametrize("through", [1, 2, 5, 6])
def test_inclusive_cut_keeps_source_and_completed_tools(db, through):
    parent = list(db.execute("SELECT * FROM sessions"))
    original = list(db.execute("SELECT * FROM messages"))
    result = publish(db, through)
    assert publish(db, through) == result  # same request after a lost response
    assert result["source"] == "api_server" and result["parent_session_id"] == SID
    assert result["model"] == "model-a" and result["cwd"] == "/workspace/demo"
    assert "system_prompt" not in result
    assert list(db.execute("SELECT * FROM sessions WHERE id=?", (SID,))) == parent
    assert list(db.execute("SELECT * FROM messages WHERE session_id!=?", (CHILD,))) == original
    rows = list(db.execute("SELECT * FROM messages WHERE session_id=? ORDER BY id", (CHILD,)))
    assert [r["content"] for r in rows] == [r["content"] for r in original[:through]]
    if through >= 2:
        assert rows[1]["tool_calls"] == (CALLS if through >= 5 else None)
    assert db.execute("SELECT tool_call_count FROM sessions WHERE id=?", (CHILD,)).fetchone()[0] == (2 if through >= 5 else 0)


@pytest.mark.parametrize("case", ["tool", "foreign", "missing", "inactive", "broken", "busy", "stale", "profile", "failure"])
def test_refusal_or_failure_leaves_no_child(db, case):
    if case == "inactive":
        db.execute("UPDATE messages SET active=0 WHERE id=5")
    if case == "broken":
        db.execute("UPDATE messages SET tool_call_id='wrong' WHERE id=4")
    if case == "stale":
        db.execute("UPDATE sessions SET transcript_revision=1")
    db.commit()
    rev = forks._revision(SimpleNamespace(hermes_home_key="other"), SID, 7, 7, 0) if case == "profile" else None
    with pytest.raises(RuntimeError if case == "failure" else forks.Refused):
        publish(db, {"tool": 3, "foreign": 8, "missing": 99}.get(case, 5),
                busy=case == "busy", fail=case == "failure", rev=rev)
    assert db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 1
    assert db.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 8


class Adapter:
    def __init__(self, store=None):
        self.store = store

    def _expected_api_key(self):
        return "fixture"

    def _check_auth(self, request):
        if not request.allowed:
            return forks._error("denied", 401, "denied")

    async def _ensure_store_async(self):
        return self.store

    def _store_beside(self, db):
        return db

    async def _read_json_body(self, request):
        return request.body, None

    async def _run_agent(self, session_id):
        pass

    async def _handle_session_messages(self, request):
        return SimpleNamespace(status=200, headers={})

    def _http_route_table(self):
        return []


def test_auth_required_and_no_missing_cutoff_fallback():
    request = SimpleNamespace(match_info={"session_id": SID}, allowed=False, body={})
    assert asyncio.run(forks.handle(object(), request)).status == 503
    assert asyncio.run(forks.handle(Adapter(), request)).status == 401
    request.allowed = True
    assert asyncio.run(forks.handle(Adapter(), request)).status == 400
    assert running_sessions.install(Adapter)
    assert forks.install(Adapter) and forks.install(Adapter)
    assert sum(route[1] == forks.ROUTE for route in Adapter()._http_route_table()) == 1
    request.headers = {forks.HEADER: "1"}
    assert asyncio.run(Adapter()._handle_session_messages(request)).headers == {}


def test_hermes_storage_round_trip(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    assembly = pytest.importorskip("persistence_assembly")
    from persistence.conversation.messages import NewMessage
    from persistence.conversation.sessions import NewSession

    running_sessions.install(Adapter)
    forks.install(Adapter)
    with assembly.open_persistence(assembly.profile_scope(home=tmp_path), eager=True) as store:
        adapter = Adapter(store)
        store.sessions.create(NewSession(session_id=SID, source="api_server", model="model-a", cwd="/workspace/demo"))
        store.sessions.set_title(SID, "Notes")
        for i in range(202):
            store.messages.append(SID, NewMessage(role="assistant" if i % 2 else "user", content="repeat"))
        mid = store.messages.append(SID, NewMessage(role="user", content=[{"type": "text", "text": "cut"}]))
        store.messages.append(SID, NewMessage(role="assistant", content="later"))
        before = store.sessions.get(SID)
        original = store.messages.read_transcript(SID)
        req = SimpleNamespace(match_info={"session_id": SID}, headers={forks.HEADER: "1"}, allowed=True)
        page = asyncio.run(adapter._handle_session_messages(req))
        req.body = {"message_id": mid, "revision": page.headers[forks.HEADER], "request_id": "a" * 32}
        turn = adapter._iris_running.begin(SID)
        assert asyncio.run(forks.handle(adapter, req)).status == 409
        adapter._iris_running.end(turn)
        response = asyncio.run(forks.handle(adapter, req))
        assert response.status == 201, response.text
        child = json.loads(response.text)["session"]["id"]
        retry = asyncio.run(forks.handle(adapter, req))
        assert json.loads(retry.text)["session"]["id"] == child
        assert store.sessions.get(child).title == "Notes #2"
        assert store.lineage.resolve_resume_target(SID) == SID
        assert store.lineage.resolve_resume_target(child) == child
        assert store.sessions.get(child).cwd == "/workspace/demo"
        assert len(store.messages.read_transcript(child)) == 203
        assert store.messages.read_transcript(child)[-1].as_wire_row()["content"] == [{"type": "text", "text": "cut"}]
        store.messages.append(child, NewMessage(role="user", content="continue"))
        assert store.messages.read_conversation(child)[-1].as_openai_message()["content"].endswith("continue")
        assert store.sessions.get(SID) == before
        assert store.messages.read_transcript(SID) == original
        # Same saved id, changed transcript. A new request must reload its page.
        store.messages.append(SID, NewMessage(role="user", content="new turn"))
        req.body["request_id"] = "b" * 32
        assert asyncio.run(forks.handle(adapter, req)).status == 409


def _make_indexed_db(inactive_rows=0, *, active_index_sql="CREATE INDEX idx_messages_session_active ON messages(session_id, active, timestamp)"):
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript("""
        CREATE TABLE sessions(id PRIMARY KEY, source, created_source, parent_session_id, started_at,
          title, title_source, model, system_prompt, system_prompt_hash, cwd, git_branch, git_repo_root,
          project_id, profile_name, billing_provider, message_count, tool_call_count, model_config,
          transcript_revision DEFAULT 0, end_reason);
        CREATE TABLE messages(
          id INTEGER PRIMARY KEY,
          session_id TEXT,
          role TEXT,
          content TEXT,
          tool_call_id TEXT,
          tool_calls TEXT,
          timestamp REAL,
          reasoning TEXT,
          api_content TEXT,
          active INTEGER DEFAULT 1,
          display_kind TEXT,
          tool_call_uids TEXT,
          finish_reason TEXT,
          codex_message_items TEXT
        );
        CREATE INDEX idx_messages_session_id ON messages(session_id, id);
        INSERT INTO sessions(id,source,model,cwd,project_id,system_prompt)
          VALUES ('sample','cli','model-a','/workspace/demo','demo','private prompt');
    """)
    if active_index_sql:
        conn.execute(active_index_sql)
    if inactive_rows:
        blob = "x" * 4096
        conn.executemany(
            "INSERT INTO messages(session_id, role, content, timestamp, reasoning, api_content, active, display_kind) "
            "VALUES (?,?,?,?,?,?,0,'normal')",
            [(SID, "assistant" if i % 2 else "user", blob, float(i), blob, blob) for i in range(inactive_rows)],
        )
    base_ts = float(inactive_rows + 1)
    conn.executemany(
        "INSERT INTO messages(session_id, role, content, tool_call_id, tool_calls, timestamp, active, display_kind) "
        "VALUES (?,?,?,?,?,?,1,?)",
        [
            (SID, "user", "prompt", None, None, base_ts, None),
            (SID, "assistant", "calling tools", None, CALLS, base_ts + 1, None),
            (SID, "tool", "result two", "two", None, base_ts + 2, None),
            (SID, "tool", "result one", "one", None, base_ts + 3, None),
            (SID, "assistant", "done", None, None, base_ts + 4, None),
            (SID, "assistant", "hidden note", None, None, base_ts + 5, "hidden"),
            (SID, "user", "   ", None, None, base_ts + 6, None),
            (SID, "user", json.dumps([{"type": "image_url", "image_url": "https://example.invalid/a.png"}]), None, None, base_ts + 7, None),
        ],
    )
    conn.commit()
    return conn


def test_prefix_uses_active_index_and_skips_inactive_rows_and_late_columns():
    def measure(inactive_rows):
        conn = _make_indexed_db(inactive_rows)
        try:
            through = conn.execute(
                "SELECT id FROM messages WHERE session_id=? AND active=1 AND content='done'",
                (SID,),
            ).fetchone()["id"]
            traced = []
            conn.set_trace_callback(traced.append)
            vm_ops = 0

            def tick():
                nonlocal vm_ops
                vm_ops += 1
                return 0

            conn.set_progress_handler(tick, 1)
            result = forks._prefix(conn, SID, through, lambda v: v)
            conn.set_progress_handler(None, 0)
            conn.set_trace_callback(None)
            scan_sql = [s for s in traced if "WHERE session_id=" in s]
            assert len(scan_sql) == 1
            assert "display_kind" not in scan_sql[0]
            assert "CASE WHEN" not in scan_sql[0]
            assert "content" not in scan_sql[0]
            eqp = [
                r["detail"]
                for r in conn.execute(
                    "EXPLAIN QUERY PLAN " + scan_sql[0],
                )
            ]
            assert any("idx_messages_session_active" in line for line in eqp), eqp
            assert not any("idx_messages_session_id" in line for line in eqp), eqp
            return result, vm_ops
        finally:
            conn.close()

    res_small, ops_small = measure(0)
    res_compacted, ops_compacted = measure(2000)
    assert len(res_small[0]) == 5 and res_small[1:] == (2, False)
    assert len(res_compacted[0]) == 5 and res_compacted[1:] == (2, False)
    assert res_compacted[0] == [2001, 2002, 2003, 2004, 2005]
    # Active row count is identical (5), so SQLite VM ops must not grow linearly with 2,000 inactive rows.
    assert ops_compacted - ops_small < 200, f"scanned inactive rows: small={ops_small}, compacted={ops_compacted}"


def test_prefix_fails_fast_on_invalid_boundaries_without_range_scan():
    conn = _make_indexed_db(200)
    try:
        inactive_id = 1
        tool_id = 203
        hidden_id = 206
        blank_id = 207
        for bad_id in (999999, inactive_id, tool_id, hidden_id, blank_id):
            traced = []
            conn.set_trace_callback(traced.append)
            with pytest.raises(forks.Refused) as exc:
                forks._prefix(conn, SID, bad_id, lambda v: v)
            conn.set_trace_callback(None)
            assert str(exc.value) == forks.STALE
            assert not any("WHERE session_id=" in s for s in traced), traced
            assert len(traced) == 1, traced
        # Non-assistant boundary with tool_calls keeps Refused(INCOMPLETE).
        conn.execute("UPDATE messages SET tool_calls=? WHERE id=201", (CALLS,))
        with pytest.raises(forks.Refused) as exc:
            forks._prefix(conn, SID, 201, lambda v: v)
        assert str(exc.value) == forks.INCOMPLETE
    finally:
        conn.close()


@pytest.mark.parametrize("display_kind", [
    "hidden", "failed_turn", "model_switch", "async_delegation_complete", "process_complete",
])
def test_prefix_rejects_unforkable_display_kinds_and_accepts_multimodal_boundary(display_kind):
    conn = _make_indexed_db(10)
    try:
        conn.execute("UPDATE messages SET display_kind=? WHERE id=15", (display_kind,))
        with pytest.raises(forks.Refused) as exc:
            forks._prefix(conn, SID, 15, lambda v: v)
        assert str(exc.value) == forks.STALE
        # Multimodal image-only boundary still decodes and succeeds.
        conn.execute("UPDATE messages SET display_kind=NULL WHERE id=15")
        ids, tools, cut_calls = forks._prefix(
            conn, SID, 18, lambda v: json.loads(v) if isinstance(v, str) and v.startswith("[") else v
        )
        assert ids == [11, 12, 13, 14, 15, 16, 17, 18]
        assert tools == 2 and cut_calls is False
    finally:
        conn.close()


@pytest.mark.parametrize("index_sql", [
    None,
    "CREATE INDEX idx_messages_session_active ON messages(session_id, active) WHERE active = 1 AND role = 'user'",
    "CREATE INDEX idx_messages_session_active ON messages(timestamp, session_id)",
])
def test_prefix_falls_back_cleanly_when_active_index_missing_or_incompatible(index_sql):
    conn = _make_indexed_db(50, active_index_sql=index_sql)
    try:
        traced = []
        conn.set_trace_callback(traced.append)
        ids, tools, cut_calls = forks._prefix(conn, SID, 55, lambda v: v)
        conn.set_trace_callback(None)
        assert ids == [51, 52, 53, 54, 55]
        assert tools == 2 and cut_calls is False
        scan_sql = [s for s in traced if "WHERE session_id=" in s]
        assert len(scan_sql) == 1
        assert "INDEXED BY" not in scan_sql[0]
        assert "display_kind" not in scan_sql[0]
    finally:
        conn.close()


def test_publish_compacted_session_with_active_index_and_attached_tool_calls():
    conn = _make_indexed_db(200)
    try:
        # Corrupt an inactive row's tool_calls to verify inactive rows are never decoded.
        conn.execute("UPDATE messages SET tool_calls='{not-json' WHERE id=1")
        conn.commit()
        active_count, last_active = conn.execute(
            "SELECT COUNT(*), MAX(id) FROM messages WHERE session_id=? AND active=1", (SID,)
        ).fetchone()
        rev = forks._revision(SCOPE, SID, active_count, last_active, 0)
        # Cut on the assistant row (id=202) that has attached tool calls.
        result = publish(conn, 202, rev=rev)
        assert result["parent_session_id"] == SID
        assert result["message_count"] == 2
        rows = list(conn.execute("SELECT role, content, tool_calls FROM messages WHERE session_id=? ORDER BY id", (CHILD,)))
        assert [(r["role"], r["content"], r["tool_calls"]) for r in rows] == [
            ("user", "prompt", None),
            ("assistant", "calling tools", None),
        ]
    finally:
        conn.close()
