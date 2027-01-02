"""Tests for WS plugin-rpc-v1 handlers in ``plugin_rpc.py``."""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

import pytest


def _load_plugin_pkg():
    pkg_dir = Path(__file__).resolve().parent.parent
    pkg_name = "iris_gateway_bridge_rpc_test"
    if pkg_name not in sys.modules:
        pkg = types.ModuleType(pkg_name)
        pkg.__path__ = [str(pkg_dir)]
        sys.modules[pkg_name] = pkg
    for mod_name in (
        "bridge_info",
        "bridge_update",
        "approvals",
        "model_chain",
        "delegation_defaults",
        "tool_routes",
        "account_pool",
        "session_titles",
        "plugin_rpc",
    ):
        full = f"{pkg_name}.{mod_name}"
        if full not in sys.modules:
            spec = importlib.util.spec_from_file_location(full, pkg_dir / f"{mod_name}.py")
            assert spec is not None and spec.loader is not None
            mod = importlib.util.module_from_spec(spec)
            sys.modules[full] = mod
            spec.loader.exec_module(mod)
    return (
        sys.modules[f"{pkg_name}.plugin_rpc"],
        sys.modules[f"{pkg_name}.account_pool"],
        sys.modules[f"{pkg_name}.model_chain"],
    )


def test_install_rpc_registers_every_method_and_skips_when_absent():
    plugin_rpc, _, _ = _load_plugin_pkg()
    assert plugin_rpc.install_rpc(object()) == 0

    registered: dict[str, object] = {}

    class FakeCtx:
        def register_rpc(self, name, handler):
            registered[name] = handler

    count = plugin_rpc.install_rpc(FakeCtx())
    assert count == len(plugin_rpc.RPC_METHODS)
    assert "approvals" in registered
    assert "account_pool_priority" in registered
    assert "model_fallback_set" in registered
    assert "delegation_defaults_get" in registered
    assert "delegation_defaults_set" in registered
    assert "tool_routes_get" in registered
    assert "tool_routes_set" in registered
    assert "title_generate" in registered
    assert "subagent_continue" in registered
    assert "hermes_update" in registered


def test_account_pool_rpc_validates_params_and_delegates(monkeypatch):
    plugin_rpc, account_pool, _ = _load_plugin_pkg()

    pool = {
        "provider-alpha": [
            {"id": "cred-1", "label": "Primary", "auth_type": "oauth", "priority": 0},
            {"id": "cred-2", "label": "Backup", "auth_type": "oauth", "priority": 1},
        ]
    }

    def read_pool(provider_id=None):
        if provider_id is None:
            return pool
        return pool.get(provider_id, [])

    def write_pool(provider_id, entries, **_kw):
        pool[provider_id] = list(entries)
        return pool[provider_id]

    monkeypatch.setattr(account_pool, "_load_hermes_auth", lambda: (read_pool, write_pool))

    listed = plugin_rpc.rpc_account_pool_list({})
    assert listed["providers"][0]["provider"] == "provider-alpha"

    promoted = plugin_rpc.rpc_account_pool_priority({"provider": "provider-alpha", "id": "cred-2"})
    assert promoted["accounts"][0]["id"] == "cred-2"

    renamed = plugin_rpc.rpc_account_pool_label(
        {"provider": "provider-alpha", "id": "cred-2", "label": "Secondary"}
    )
    assert any(a["label"] == "Secondary" for a in renamed["accounts"])

    reordered = plugin_rpc.rpc_account_pool_order(
        {"provider": "provider-alpha", "order": ["cred-1", "cred-2"]}
    )
    assert [a["id"] for a in reordered["accounts"]] == ["cred-1", "cred-2"]

    reset = plugin_rpc.rpc_account_pool_reset({"provider": "provider-alpha"})
    assert len(reset["accounts"]) == 2

    with pytest.raises(ValueError):
        plugin_rpc.rpc_account_pool_priority({"provider": "provider-alpha"})


def test_model_fallback_rpc_round_trips(monkeypatch):
    plugin_rpc, _, model_chain = _load_plugin_pkg()
    stored = [{"provider": "provider-alpha", "model": "model-a"}]

    class FakeAccess:
        def read_chain(self):
            return list(stored)

        def write_chain(self, req):
            stored[:] = list(req)
            return list(stored)

        def can_write(self):
            return True

    monkeypatch.setattr(model_chain, "HermesConfigAccess", lambda: FakeAccess())

    got = plugin_rpc.rpc_model_fallback_get({})
    assert got["chain"] == [{"provider": "provider-alpha", "model": "model-a"}]
    assert got["bridge"]["write"] is True

    updated = plugin_rpc.rpc_model_fallback_set(
        {"chain": [{"provider": "provider-beta", "model": "model-b"}]}
    )
    assert updated["chain"] == [{"provider": "provider-beta", "model": "model-b"}]


def test_delegation_defaults_rpc_round_trips(monkeypatch):
    plugin_rpc, _, _ = _load_plugin_pkg()
    delegation_defaults = sys.modules["iris_gateway_bridge_rpc_test.delegation_defaults"]
    config = {"delegation": {"backend": "iris_models"}}

    class FakeAccess:
        def read_delegation(self):
            return dict(config.get("delegation") or {})

        def write_delegation(self, req):
            nonlocal config
            config = delegation_defaults.apply_delegation_defaults(config, req)
            return self.read_delegation()

        def can_write(self):
            return True

    monkeypatch.setattr(delegation_defaults, "HermesConfigAccess", lambda: FakeAccess())

    got = plugin_rpc.rpc_delegation_defaults_get({})
    assert got == {
        "api_version": 1,
        "provider": None,
        "model": None,
        "reasoning_effort": None,
        "writable": True,
        "custom_endpoint": False,
    }

    updated = plugin_rpc.rpc_delegation_defaults_set(
        {"provider": "provider-alpha", "model": "alpha-small", "reasoning_effort": "low"}
    )
    assert updated == {
        "api_version": 1,
        "provider": "provider-alpha",
        "model": "alpha-small",
        "reasoning_effort": "low",
        "writable": True,
        "custom_endpoint": False,
    }


