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
