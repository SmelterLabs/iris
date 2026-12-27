from __future__ import annotations

import asyncio
import importlib.util
import json
import sqlite3
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load_bridge_modules():
    pkg_dir = Path(__file__).resolve().parents[1]
    pkg_name = "iris_gateway_bridge_search_test"
    if pkg_name not in sys.modules:
        pkg = types.ModuleType(pkg_name)
        pkg.__path__ = [str(pkg_dir)]
        sys.modules[pkg_name] = pkg
    for mod_name in ("session_search", "plugin_rpc"):
        full = f"{pkg_name}.{mod_name}"
        if full not in sys.modules:
            spec = importlib.util.spec_from_file_location(full, pkg_dir / f"{mod_name}.py")
            assert spec is not None and spec.loader is not None
            mod = importlib.util.module_from_spec(spec)
            sys.modules[full] = mod
            spec.loader.exec_module(mod)
    return sys.modules[f"{pkg_name}.session_search"], sys.modules[f"{pkg_name}.plugin_rpc"]


ss, plugin_rpc = _load_bridge_modules()


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


def _create_db(db_path: Path, *, with_fts: bool = True, with_meta: bool = True) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            source TEXT NOT NULL,
            model TEXT,
            parent_session_id TEXT,
            started_at REAL NOT NULL,
            ended_at REAL,
            end_reason TEXT,
            title TEXT,
            last_activity_at REAL,
            archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL REFERENCES sessions(id),
            role TEXT NOT NULL,
            content TEXT,
            tool_name TEXT,
            tool_calls TEXT,
            timestamp REAL NOT NULL,
            active INTEGER NOT NULL DEFAULT 1,
            compacted INTEGER NOT NULL DEFAULT 0,
            display_kind TEXT
        );
        """
    )
    if with_meta:
        conn.execute("CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT)")
    if with_fts:
        conn.executescript(
            """
            CREATE VIRTUAL TABLE messages_fts USING fts5(
                content,
                tool_name,
                tool_calls,
                content='messages',
                content_rowid='id'
            );
            CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
                INSERT INTO messages_fts(rowid, content, tool_name, tool_calls)
                VALUES (new.id, new.content, new.tool_name, new.tool_calls);
            END;
            """
        )
    conn.commit()
    return conn


def _add_session(
    conn: sqlite3.Connection,
    sid: str,
    *,
    source: str = "local",
    title: str | None = None,
    model: str = "demo-model",
    started_at: float = 1000.0,
    ended_at: float | None = None,
    end_reason: str | None = None,
    parent_session_id: str | None = None,
    last_activity_at: float | None = None,
    archived: int = 0,
) -> None:
    conn.execute(
        "INSERT INTO sessions (id, source, model, parent_session_id, started_at, ended_at, "
        "end_reason, title, last_activity_at, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            sid,
            source,
            model,
            parent_session_id,
            started_at,
            ended_at,
            end_reason,
            title,
            last_activity_at,
            archived,
        ),
    )


def _add_message(
    conn: sqlite3.Connection,
    sid: str,
    content: str,
    *,
    role: str = "assistant",
    timestamp: float = 1001.0,
    active: int = 1,
    compacted: int = 0,
    display_kind: str | None = None,
    tool_name: str | None = None,
    tool_calls: str | None = None,
) -> int:
    cur = conn.execute(
        "INSERT INTO messages (session_id, role, content, tool_name, tool_calls, timestamp, "
        "active, compacted, display_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (sid, role, content, tool_name, tool_calls, timestamp, active, compacted, display_kind),
    )
    return int(cur.lastrowid)


def test_explain_query_plan_streams_rowid_desc_without_bm25_or_temp_btree(tmp_path):
    db_path = tmp_path / "state.db"
    conn = _create_db(db_path)
    _add_session(conn, "sess-1", title="Demo")
    _add_message(conn, "sess-1", "gateway configuration checklist")
    conn.commit()
    conn.close()

    ro = ss._open_readonly(db_path)
    try:
        plan = [
            row[3]
            for row in ro.execute(
                "EXPLAIN QUERY PLAN "
                "SELECT m.id, m.session_id FROM messages_fts "
                "JOIN messages m ON m.id = messages_fts.rowid "
                "JOIN sessions s ON s.id = m.session_id "
                "WHERE messages_fts MATCH ? AND (m.active = 1 OR m.compacted = 1) "
                "AND COALESCE(m.display_kind, '') <> 'hidden' "
                "ORDER BY messages_fts.rowid DESC",
                ('"gateway"',),
            ).fetchall()
        ]
    finally:
        ro.close()

    joined = " | ".join(plan)
    assert "INDEX 192:M3" in joined or "messages_fts" in joined
    assert "INDEX 32:M3" not in joined
    assert "TEMP B-TREE" not in joined.upper()


def test_bounded_query_count_holds_win_against_n_plus_1(tmp_path, monkeypatch):
    db_path = tmp_path / "state.db"
    conn = _create_db(db_path)
    for i in range(40):
        sid = f"sess-{i:03d}"
        _add_session(conn, sid, title=f"Chat {i}", started_at=1000.0 + i, last_activity_at=2000.0 + i)
        for j in range(10):
            _add_message(conn, sid, f"repeated gateway message {i}-{j}", timestamp=2000.0 + i + j * 0.01)
    conn.commit()
    conn.close()

    executed: list[str] = []
    real_open = ss._open_readonly

    def traced_open(path: Path) -> sqlite3.Connection:
        c = real_open(path)
        c.set_trace_callback(executed.append)
        return c

    monkeypatch.setattr(ss, "_open_readonly", traced_open)
    result = ss.search_sessions_for_db(db_path, "gateway", limit=15, exclude_sources=("tool", "subagent", "delegate"))

    assert result["bridge"] == {"version": 1}
    assert len(result["results"]) == 15
    # Exclude SQLite internal FTS5 shadow-table statements (prefixed with '-- ') and PRAGMAs.
    top_level = [
        q
        for q in executed
        if not q.startswith("-- ")
        and not q.strip().upper().startswith("PRAGMA")
        and "messages_fts_config" not in q
    ]
    # Pre-check (2) + covering id check (1) + Phase 1 stream (1) + Phase 2 batch metadata & snippet (3) = 7
    assert len(top_level) <= 8, f"too many top-level SQLite queries ({len(top_level)}): {top_level}"
    assert not any("FROM sessions WHERE id =" in q for q in top_level), "unexpected N+1 session query"
    # Most recent sessions surface first (rowid DESC).
    assert result["results"][0]["session_id"] == "sess-039"
    assert ">>>gateway<<<" in result["results"][0]["snippet"].lower()


def test_visibility_rules_and_archived_flag_match_hermes(tmp_path):
    db_path = tmp_path / "state.db"
    conn = _create_db(db_path)
    _add_session(conn, "visible-live", source="local", title="Live chat", archived=0)
    _add_message(conn, "visible-live", "alpha marker in active row", role="user", active=1, compacted=0)

    _add_session(conn, "visible-compacted", source="local", title="Compacted chat", archived=1)
    _add_message(conn, "visible-compacted", "alpha marker in compacted row", role="assistant", active=0, compacted=1)

    _add_session(conn, "hidden-rewound", source="local", title="Rewound chat")
    _add_message(conn, "hidden-rewound", "alpha marker rewound", active=0, compacted=0)

    _add_session(conn, "hidden-display-kind", source="local", title="Hidden scaffolding")
    _add_message(conn, "hidden-display-kind", "alpha marker hidden", active=1, display_kind="hidden")

    for excluded_src in ("tool", "subagent", "delegate"):
        _add_session(conn, f"excl-{excluded_src}", source=excluded_src, title=f"Worker {excluded_src}")
        _add_message(conn, f"excl-{excluded_src}", "alpha marker inside worker")

    conn.commit()
    conn.close()

    out = ss.search_sessions_for_db(
        db_path,
        "alpha marker",
        limit=30,
        exclude_sources=("tool", "subagent", "delegate"),
    )
    by_id = {row["session_id"]: row for row in out["results"]}
    assert set(by_id) == {"visible-live", "visible-compacted"}
    assert by_id["visible-live"]["archived"] is False
    assert by_id["visible-live"]["role"] == "user"
    assert by_id["visible-compacted"]["archived"] is True
    assert by_id["visible-compacted"]["role"] == "assistant"


def test_compression_lineage_dedupes_to_tip_while_branches_stay_separate(tmp_path):
    db_path = tmp_path / "state.db"
    conn = _create_db(db_path)
    # Compression chain: seg-1 -> seg-2 (tip)
    _add_session(
        conn,
        "seg-1",
        title="Original title",
        started_at=100.0,
        ended_at=200.0,
        end_reason="compression",
    )
    _add_session(
        conn,
        "seg-2",
        title="Current tip title",
        parent_session_id="seg-1",
        started_at=200.0,
        last_activity_at=350.0,
        archived=1,
    )
    _add_message(conn, "seg-1", "nebula keyword from earlier segment", timestamp=150.0)
    _add_message(conn, "seg-2", "nebula keyword repeated in tip", timestamp=300.0)

    # User branch off a non-compressed parent stays independent.
    _add_session(conn, "parent-open", title="Parent chat", started_at=100.0, ended_at=None, end_reason=None)
    _add_session(conn, "branch-child", title="Branch chat", parent_session_id="parent-open", started_at=250.0)
    _add_message(conn, "parent-open", "nebula keyword in parent", timestamp=120.0)
    _add_message(conn, "branch-child", "nebula keyword in branch", timestamp=260.0)

    conn.commit()
    conn.close()

    out = ss.search_sessions_for_db(db_path, "nebula", limit=30)
    ids = [r["session_id"] for r in out["results"]]
    assert ids.count("seg-2") == 1
    assert "seg-1" not in ids
    assert "parent-open" in ids
    assert "branch-child" in ids

    seg_hit = next(r for r in out["results"] if r["session_id"] == "seg-2")
    assert seg_hit["lineage_root"] == "seg-1"
    assert seg_hit["title"] == "Current tip title"
    assert seg_hit["archived"] is True


def test_multi_word_exact_phrase_precedes_scattered_words_and_prefix_backfills(tmp_path):
    db_path = tmp_path / "state.db"
    conn = _create_db(db_path)
    _add_session(conn, "sess-phrase", title="Phrase", started_at=100.0)
    _add_message(conn, "sess-phrase", "saw a white flash on startup", timestamp=110.0)

    _add_session(conn, "sess-scattered", title="Scattered", started_at=200.0)
    _add_message(conn, "sess-scattered", "white screen followed later by a flash", timestamp=210.0)

    _add_session(conn, "sess-partial", title="Partial", started_at=300.0)
    _add_message(conn, "sess-partial", "nimble scheduler updated", timestamp=310.0)

    conn.commit()
    conn.close()

    out = ss.search_sessions_for_db(db_path, "white flash", limit=10)
    assert [r["session_id"] for r in out["results"]] == ["sess-phrase", "sess-scattered"]
    assert out["results"][0]["exact"] is True
    assert out["results"][1]["exact"] is False

    # Partial word backfill preserves recall when exact misses.
    partial = ss.search_sessions_for_db(db_path, "nimb", limit=10)
    assert [r["session_id"] for r in partial["results"]] == ["sess-partial"]
    assert ">>>nimble<<<" in partial["results"][0]["snippet"].lower()


def test_direct_id_and_title_supplement_matches(tmp_path):
    db_path = tmp_path / "state.db"
    conn = _create_db(db_path)
    _add_session(conn, "local-abcd1234", title="Unrelated body", started_at=100.0)
    _add_message(conn, "local-abcd1234", "nothing here")

    _add_session(conn, "sess-titled", title="Deploy checklist", started_at=200.0)
    _add_message(conn, "sess-titled", "completely unrelated body")
    conn.commit()
    conn.close()

    by_id = ss.search_sessions_for_db(db_path, "abcd1234", limit=10)
    assert [r["session_id"] for r in by_id["results"]] == ["local-abcd1234"]
    assert by_id["results"][0]["role"] is None

    by_title = ss.search_sessions_for_db(db_path, "Deploy checklist", limit=10)
    assert [r["session_id"] for r in by_title["results"]] == ["sess-titled"]
    assert by_title["results"][0]["role"] is None


@pytest.mark.parametrize(
    "query",
    [
        "",
        "   ",
        '"foo"',
        "a-b",
        "foo:bar",
        "OR NOT NEAR",
        "NEAR/3",
        "***",
        '"unmatched quote',
        "a+b (c) [d] {e} ^f $g ~5",
        "café 🚀",
        "🔥",
        "'; DROP TABLE messages; --",
        "x" * 600,
    ],
)
def test_adversarial_and_special_fts5_queries_never_error(tmp_path, query):
    db_path = tmp_path / "dir with #hash" / "state.db"
    conn = _create_db(db_path)
    _add_session(conn, "sess-1", title="Café 🚀")
    _add_message(conn, "sess-1", "a-b foo:bar OR NOT NEAR café rocket")
    conn.commit()
    conn.close()

    out = ss.search_sessions_for_db(db_path, query, limit=10)
    assert out["bridge"] == {"version": 1}
    assert isinstance(out["results"], list)


def test_readonly_connection_refuses_writes(tmp_path):
    db_path = tmp_path / "state.db"
    conn = _create_db(db_path)
    conn.close()

    ro = ss._open_readonly(db_path)
    try:
        with pytest.raises(sqlite3.OperationalError):
            ro.execute("INSERT INTO sessions (id, source, started_at) VALUES ('x', 'local', 1.0)")
    finally:
        ro.close()


def test_fallback_conditions_missing_fts_stale_fts_and_cjk(tmp_path):
    no_fts = tmp_path / "no_fts.db"
    _create_db(no_fts, with_fts=False).close()
    with pytest.raises(ss.FallbackRequired) as exc_info:
        ss.search_sessions_for_db(no_fts, "hello")
    assert exc_info.value.reason == "fts_unavailable"

    stale_db = tmp_path / "stale.db"
    c = _create_db(stale_db)
    c.execute("INSERT INTO state_meta (key, value) VALUES ('fts_stale', '1')")
    c.commit()
    c.close()
    with pytest.raises(ss.FallbackRequired) as exc_info:
        ss.search_sessions_for_db(stale_db, "hello")
    assert exc_info.value.reason == "fts_stale"

    ok_db = tmp_path / "ok.db"
    _create_db(ok_db).close()
    with pytest.raises(ss.FallbackRequired) as exc_info:
        ss.search_sessions_for_db(ok_db, "日本語の検索")
    assert exc_info.value.reason == "cjk_query"

    # Fresh profile with no state.db yet returns empty results (no error).
    empty = ss.search_sessions_for_db(tmp_path / "missing.db", "hello")
    assert empty == {"bridge": {"version": 1}, "results": []}

    # Older DB missing required sessions columns falls back cleanly instead of crashing.
    old_db = tmp_path / "old_schema.db"
    oc = sqlite3.connect(old_db)
    oc.executescript(
        """
        CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, content TEXT);
        CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id');
        """
    )
    oc.commit()
    oc.close()
    with pytest.raises(ss.FallbackRequired) as exc_info:
        ss.search_sessions_for_db(old_db, "hello")
    assert exc_info.value.reason == "schema_incompatible"


def test_http_handler_auth_profile_isolation_fallback_and_install(tmp_path):
    db_a = tmp_path / "profile-a" / "state.db"
    c_a = _create_db(db_a)
    _add_session(c_a, "sess-a", title="Alpha")
    _add_message(c_a, "sess-a", "sharedterm only in profile alpha")
    c_a.commit()
    c_a.close()

    db_b = tmp_path / "profile-b" / "state.db"
    c_b = _create_db(db_b)
    _add_session(c_b, "sess-b", title="Beta")
    _add_message(c_b, "sess-b", "sharedterm only in profile beta")
    c_b.commit()
    c_b.close()

    class FakeAdapter:
        def __init__(self, db_path: Path | None, *, with_auth: bool = True):
            self._db_path = db_path
            if not with_auth:
                self._check_auth = None  # type: ignore[assignment]

        def _check_auth(self, request):
            return getattr(request, "denied", None)

        async def _ensure_store_async(self):
            return SimpleNamespace(scope=SimpleNamespace(db_path=self._db_path)) if self._db_path else None

        def _store_beside(self, base):
            return base

        def _http_route_table(self):
            return [("GET", "/health", None)]

    assert ss.install(FakeAdapter) is True
    assert ss.install(FakeAdapter) is True  # idempotent
    adapter_a = FakeAdapter(db_a)
    routes = adapter_a._http_route_table()
    search_routes = [r for r in routes if r[0] == "GET" and r[1] == ss.ROUTE_PATH]
    assert len(search_routes) == 1
    handler = search_routes[0][2]

    # Fail closed when auth helper missing.
    no_auth = FakeAdapter(db_a, with_auth=False)
    resp = asyncio.run(ss.handle_session_search(no_auth, SimpleNamespace(query={"q": "sharedterm"})))
    assert resp.status == 503

    # Rejects unauthorized request.
    denied = SimpleNamespace(status=401, text='{"error":"unauthorized"}')
    resp = asyncio.run(handler(SimpleNamespace(query={"q": "sharedterm"}, denied=denied)))
    assert resp.status == 401

    # Profile isolation: profile A sees only sess-a; profile B sees only sess-b.
    resp_a = asyncio.run(handler(SimpleNamespace(query={"q": "sharedterm"})))
    assert resp_a.status == 200
    assert [r["session_id"] for r in _body(resp_a)["results"]] == ["sess-a"]

    adapter_b = FakeAdapter(db_b)
    handler_b = [r[2] for r in adapter_b._http_route_table() if r[1] == ss.ROUTE_PATH][0]
    resp_b = asyncio.run(handler_b(SimpleNamespace(query={"q": "sharedterm"})))
    assert resp_b.status == 200
    assert [r["session_id"] for r in _body(resp_b)["results"]] == ["sess-b"]

    # CJK and missing store answer 501 fallback_required.
    resp_cjk = asyncio.run(handler(SimpleNamespace(query={"q": "中文"})))
    assert resp_cjk.status == 501
    assert _body(resp_cjk)["error"]["code"] == "fallback_required"

    resp_no_store = asyncio.run(ss.handle_session_search(FakeAdapter(None), SimpleNamespace(query={"q": "hello"})))
    assert resp_no_store.status == 501

    # Invalid limit answers 400.
    resp_bad_limit = asyncio.run(handler(SimpleNamespace(query={"q": "sharedterm", "limit": "abc"})))
    assert resp_bad_limit.status == 400


def test_plugin_rpc_session_search_uses_hermes_home_and_reports_fallback(tmp_path, monkeypatch):
    home = tmp_path / "profile-home"
    db_path = home / "state.db"
    c = _create_db(db_path)
    _add_session(c, "sess-rpc", title="RPC hit")
    _add_message(c, "sess-rpc", "fast bridge search works")
    c.commit()
    c.close()

    monkeypatch.setenv("HERMES_HOME", str(home))
    out = plugin_rpc.rpc_session_search({"q": "fast bridge", "limit": 10, "exclude_sources": "tool,subagent"})
    assert out["bridge"] == {"version": 1}
    assert [r["session_id"] for r in out["results"]] == ["sess-rpc"]
    assert out["results"][0]["exact"] is True

    fb = plugin_rpc.rpc_session_search({"q": "日本語"})
    assert fb["fallback"] is True
    assert fb["reason"] == "cjk_query"

    with pytest.raises(ValueError):
        plugin_rpc.rpc_session_search({"q": "fast", "limit": 0})