def test_tool_routes_rpc_round_trips(monkeypatch):
    plugin_rpc, _, _ = _load_plugin_pkg()
    tool_routes = sys.modules["iris_gateway_bridge_rpc_test.tool_routes"]
    config = {
        "tool_routes": [
            {
                "name": "other_route",
                "enabled": True,
                "provider": "provider-gamma",
                "model": "gamma-one",
            }
        ]
    }

    class FakeAccess:
        def read_routes(self):
            return list(config.get("tool_routes") or [])

        def write_computer_use(self, req):
            nonlocal config
            config = tool_routes.apply_computer_use_route(config, req)
            return self.read_routes()

        def can_write(self):
            return True

        def is_supported(self):
            return True

        def discover_scopes(self):
            return {
                "toolsets": [{"name": "browser", "enabled": True}],
                "mcp_servers": [{"name": "workstation", "enabled": True}],
            }

    monkeypatch.setattr(tool_routes, "HermesConfigAccess", lambda: FakeAccess())

    got = plugin_rpc.rpc_tool_routes_get({})
    assert got == {
        "api_version": 1,
        "supported": True,
        "writable": True,
        "computer_use": None,
        "available_scopes": {
            "toolsets": [{"name": "browser", "enabled": True}],
            "mcp_servers": [{"name": "workstation", "enabled": True}],
        },
    }

    updated = plugin_rpc.rpc_tool_routes_set(
        {
            "computer_use": {
                "enabled": True,
                "provider": "provider-alpha",
                "model": "alpha-gui",
                "reasoning_effort": "medium",
                "toolsets": ["browser", "computer_use"],
                "mcp_servers": ["workstation"],
                "tools": [],
                "exit_tools": ["release_workstation"],
                "min_calls": 2,
                "exit_after_non_matching_rounds": 3,
            }
        }
    )
    assert updated["computer_use"] == {
        "name": "computer_use",
        "enabled": True,
        "provider": "provider-alpha",
        "model": "alpha-gui",
        "reasoning_effort": "medium",
        "toolsets": ["browser", "computer_use"],
        "mcp_servers": ["workstation"],
        "tools": [],
        "exit_tools": ["release_workstation"],
        "min_calls": 2,
        "exit_after_non_matching_rounds": 3,
    }
    assert [r["name"] for r in config["tool_routes"]] == ["other_route", "computer_use"]


def test_subagents_list_rpc_reads_lineage_and_merges_compression_segments(tmp_path, monkeypatch):
    import json
    import sqlite3

    plugin_rpc, _, _ = _load_plugin_pkg()
    db_path = tmp_path / "state.db"
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            source TEXT,
            model TEXT,
            model_config TEXT,
            title TEXT,
            started_at REAL,
            ended_at REAL,
            end_reason TEXT,
            parent_session_id TEXT,
            message_count INTEGER DEFAULT 0,
            tool_call_count INTEGER DEFAULT 0,
            input_tokens INTEGER DEFAULT 0,
            output_tokens INTEGER DEFAULT 0
        );
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT,
            role TEXT,
            content TEXT
        );
        """
    )
    # Parent conversation compressed from root-1 -> root-2.
    conn.execute(
        "INSERT INTO sessions VALUES (?, 'local', 'model-parent', '{}', 'Main', 100.0, 150.0, 'compression', NULL, 10, 2, 100, 50)",
        ("root-1",),
    )
    conn.execute(
        "INSERT INTO sessions VALUES (?, 'local', 'model-parent', '{}', 'Main', 150.0, NULL, NULL, 'root-1', 4, 1, 50, 20)",
        ("root-2",),
    )
    # Subagent A spawned from root-1, rotated by compression across two segments.
    conn.execute(
        "INSERT INTO sessions VALUES (?, 'subagent', 'model-alpha', ?, '', 110.0, 130.0, 'compression', 'root-1', 3, 2, 200, 80)",
        ("child-a-1", json.dumps({"_delegate_from": "root-1", "_subagent_id": "sub-a", "provider": "prov-a"})),
    )
    conn.execute(
        "INSERT INTO sessions VALUES (?, 'subagent', 'model-alpha', ?, '', 130.0, 145.0, 'completed', 'child-a-1', 2, 1, 100, 40)",
        ("child-a-2", json.dumps({"_delegate_from": "root-1", "_subagent_id": "sub-a", "provider": "prov-a"})),
    )
    conn.execute(
        "INSERT INTO messages (session_id, role, content) VALUES (?, 'user', ?)",
        ("child-a-1", "Audit the transport layer"),
    )
    # Subagent B spawned from root-2 and interrupted.
    conn.execute(
        "INSERT INTO sessions VALUES (?, 'subagent', 'model-beta', ?, 'Check tests', 160.0, 170.0, 'interrupted', 'root-2', 1, 0, 50, 10)",
        ("child-b", json.dumps({"_delegate_from": "root-2", "_subagent_id": "sub-b"})),
    )
    # Unrelated session's subagent must not leak.
    conn.execute(
        "INSERT INTO sessions VALUES (?, 'local', 'model-parent', '{}', 'Other', 200.0, NULL, NULL, NULL, 1, 0, 0, 0)",
        ("other-1",),
    )
    conn.execute(
        "INSERT INTO sessions VALUES (?, 'subagent', 'model-gamma', ?, 'Secret', 210.0, 220.0, 'completed', 'other-1', 1, 0, 0, 0)",
        ("child-other", json.dumps({"_delegate_from": "other-1", "_subagent_id": "sub-other"})),
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    result = plugin_rpc.rpc_subagents_list({"session_id": "root-2"})
    assert result["session_id"] == "root-2"
    subs = result["subagents"]
    assert [s["subagent_id"] for s in subs] == ["sub-a", "sub-b"]
    assert subs[0]["child_session_id"] == "child-a-2"
    assert subs[0]["goal"] == "Audit the transport layer"
    assert subs[0]["model"] == "model-alpha"
    assert subs[0]["provider"] == "prov-a"
    assert subs[0]["status"] == "completed"
    assert subs[0]["tool_count"] == 3
    assert subs[0]["input_tokens"] == 300
    assert subs[0]["output_tokens"] == 120
    assert subs[1]["status"] == "interrupted"
    assert subs[1]["goal"] == "Check tests"

    with pytest.raises(ValueError):
        plugin_rpc.rpc_subagents_list({})


def _create_subagents_schema(conn, *, with_parent_index: bool = True, parent_index_name: str = "idx_sessions_parent") -> None:
    conn.executescript(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            source TEXT,
            model TEXT,
            model_config TEXT,
            title TEXT,
            started_at REAL,
            ended_at REAL,
            end_reason TEXT,
            parent_session_id TEXT,
            message_count INTEGER DEFAULT 0,
            tool_call_count INTEGER DEFAULT 0,
            input_tokens INTEGER DEFAULT 0,
            output_tokens INTEGER DEFAULT 0
        );
        CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT,
            role TEXT,
            content TEXT
        );
        CREATE INDEX idx_sessions_source ON sessions(source);
        CREATE INDEX idx_sessions_source_id ON sessions(source, id);
        CREATE INDEX idx_messages_session_id ON messages(session_id, id);
        """
    )
    if with_parent_index:
        conn.execute(f"CREATE INDEX {parent_index_name} ON sessions(parent_session_id)")


