"""Tests for the iris_models DelegationProvider in delegation_models.py."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

_PLUGIN_DIR = Path(__file__).resolve().parents[1]


def _load_module():
    spec = importlib.util.spec_from_file_location(
        "iris_bridge_delegation_models",
        _PLUGIN_DIR / "delegation_models.py",
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


CATALOG = [
    {
        "slug": "provider-alpha",
        "authenticated": True,
        "models": ["model-fast", "model-deep", "shared-model"],
    },
    {
        "slug": "provider-beta",
        "authenticated": True,
        "models": ["beta-reasoner", "shared-model"],
    },
    {
        "slug": "provider-signedout",
        "authenticated": False,
        "models": ["offline-model"],
    },
]


def test_task_parameters_are_deterministic_and_non_reserved():
    mod = _load_module()
    provider = mod.IrisModelsDelegationProvider(catalog_loader=lambda: CATALOG)
    params_a = provider.task_parameters({"model": "model-fast"})
    params_b = provider.task_parameters({"model": "beta-reasoner"})
    assert params_a == params_b
    assert set(params_a.keys()) == {"target_model", "reasoning_effort"}
    assert "model" not in params_a
    assert "provider" not in params_a


def test_omitted_target_model_inherits_default_delegation_config():
    mod = _load_module()
    provider = mod.IrisModelsDelegationProvider(catalog_loader=lambda: CATALOG)
    route = provider.route_task(
        {"goal": "inspect repo"},
        {"provider": "provider-alpha", "model": "model-fast"},
    )
    assert route == {"provider": "provider-alpha", "model": "model-fast"}

    route_effort = provider.route_task(
        {"goal": "inspect repo", "reasoning_effort": "high"},
        {"provider": "provider-alpha", "model": "model-fast"},
    )
    assert route_effort["reasoning_effort"] == "high"


def test_resolves_bare_and_qualified_models_and_strips_prefix():
    mod = _load_module()
    provider = mod.IrisModelsDelegationProvider(catalog_loader=lambda: CATALOG)

    r1 = provider.route_task({"target_model": "beta-reasoner"}, {})
    assert r1 == {"provider": "provider-beta", "model": "beta-reasoner", "label": "beta-reasoner"}

    r2 = provider.route_task({"target_model": "@model:provider-beta/shared-model", "reasoning_effort": "medium"}, {})
    assert r2 == {
        "provider": "provider-beta",
        "model": "shared-model",
        "label": "shared-model",
        "reasoning_effort": "medium",
    }


def test_fails_closed_on_ambiguous_unauthenticated_or_unknown_models():
    mod = _load_module()
    provider = mod.IrisModelsDelegationProvider(catalog_loader=lambda: CATALOG)

    with pytest.raises(mod.DelegationRouteError, match="multiple configured providers"):
        provider.route_task({"target_model": "shared-model"}, {})

    with pytest.raises(mod.DelegationRouteError, match="not signed in"):
        provider.route_task({"target_model": "offline-model"}, {})

    with pytest.raises(mod.DelegationRouteError, match="not available"):
        provider.route_task({"target_model": "nonexistent-model"}, {})


def test_install_delegation_provider_registers_when_supported():
    mod = _load_module()
    registered = []

    class FakeCtx:
        def register_delegation_provider(self, provider):
            registered.append(provider)

    assert mod.install_delegation_provider(FakeCtx()) is True
    assert len(registered) == 1
    assert registered[0].name == "iris_models"
    assert mod.install_delegation_provider(object()) is False


def test_default_catalog_loader_uses_inventory_load_picker_context(monkeypatch):
    import sys
    import types

    mod = _load_module()
    sentinel_ctx = object()
    seen_calls = []

    fake_inventory = types.ModuleType("hermes_cli.inventory")
    setattr(fake_inventory, "load_picker_context", lambda: sentinel_ctx)

    def fake_build(ctx, **kwargs):
        seen_calls.append((ctx, kwargs))
        return {"providers": CATALOG}

    setattr(fake_inventory, "build_model_options_payload", fake_build)
    fake_pkg = types.ModuleType("hermes_cli")
    setattr(fake_pkg, "inventory", fake_inventory)

    monkeypatch.setitem(sys.modules, "hermes_cli", fake_pkg)
    monkeypatch.setitem(sys.modules, "hermes_cli.inventory", fake_inventory)

    provider = mod.IrisModelsDelegationProvider()
    assert provider.is_available() is True
    rows = mod._default_catalog_loader()
    assert rows == CATALOG
    assert seen_calls == [
        (
            sentinel_ctx,
            {"explicit_only": False, "include_unconfigured": False, "refresh": False},
        )
    ]


def test_is_available_fails_closed_when_catalog_api_missing(monkeypatch):
    import sys
    import types

    mod = _load_module()
    broken_inventory = types.ModuleType("hermes_cli.inventory")
    fake_pkg = types.ModuleType("hermes_cli")
    setattr(fake_pkg, "inventory", broken_inventory)

    monkeypatch.setitem(sys.modules, "hermes_cli", fake_pkg)
    monkeypatch.setitem(sys.modules, "hermes_cli.inventory", broken_inventory)
    monkeypatch.delitem(sys.modules, "hermes_cli.model_switch_providers", raising=False)

    provider = mod.IrisModelsDelegationProvider()
    assert provider.is_available() is False
