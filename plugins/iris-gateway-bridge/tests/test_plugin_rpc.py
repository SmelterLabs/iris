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
    for mod_name in ("approvals", "model_chain", "account_pool", "session_titles", "plugin_rpc"):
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