def test_subagents_list_uses_parent_index_recursive_cte_and_avoids_full_scan(tmp_path, monkeypatch):
    import json
    import sqlite3

    plugin_rpc, _, _ = _load_plugin_pkg()
    db_path = tmp_path / "state.db"
    conn = sqlite3.connect(db_path)
    _create_subagents_schema(conn, with_parent_index=True)

    # Parent with zero children and a compressed parent with nested grandchildren.
    conn.execute(
        "INSERT INTO sessions VALUES ('p-zero', 'api_server', 'model-p', '{}', 'Zero', 10.0, NULL, NULL, NULL, 1, 0, 0, 0)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('p-comp-1', 'api_server', 'model-p', '{}', 'Comp', 20.0, 30.0, 'compression', NULL, 2, 0, 0, 0)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('p-comp-2', 'api_server', 'model-p', '{}', 'Comp', 31.0, NULL, NULL, 'p-comp-1', 2, 0, 0, 0)"
    )
    # Subagent 1: compressed across 2 segments, spawns grandchild and great-grandchild.
    conn.execute(
        "INSERT INTO sessions VALUES ('sub-c1', 'subagent', 'model-a', ?, 'Child 1', 21.0, 25.0, 'compression', 'p-comp-1', 3, 2, 100, 40)",
        (json.dumps({"_delegate_from": "p-comp-1", "_subagent_id": "sa-1", "provider": "prov-a"}),),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('sub-c1-seg2', 'subagent', 'model-a', ?, 'Child 1', 26.0, 29.0, 'completed', 'sub-c1', 2, 3, 50, 20)",
        (json.dumps({"_subagent_id": "sa-1", "provider": "prov-a"}),),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('sub-gc1', 'subagent', 'model-b', ?, 'Grandchild', 27.0, 28.0, 'completed', 'sub-c1-seg2', 1, 1, 30, 10)",
        (json.dumps({"_delegate_from": "sub-c1-seg2", "_subagent_id": "sa-gc1", "provider": "prov-b"}),),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('sub-ggc1', 'subagent', 'model-c', ?, 'Great-grandchild', 27.5, 27.9, 'completed', 'sub-gc1', 1, 1, 10, 5)",
        (json.dumps({"_delegate_from": "sub-gc1", "_subagent_id": "sa-ggc1"}),),
    )
    # Subagent 2: direct child of compressed parent segment 2.
    conn.execute(
        "INSERT INTO sessions VALUES ('sub-c2', 'subagent', 'model-a', ?, 'Child 2', 35.0, 36.0, 'completed', 'p-comp-2', 1, 1, 20, 10)",
        (json.dumps({"_delegate_from": "p-comp-2", "_subagent_id": "sa-2"}),),
    )
    # 200 unrelated subagents that must never be fetched or JSON-parsed.
    bulk = [
        (
            f"other-sub-{i}",
            "subagent",
            "model-x",
            json.dumps({"_delegate_from": f"other-p-{i // 5}", "_subagent_id": f"other-sa-{i}"}),
            f"Other {i}",
            100.0 + i,
            101.0 + i,
            "completed",
            f"other-p-{i // 5}",
            1,
            1,
            10,
            10,
        )
        for i in range(200)
    ]
    conn.executemany("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", bulk)
    conn.commit()
    conn.close()

    # Capture exact SQL statements and count json.loads calls during real RPC execution.
    traced_sql: list[str] = []
    json_calls = 0
    orig_connect = plugin_rpc.sqlite3.connect
    orig_loads = plugin_rpc.json.loads

    def tracing_connect(*args, **kwargs):
        c = orig_connect(*args, **kwargs)
        c.set_trace_callback(traced_sql.append)
        return c

    def counting_loads(*args, **kwargs):
        nonlocal json_calls
        json_calls += 1
        return orig_loads(*args, **kwargs)

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(plugin_rpc.sqlite3, "connect", tracing_connect)
    monkeypatch.setattr(plugin_rpc.json, "loads", counting_loads)

    # 0-child chat must not scan or JSON-parse any of the 200 unrelated subagents.
    zero_res = plugin_rpc.rpc_subagents_list({"session_id": "p-zero"})
    assert zero_res["subagents"] == []
    assert json_calls == 0

    # Verify EXPLAIN QUERY PLAN on the exact WITH RECURSIVE SQL executed.
    cte_sqls = [s for s in traced_sql if s.lstrip().upper().startswith("WITH RECURSIVE")]
    assert len(cte_sqls) == 1
    plan_conn = orig_connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        plan_lines = [row[3] for row in plan_conn.execute("EXPLAIN QUERY PLAN " + cte_sqls[0]).fetchall()]
    finally:
        plan_conn.close()
    assert any("SEARCH sessions USING INDEX idx_sessions_parent (parent_session_id=?)" in line for line in plan_lines), plan_lines
    assert any("SEARCH s USING INDEX idx_sessions_parent (parent_session_id=?)" in line for line in plan_lines), plan_lines
    assert not any("idx_sessions_source" in line for line in plan_lines), plan_lines

    # Compressed parent + nested grandchild + great-grandchild: exact parity and bounded JSON parses.
    json_calls = 0
    nested_res = plugin_rpc.rpc_subagents_list({"session_id": "p-comp-2"})
    subs = nested_res["subagents"]
    assert [s["subagent_id"] for s in subs] == ["sa-1", "sa-gc1", "sa-ggc1", "sa-2"]
    assert [(s["subagent_id"], s["parent_id"]) for s in subs] == [
        ("sa-1", None),
        ("sa-gc1", "sa-1"),
        ("sa-ggc1", "sa-gc1"),
        ("sa-2", None),
    ]
    assert subs[0]["child_session_id"] == "sub-c1-seg2"
    assert subs[0]["tool_count"] == 5
    assert subs[0]["input_tokens"] == 150
    assert subs[0]["output_tokens"] == 60
    # Only p-comp-2 (lineage check) + 5 matched subagent rows should be JSON-parsed, never the 200 unrelated rows.
    assert json_calls <= 6

    # Exact field-by-field parity against the unindexed full-scan fallback.
    drop_conn = orig_connect(db_path)
    drop_conn.execute("DROP INDEX idx_sessions_parent")
    drop_conn.commit()
    drop_conn.close()
    fallback_res = plugin_rpc.rpc_subagents_list({"session_id": "p-comp-2"})
    assert nested_res == fallback_res


def test_subagents_list_terminates_on_parent_cycles(tmp_path, monkeypatch):
    import json
    import sqlite3

    plugin_rpc, _, _ = _load_plugin_pkg()
    db_path = tmp_path / "state.db"
    conn = sqlite3.connect(db_path)
    _create_subagents_schema(conn, with_parent_index=True)

    # Self-parent cycle (A -> A).
    conn.execute(
        "INSERT INTO sessions VALUES ('self-a', 'subagent', 'm', ?, 'Self', 10.0, 11.0, 'completed', 'self-a', 1, 1, 10, 5)",
        (json.dumps({"_delegate_from": "self-a", "_subagent_id": "sa-self"}),),
    )
    # 2-node cycle (A -> B -> A).
    conn.execute(
        "INSERT INTO sessions VALUES ('cyc-a', 'subagent', 'm', ?, 'A', 20.0, 21.0, 'completed', 'cyc-b', 1, 1, 10, 5)",
        (json.dumps({"_delegate_from": "cyc-b", "_subagent_id": "sa-a"}),),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('cyc-b', 'subagent', 'm', ?, 'B', 22.0, 23.0, 'completed', 'cyc-a', 1, 1, 10, 5)",
        (json.dumps({"_delegate_from": "cyc-a", "_subagent_id": "sa-b"}),),
    )
    # 2-node cycle with NULL nullable columns (verifies UNION NULL deduplication).
    conn.execute(
        "INSERT INTO sessions VALUES ('null-a', 'subagent', NULL, NULL, NULL, NULL, NULL, NULL, 'null-b', NULL, NULL, NULL, NULL)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('null-b', 'subagent', NULL, NULL, NULL, NULL, NULL, NULL, 'null-a', NULL, NULL, NULL, NULL)"
    )
    # 3-node cycle through a non-subagent root.
    conn.execute(
        "INSERT INTO sessions VALUES ('root-3', 'local', 'm', '{}', 'Root', 1.0, NULL, NULL, 'cyc3-b', 1, 0, 0, 0)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('cyc3-a', 'subagent', 'm', ?, 'A3', 2.0, 3.0, 'completed', 'root-3', 1, 0, 0, 0)",
        (json.dumps({"_delegate_from": "root-3", "_subagent_id": "sa-3a"}),),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('cyc3-b', 'subagent', 'm', ?, 'B3', 4.0, 5.0, 'completed', 'cyc3-a', 1, 0, 0, 0)",
        (json.dumps({"_delegate_from": "cyc3-a", "_subagent_id": "sa-3b"}),),
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    self_subs = plugin_rpc.rpc_subagents_list({"session_id": "self-a"})["subagents"]
    assert [s["subagent_id"] for s in self_subs] == ["sa-self"]
    assert self_subs[0]["parent_id"] is None

    cyc_subs = plugin_rpc.rpc_subagents_list({"session_id": "cyc-a"})["subagents"]
    assert [s["subagent_id"] for s in cyc_subs] == ["sa-a", "sa-b"]

    null_subs = plugin_rpc.rpc_subagents_list({"session_id": "null-a"})["subagents"]
    assert [s["subagent_id"] for s in null_subs] == ["null-a"]

    cyc3_subs = plugin_rpc.rpc_subagents_list({"session_id": "root-3"})["subagents"]
    assert [s["subagent_id"] for s in cyc3_subs] == ["sa-3a", "sa-3b"]


def test_subagents_list_deep_nesting_subagent_root_mixed_sources_and_malformed_json(tmp_path, monkeypatch):
    import json
    import sqlite3

    plugin_rpc, _, _ = _load_plugin_pkg()
    db_path = tmp_path / "state.db"
    conn = sqlite3.connect(db_path)
    _create_subagents_schema(conn, with_parent_index=True)

    # 10-level deep subagent chain.
    conn.execute(
        "INSERT INTO sessions VALUES ('deep-root', 'local', 'm', '{}', 'Deep', 1.0, NULL, NULL, NULL, 1, 0, 0, 0)"
    )
    prev = "deep-root"
    for lvl in range(1, 11):
        sid = f"deep-s{lvl}"
        conn.execute(
            "INSERT INTO sessions VALUES (?, 'subagent', 'm', ?, ?, ?, ?, 'completed', ?, 1, 1, 10, 5)",
            (sid, json.dumps({"_delegate_from": prev, "_subagent_id": f"sa-{lvl}"}), f"Lvl {lvl}", 10.0 + lvl, 20.0 + lvl, prev),
        )
        prev = sid

    # Mixed non-subagent row breaks subagent traversal.
    conn.execute(
        "INSERT INTO sessions VALUES ('mix-root', 'local', 'm', '{}', 'Mix', 100.0, NULL, NULL, NULL, 1, 0, 0, 0)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('mix-s1', 'subagent', 'm', ?, 'S1', 101.0, 102.0, 'completed', 'mix-root', 1, 0, 0, 0)",
        (json.dumps({"_delegate_from": "mix-root", "_subagent_id": "mix-sa1"}),),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('mix-mid', 'local', 'm', '{}', 'Mid', 103.0, 104.0, 'completed', 'mix-s1', 1, 0, 0, 0)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('mix-s2', 'subagent', 'm', ?, 'S2', 105.0, 106.0, 'completed', 'mix-mid', 1, 0, 0, 0)",
        (json.dumps({"_delegate_from": "mix-mid", "_subagent_id": "mix-sa2"}),),
    )

    # Malformed/NULL model_config JSON rows.
    conn.execute(
        "INSERT INTO sessions VALUES ('bad-root', 'local', 'm', '{broken', 'Bad', 200.0, NULL, NULL, NULL, 1, 0, 0, 0)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('bad-c1', 'subagent', 'm', '{not-json', 'C1', 201.0, 202.0, 'completed', 'bad-root', 1, 0, 0, 0)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('bad-c2', 'subagent', 'm', NULL, 'C2', 203.0, 204.0, 'completed', 'bad-root', 1, 0, 0, 0)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('bad-c3', 'subagent', 'm', '[1,2,3]', 'C3', 205.0, 206.0, 'completed', 'bad-root', 1, 0, 0, 0)"
    )

    # Orphan child pointing at a non-existent session_id.
    conn.execute(
        "INSERT INTO sessions VALUES ('orphan-c', 'subagent', 'm', ?, 'Orphan', 300.0, 301.0, 'completed', 'ghost-root', 1, 0, 0, 0)",
        (json.dumps({"_delegate_from": "ghost-root", "_subagent_id": "sa-orphan"}),),
    )
    conn.commit()
    conn.close()

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    deep = plugin_rpc.rpc_subagents_list({"session_id": "deep-root"})["subagents"]
    assert [s["subagent_id"] for s in deep] == [f"sa-{i}" for i in range(1, 11)]
    assert [s["parent_id"] for s in deep] == [None] + [f"sa-{i}" for i in range(1, 10)]

    # Subagent-as-root preserves both itself, its descendants, and its direct parent_id.
    mid = plugin_rpc.rpc_subagents_list({"session_id": "deep-s5"})["subagents"]
    assert [s["subagent_id"] for s in mid] == [f"sa-{i}" for i in range(5, 11)]
    assert mid[0]["parent_id"] == "sa-4"
    assert mid[1]["parent_id"] == "sa-5"

    mix = plugin_rpc.rpc_subagents_list({"session_id": "mix-root"})["subagents"]
    assert [s["subagent_id"] for s in mix] == ["mix-sa1"]

    assert plugin_rpc.rpc_subagents_list({"session_id": "bad-root"})["subagents"] == []
    assert plugin_rpc.rpc_subagents_list({"session_id": "does-not-exist"})["subagents"] == []
    orphan = plugin_rpc.rpc_subagents_list({"session_id": "ghost-root"})["subagents"]
    assert [s["subagent_id"] for s in orphan] == ["sa-orphan"]


def test_subagents_list_resilient_to_missing_parent_index_and_older_schema(tmp_path, monkeypatch):
    import json
    import sqlite3

    plugin_rpc, _, _ = _load_plugin_pkg()

    # 1. Database without idx_sessions_parent falls back cleanly to single scan.
    noindex_dir = tmp_path / "noindex"
    noindex_dir.mkdir()
    conn = sqlite3.connect(noindex_dir / "state.db")
    _create_subagents_schema(conn, with_parent_index=False)
    conn.execute(
        "INSERT INTO sessions VALUES ('r1', 'local', 'm', '{}', 'R1', 1.0, NULL, NULL, NULL, 1, 0, 0, 0)"
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('c1', 'subagent', 'm', ?, 'C1', 2.0, 3.0, 'completed', 'r1', 1, 1, 10, 5)",
        (json.dumps({"_delegate_from": "r1", "_subagent_id": "sa-1"}),),
    )
    conn.execute(
        "INSERT INTO sessions VALUES ('gc1', 'subagent', 'm', ?, 'GC1', 4.0, 5.0, 'completed', 'c1', 1, 1, 10, 5)",
        (json.dumps({"_delegate_from": "c1", "_subagent_id": "sa-gc1"}),),
    )
    conn.commit()
    conn.close()

    traced_sql: list[str] = []
    orig_connect = plugin_rpc.sqlite3.connect

    def tracing_connect(*args, **kwargs):
        c = orig_connect(*args, **kwargs)
        c.set_trace_callback(traced_sql.append)
        return c

    monkeypatch.setenv("HERMES_HOME", str(noindex_dir))
    monkeypatch.setattr(plugin_rpc.sqlite3, "connect", tracing_connect)
    res = plugin_rpc.rpc_subagents_list({"session_id": "r1"})
    assert [s["subagent_id"] for s in res["subagents"]] == ["sa-1", "sa-gc1"]
    assert not any(s.lstrip().upper().startswith("WITH RECURSIVE") for s in traced_sql)

    # 2. Older schema missing parent_session_id column returns empty list without crashing.
    old_dir = tmp_path / "old_schema"
    old_dir.mkdir()
    conn = sqlite3.connect(old_dir / "state.db")
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT)")
    conn.execute("INSERT INTO sessions VALUES ('r1', 'local', 'Old')")
    conn.commit()
    conn.close()
    monkeypatch.setenv("HERMES_HOME", str(old_dir))
    assert plugin_rpc.rpc_subagents_list({"session_id": "r1"})["subagents"] == []

    # 3. Empty database without sessions table returns empty list without crashing.
    empty_dir = tmp_path / "empty"
    empty_dir.mkdir()
    conn = sqlite3.connect(empty_dir / "state.db")
    conn.execute("CREATE TABLE other (id INTEGER)")
    conn.commit()
    conn.close()
    monkeypatch.setenv("HERMES_HOME", str(empty_dir))
    assert plugin_rpc.rpc_subagents_list({"session_id": "r1"})["subagents"] == []


def test_rpc_approvals_reports_bridge_version_and_fingerprint(monkeypatch):
    plugin_rpc, _, _ = _load_plugin_pkg()
    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: None)
    payload = plugin_rpc.rpc_approvals({})
    assert payload["approvals"] == []
    bridge = payload["bridge"]
    assert bridge["version"] == 1
    assert isinstance(bridge["plugin_version"], str) and bridge["plugin_version"]
    assert isinstance(bridge["fingerprint"], str) and len(bridge["fingerprint"]) == 64


def _install_fake_continuation(monkeypatch, continue_fn):
    agent_pkg = types.ModuleType("agent")
    subagents_pkg = types.ModuleType("agent.subagents")
    continuation_mod = types.ModuleType("agent.subagents.continuation")
    continuation_mod.continue_subagent = continue_fn
    monkeypatch.setitem(sys.modules, "agent", agent_pkg)
    monkeypatch.setitem(sys.modules, "agent.subagents", subagents_pkg)
    monkeypatch.setitem(sys.modules, "agent.subagents.continuation", continuation_mod)


def test_subagent_continue_validates_params_and_uses_session_id_kwarg(monkeypatch):
    plugin_rpc, _, _ = _load_plugin_pkg()
    for bad in (
        {},
        {"session_id": "s1", "subagent_id": "sub-1"},
        {"session_id": "s1", "subagent_id": "sub-1", "text": "   "},
        {"session_id": "s1", "subagent_id": "", "text": "hello"},
        {"session_id": 123, "subagent_id": "sub-1", "text": "hello"},
        {"session_id": "s1", "subagent_id": "sub-1", "text": 42},
    ):
        with pytest.raises(ValueError):
            plugin_rpc.rpc_subagent_continue(bad)

    calls = []

    def fake_continue(sub_id, message, parent_agent, *, background, auto=False):
        calls.append((sub_id, message, parent_agent, background, auto))
        return '{"status":"dispatched","delegation_id":"del-kwarg"}'

    _install_fake_continuation(monkeypatch, fake_continue)

    parent = object()

    class FakeLive:
        route = "agent:main:local:sess-kw"
        source = None

    class FakeAuthority:
        profile_id = "default"
        sessions = {"sess-kw": FakeLive()}

        def agent(self, ref):
            return parent if ref.session_id == "sess-kw" else None

    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: FakeAuthority())

    res = plugin_rpc.rpc_subagent_continue(
        {"subagent_id": "sub-1", "text": "Follow up"}, session_id="sess-kw"
    )
    assert res == {
        "status": "dispatched",
        "subagent_id": "sub-1",
        "delegation_id": "del-kwarg",
        "text": "Follow up",
    }
    assert calls == [("sub-1", "Follow up", parent, True, False)]


def test_subagent_continue_returns_unsupported_when_hermes_lacks_continuation(monkeypatch):
    plugin_rpc, _, _ = _load_plugin_pkg()
    monkeypatch.setitem(sys.modules, "agent.subagents.continuation", None)

    res = plugin_rpc.rpc_subagent_continue(
        {"session_id": "sess-1", "subagent_id": "sub-1", "text": "Check step 2"}
    )
    assert res == {
        "status": "unsupported",
        "subagent_id": "sub-1",
        "text": "Check step 2",
        "reason": "This Hermes version does not support continuing finished sub-agents.",
    }


def test_subagent_continue_live_parent_isolates_context_and_routes_session_vars(monkeypatch):
    import contextvars
    import json

    plugin_rpc, _, _ = _load_plugin_pkg()

    bound_var = contextvars.ContextVar("test_session_id", default="caller-original")
    recorded_vars = {}
    calls = []

    gw_pkg = types.ModuleType("gateway")
    ctx_mod = types.ModuleType("gateway.session_context")

    def fake_reset():
        bound_var.set("reset")

    def fake_set(**kwargs):
        recorded_vars.update(kwargs)
        bound_var.set(kwargs.get("session_id", ""))
        return []

    ctx_mod.reset_session_vars = fake_reset
    ctx_mod.set_session_vars = fake_set
    monkeypatch.setitem(sys.modules, "gateway", gw_pkg)
    monkeypatch.setitem(sys.modules, "gateway.session_context", ctx_mod)

    def fake_continue(sub_id, message, parent_agent, **kwargs):
        calls.append((sub_id, message, parent_agent, kwargs, bound_var.get()))
        return json.dumps({"status": "dispatched", "delegation_id": "del-live-1", "subagent_ids": [sub_id]})

    _install_fake_continuation(monkeypatch, fake_continue)

    class FakePlatform:
        value = "local"

    class FakeSource:
        platform = FakePlatform()
        chat_id = "sess-live"
        chat_type = "dm"
        thread_id = ""
        user_id = "alex"
        user_name = "Alex"
        scope_id = ""

    class FakeLive:
        route = "agent:main:local:sess-live"
        source = FakeSource()

    parent = object()

    class FakeAuthority:
        profile_id = "default"
        sessions = {"sess-live": FakeLive()}

        def agent(self, ref):
            return parent

    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: FakeAuthority())

    res = plugin_rpc.rpc_subagent_continue(
        {"session_id": "sess-live", "subagent_id": "sub-alpha", "text": "Please check the diff"}
    )
    assert res == {
        "status": "dispatched",
        "subagent_id": "sub-alpha",
        "delegation_id": "del-live-1",
        "text": "Please check the diff",
    }
    assert len(calls) == 1
    assert calls[0][0] == "sub-alpha"
    assert calls[0][1] == "Please check the diff"
    assert calls[0][2] is parent
    assert calls[0][3] == {"background": True}
    assert calls[0][4] == "sess-live"
    assert recorded_vars["session_id"] == "sess-live"
    assert recorded_vars["session_key"] == "agent:main:local:sess-live"
    assert recorded_vars["async_delivery"] is True
    # ContextVar changes inside the copied context must never leak to the caller.
    assert bound_var.get() == "caller-original"


def test_subagent_continue_stand_in_parent_for_evicted_and_stored_sessions(tmp_path, monkeypatch):
    import json
    import sqlite3

    plugin_rpc, _, _ = _load_plugin_pkg()

    # Create a profile state.db holding a stored session that is not loaded in authority.sessions.
    db_path = tmp_path / "state.db"
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT)")
    conn.execute("INSERT INTO sessions VALUES ('sess-stored', 'api_server')")
    conn.commit()
    conn.close()

    released = []
    published = []

    class FakeStandIn:
        def __init__(self, route_vars):
            self.route_vars = route_vars
            self.tool_progress_callback = None

        def release_clients(self):
            released.append(self)

    stand_in_calls = []

    gw_pkg = types.ModuleType("gateway")
    auto_mod = types.ModuleType("gateway.run_auto_resume")

    def fake_stand_in_parent(runner, db, hints, source, route_vars, policy):
        stand_in_calls.append((runner, hints, route_vars))
        return FakeStandIn(route_vars)

    auto_mod._stand_in_parent = fake_stand_in_parent
    monkeypatch.setitem(sys.modules, "gateway", gw_pkg)
    monkeypatch.setitem(sys.modules, "gateway.run_auto_resume", auto_mod)

    def fake_continue(sub_id, message, parent_agent, **kwargs):
        assert kwargs == {"background": True}
        cb = getattr(parent_agent, "tool_progress_callback", None)
        if callable(cb):
            cb(None, "Starting", event_type="subagent.start", subagent_id=sub_id)
            cb(None, "ignored token", event_type="subagent.text", subagent_id=sub_id)
        return json.dumps({"status": "dispatched", "delegation_id": "del-standin"})

    _install_fake_continuation(monkeypatch, fake_continue)

    class FakeStream:
        def publish(self, sid, payload, *, event_type, execution):
            published.append((sid, event_type, payload, execution))

    class FakeLive:
        route = "agent:main:local:sess-evicted"
        source = None
        event_stream = FakeStream()
        show_reasoning = False

    runner = object()

    class FakeAuthority:
        profile_id = str(tmp_path)
        sessions = {"sess-evicted": FakeLive()}

        def __init__(self):
            self.runner = runner

        def agent(self, ref):
            return None  # evicted from cache

    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: FakeAuthority())

    # 1. Live session whose cached agent was evicted -> builds stand-in, relays subagent.*, releases clients.
    res_evicted = plugin_rpc.rpc_subagent_continue(
        {"session_id": "sess-evicted", "subagent_id": "sub-e1", "text": "Continue work"}
    )
    assert res_evicted == {
        "status": "dispatched",
        "subagent_id": "sub-e1",
        "delegation_id": "del-standin",
        "text": "Continue work",
    }
    assert len(released) == 1
    assert len(published) == 1
    assert published[0][0] == "sess-evicted"
    assert published[0][1] == "subagent.start"
    assert published[0][3] == {}

    # 2. Stored session not in authority.sessions -> verified in profile state.db, builds stand-in with api_server routing.
    res_stored = plugin_rpc.rpc_subagent_continue(
        {"session_id": "sess-stored", "subagent_id": "sub-s1", "text": "Check again"}
    )
    assert res_stored == {
        "status": "dispatched",
        "subagent_id": "sub-s1",
        "delegation_id": "del-standin",
        "text": "Check again",
    }
    assert len(released) == 2
    assert stand_in_calls[-1][2]["platform"] == "api_server"
    assert stand_in_calls[-1][2]["session_history_delivery"] == "1"
    assert stand_in_calls[-1][2]["async_delivery"] is False


def test_subagent_continue_handles_refusals_ownership_and_missing_authority(tmp_path, monkeypatch):
    import json

    plugin_rpc, _, _ = _load_plugin_pkg()
    responses = iter(
        [
            json.dumps({"error": "No finished subagent 'sub-x' in this conversation's spawn tree can be continued."}),
            json.dumps({"error": "Subagent 'sub-live' is still running: use action='steer' to send it this message."}),
            json.dumps({"error": "Delegation spawning is paused."}),
            json.dumps({"status": "rejected", "note": "Background pool is at capacity."}),
        ]
    )

    def fake_continue(sub_id, message, parent_agent, **kwargs):
        return next(responses)

    _install_fake_continuation(monkeypatch, fake_continue)

    # 1. Inactive authority -> rejected cleanly.
    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: None)
    r0 = plugin_rpc.rpc_subagent_continue({"session_id": "sess-1", "subagent_id": "sub-x", "text": "Hi"})
    assert r0["status"] == "rejected"
    assert "authority" in r0["reason"].lower()

    class FakeLive:
        route = "agent:main:local:sess-owned"
        source = None

    class FakeAuthority:
        profile_id = str(tmp_path)
        sessions = {"sess-owned": FakeLive()}

        def agent(self, ref):
            return object()

    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: FakeAuthority())

    # 2. Session not in this profile -> rejected before calling continue_subagent.
    r_missing = plugin_rpc.rpc_subagent_continue(
        {"session_id": "sess-other-profile", "subagent_id": "sub-x", "text": "Hi"}
    )
    assert r_missing["status"] == "rejected"
    assert "not found" in r_missing["reason"].lower()

    # 3. Not owned / unknown id, still running, spawn paused, capacity note.
    for sub_id, expected_substr in (
        ("sub-x", "no finished subagent"),
        ("sub-live", "still running"),
        ("sub-paused", "paused"),
        ("sub-cap", "capacity"),
    ):
        res = plugin_rpc.rpc_subagent_continue(
            {"session_id": "sess-owned", "subagent_id": sub_id, "text": "Go on"}
        )
        assert res["status"] == "rejected"
        assert res["subagent_id"] == sub_id
        assert res["text"] == "Go on"
        assert expected_substr in res["reason"].lower()


def test_subagent_continue_fails_closed_when_session_routing_cannot_bind(tmp_path, monkeypatch):
    import json
    import sys
    import types

    plugin_rpc, _, _ = _load_plugin_pkg()
    dispatched = []

    def fake_continue(sub_id, message, parent_agent, **kwargs):
        dispatched.append((sub_id, message))
        return json.dumps({"status": "dispatched", "delegation_id": "del-should-not-run"})

    _install_fake_continuation(monkeypatch, fake_continue)

    gw_pkg = types.ModuleType("gateway")
    ctx_mod = types.ModuleType("gateway.session_context")
    ctx_mod.reset_session_vars = lambda: None

    def failing_set_session_vars(**kwargs):
        raise TypeError("set_session_vars() got an unexpected keyword argument 'async_delivery'")

    ctx_mod.set_session_vars = failing_set_session_vars
    monkeypatch.setitem(sys.modules, "gateway", gw_pkg)
    monkeypatch.setitem(sys.modules, "gateway.session_context", ctx_mod)

    class FakeLive:
        route = "agent:main:local:sess-live"
        source = None

    class FakeAuthority:
        profile_id = str(tmp_path)
        sessions = {"sess-live": FakeLive(), "sess-evicted": FakeLive()}
        runner = object()

        def agent(self, ref):
            return object() if getattr(ref, "session_id", ref) == "sess-live" else None

    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: FakeAuthority())

    # Live parent path fails closed without calling continue_subagent.
    r_live = plugin_rpc.rpc_subagent_continue(
        {"session_id": "sess-live", "subagent_id": "sub-1", "text": "Continue"}
    )
    assert r_live["status"] == "rejected"
    assert r_live["subagent_id"] == "sub-1"
    assert r_live["text"] == "Continue"
    assert "routing" in r_live["reason"].lower()
    assert "async_delivery" in r_live["reason"]
    assert dispatched == []

    # Stand-in parent path also fails closed without calling continue_subagent.
    r_standin = plugin_rpc.rpc_subagent_continue(
        {"session_id": "sess-evicted", "subagent_id": "sub-2", "text": "Continue"}
    )
    assert r_standin["status"] == "rejected"
    assert r_standin["subagent_id"] == "sub-2"
    assert "routing" in r_standin["reason"].lower()
    assert dispatched == []


def test_title_generate_rpc_shares_rate_and_concurrency_limits_with_http(tmp_path, monkeypatch):
    import asyncio
    import json
    import time

    plugin_rpc, _, _ = _load_plugin_pkg()
    session_titles = sys.modules["iris_gateway_bridge_rpc_test.session_titles"]

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(session_titles, "MAX_CONCURRENT_TITLES", 1)
    monkeypatch.setattr(session_titles, "MAX_TITLES_PER_WINDOW", 2)
    monkeypatch.setattr(session_titles, "TITLE_RATE_WINDOW_SECONDS", 60.0)
    session_titles._TITLE_LIMITER.reset()

    delay = 0.0

    class FakeHermes:
        def call_llm(self):
            def _call(**_kwargs):
                if delay:
                    time.sleep(delay)
                return types.SimpleNamespace(
                    choices=[types.SimpleNamespace(message=types.SimpleNamespace(content="Refactor cache layer"))],
                    model="alpha-mini",
                    usage={"prompt_tokens": 50, "completion_tokens": 5},
                )

            return _call

        def model_catalog(self):
            return []

    class OpenAdapter:
        def _check_auth(self, _request):
            return None

    class FakeHttpRequest:
        def __init__(self, body):
            self._body = body
            self.path = session_titles.ROUTE_PATH

        async def json(self):
            return self._body

    monkeypatch.setattr(session_titles, "HermesAccess", lambda: FakeHermes())
    payload = {"messages": [{"role": "user", "text": "Please refactor the cache layer"}]}

    async def scenario():
        nonlocal delay
        # 1. Concurrency cap: while one RPC title call is in flight, both a second RPC call and
        # an HTTP title request on the same profile are rejected with 429.
        delay = 0.15
        in_flight = asyncio.create_task(plugin_rpc.rpc_title_generate(payload))
        await asyncio.sleep(0.03)

        with pytest.raises(session_titles.TitleError) as rpc_exc:
            await plugin_rpc.rpc_title_generate(payload)
        assert rpc_exc.value.status == 429
        assert rpc_exc.value.code == "rate_limited"

        http_blocked = await session_titles.handle_generate(OpenAdapter(), FakeHttpRequest(payload))
        assert http_blocked.status == 429
        assert json.loads(http_blocked.text)["error"]["code"] == "rate_limited"

        first = await in_flight
        assert first["title"] == "Refactor cache layer"

        # 2. Shared sliding-window cap: 1st request used via RPC, 2nd succeeds via HTTP (2/2),
        # and a 3rd via RPC is rejected with 429.
        delay = 0.0
        second = await session_titles.handle_generate(OpenAdapter(), FakeHttpRequest(payload))
        assert second.status == 200
        assert json.loads(second.text)["title"] == "Refactor cache layer"

        with pytest.raises(session_titles.TitleError) as window_exc:
            await plugin_rpc.rpc_title_generate(payload)
        assert window_exc.value.status == 429
        assert window_exc.value.code == "rate_limited"

    try:
        asyncio.run(scenario())
    finally:
        session_titles._TITLE_LIMITER.reset()
