"""Tests for sub-agent default model & reasoning effort in delegation_defaults.py
and service_tier stripping in delegation_models.py.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

_PLUGIN_DIR = Path(__file__).resolve().parents[1]


def _load(name: str, filename: str):
    path = _PLUGIN_DIR / filename
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


dd = _load("iris_gateway_bridge_delegation_defaults", "delegation_defaults.py")
dm = _load("iris_gateway_bridge_delegation_models_st", "delegation_models.py")


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


def _run(coro):
    return asyncio.run(coro)


class FakeRequest:
    def __init__(self, body=None, broken=False):
        self._body = body
        self._broken = broken

    async def json(self):
        if self._broken:
            raise ValueError("not json")
        return self._body


class OpenAdapter:
    def _check_auth(self, request):
        return None


class ClosedAdapter:
    def _check_auth(self, request):
        return SimpleNamespace(status=401, text='{"error":"denied"}')


class FakeAccess:
    """In-memory stand-in for a profile's config.yaml."""

    def __init__(
        self,
        config=None,
        *,
        writable: bool = True,
        fail_read: bool = False,
        fail_write: bool = False,
    ):
        self.config = dict(config or {})
        self.writable = writable
        self.fail_read = fail_read
        self.fail_write = fail_write

    def read_delegation(self):
        if self.fail_read:
            raise RuntimeError("secret token inside /workspace/private/config.yaml")
        delegation = self.config.get("delegation")
        return dict(delegation) if isinstance(delegation, dict) else {}

    def write_delegation(self, requested):
        if self.fail_write:
            raise PermissionError("managed config is read-only: /workspace/private/config.yaml")
        self.config = dd.apply_delegation_defaults(self.config, requested)
        return self.read_delegation()

    def can_write(self):
        return self.writable


# --------------------------------------------------------------------------- 4 combinations


@pytest.mark.parametrize(
    "payload,expected",
    [
        # 1. Inherit model + inherit effort
        (
            {"provider": None, "model": None, "reasoning_effort": None},
            {"provider": None, "model": None, "reasoning_effort": None},
        ),
        # 2. Inherit model + pinned effort
        (
            {"provider": None, "model": None, "reasoning_effort": "low"},
            {"provider": None, "model": None, "reasoning_effort": "low"},
        ),
        # 3. Pinned model + inherit effort
        (
            {"provider": "provider-alpha", "model": "alpha-small", "reasoning_effort": None},
            {"provider": "provider-alpha", "model": "alpha-small", "reasoning_effort": None},
        ),
        # 4. Pinned model + pinned effort
        (
            {"provider": "provider-beta", "model": "beta-one", "reasoning_effort": "xhigh"},
            {"provider": "provider-beta", "model": "beta-one", "reasoning_effort": "xhigh"},
        ),
    ],
)
def test_all_four_model_and_effort_combinations_round_trip(payload, expected):
    access = FakeAccess(
        {
            "delegation": {
                "backend": "iris_models",
                "provider": "provider-alpha",
                "model": "alpha-large",
                "reasoning_effort": "medium",
            }
        }
    )
    put_resp = _run(dd.handle_put_defaults(OpenAdapter(), FakeRequest(payload), access))
    assert put_resp.status == 200
    put_body = _body(put_resp)
    assert put_body == {
        "api_version": 1,
        "provider": expected["provider"],
        "model": expected["model"],
        "reasoning_effort": expected["reasoning_effort"],
        "writable": True,
        "custom_endpoint": False,
    }

    get_resp = _run(dd.handle_get_defaults(OpenAdapter(), FakeRequest(), access))
    assert get_resp.status == 200
    assert _body(get_resp) == put_body


def test_accepts_every_valid_hermes_effort_level():
    access = FakeAccess()
    for effort in ("none", "minimal", "low", "medium", "high", "xhigh", "max"):
        result = dd.write_delegation_defaults(
            {"provider": None, "model": None, "reasoning_effort": effort.upper()},
            access=access,
        )
        assert result["reasoning_effort"] == effort


# --------------------------------------------------------------------------- stale endpoint cleanup


def test_provider_change_clears_stale_endpoint_and_key_fields():
    access = FakeAccess(
        {
            "delegation": {
                "backend": "iris_models",
                "provider": "provider-alpha",
                "model": "alpha-large",
                "base_url": "https://alpha.example.test/v1",
                "api_mode": "responses",
                "api_key": "sk-secret-alpha",
                "max_concurrent_children": 4,
            }
        }
    )
    dd.write_delegation_defaults(
        {"provider": "provider-beta", "model": "beta-one", "reasoning_effort": "medium"},
        access=access,
    )
    delegation = access.config["delegation"]
    assert delegation["provider"] == "provider-beta"
    assert delegation["model"] == "beta-one"
    assert delegation["reasoning_effort"] == "medium"
    assert "base_url" not in delegation
    assert "api_mode" not in delegation
    assert "api_key" not in delegation
    assert delegation["backend"] == "iris_models"
    assert delegation["max_concurrent_children"] == 4


def test_clearing_provider_back_to_inherit_clears_stale_endpoint_and_key_fields():
    access = FakeAccess(
        {
            "delegation": {
                "backend": "default",
                "provider": "provider-alpha",
                "model": "alpha-large",
                "base_url": "https://alpha.example.test/v1",
                "api_mode": "chat_completions",
                "api_key": "sk-secret-alpha",
            }
        }
    )
    result = dd.write_delegation_defaults(
        {"provider": None, "model": None, "reasoning_effort": "low"},
        access=access,
    )
    assert result["provider"] is None
    assert result["model"] is None
    assert result["reasoning_effort"] == "low"
    delegation = access.config["delegation"]
    assert "provider" not in delegation
    assert "model" not in delegation
    assert "base_url" not in delegation
    assert "api_mode" not in delegation
    assert "api_key" not in delegation
    assert delegation["backend"] == "default"


def test_keeping_same_provider_preserves_provider_endpoint_fields():
    access = FakeAccess(
        {
            "delegation": {
                "provider": "provider-alpha",
                "model": "alpha-large",
                "base_url": "https://alpha.example.test/v1",
                "api_mode": "responses",
                "api_key": "sk-secret-alpha",
            }
        }
    )
    dd.write_delegation_defaults(
        {"provider": "PROVIDER-ALPHA", "model": "alpha-small", "reasoning_effort": "high"},
        access=access,
    )
    delegation = access.config["delegation"]
    assert delegation["base_url"] == "https://alpha.example.test/v1"
    assert delegation["api_mode"] == "responses"
    assert delegation["api_key"] == "sk-secret-alpha"


def test_custom_endpoint_without_provider_is_reported_and_preserved_on_null_provider_write():
    access = FakeAccess(
        {
            "delegation": {
                "backend": "default",
                "model": "local-custom-model",
                "base_url": "http://127.0.0.1:9000/v1",
                "api_mode": "chat_completions",
                "api_key": "sk-custom-local-secret",
            }
        }
    )
    read_result = dd.read_delegation_defaults(access=access)
    assert read_result == {
        "api_version": 1,
        "provider": None,
        "model": None,
        "reasoning_effort": None,
        "writable": True,
        "custom_endpoint": True,
    }
    serialized = json.dumps(read_result)
    assert "sk-custom-local-secret" not in serialized
    assert "127.0.0.1:9000" not in serialized

    # A write with provider=None (e.g. effort-only update) must not erase the custom endpoint.
    write_result = dd.write_delegation_defaults(
        {"provider": None, "model": None, "reasoning_effort": "low"},
        access=access,
    )
    assert write_result == {
        "api_version": 1,
        "provider": None,
        "model": None,
        "reasoning_effort": "low",
        "writable": True,
        "custom_endpoint": True,
    }
    delegation = access.config["delegation"]
    assert delegation["model"] == "local-custom-model"
    assert delegation["base_url"] == "http://127.0.0.1:9000/v1"
    assert delegation["api_mode"] == "chat_completions"
    assert delegation["api_key"] == "sk-custom-local-secret"
    assert delegation["reasoning_effort"] == "low"
    assert "provider" not in delegation

    # A config with base_url alone and no provider is also reported as custom_endpoint.
    base_url_only = FakeAccess({"delegation": {"base_url": "http://127.0.0.1:9001/v1"}})
    assert dd.read_delegation_defaults(access=base_url_only)["custom_endpoint"] is True


# --------------------------------------------------------------------------- preservation & non-leakage


def test_preserves_untouched_delegation_keys_and_never_leaks_secrets():
    access = FakeAccess(
        {
            "model": {"provider": "provider-alpha", "default": "alpha-large"},
            "delegation": {
                "backend": "iris_models",
                "backends": {"model_map": {"fast": "beta-one"}},
                "fallback_providers": [{"provider": "provider-gamma", "model": "gamma-one"}],
                "max_concurrent_children": 6,
                "provider": "provider-alpha",
                "model": "alpha-small",
                "reasoning_effort": "low",
                "api_key": "super-secret-value",
                "base_url": "https://internal.example.test/v1",
                "api_mode": "responses",
            },
        }
    )
    read_result = dd.read_delegation_defaults(access=access)
    serialized = json.dumps(read_result)
    assert read_result == {
        "api_version": 1,
        "provider": "provider-alpha",
        "model": "alpha-small",
        "reasoning_effort": "low",
        "writable": True,
        "custom_endpoint": False,
    }
    assert "super-secret-value" not in serialized
    assert "internal.example.test" not in serialized
    assert "api_key" not in serialized
    assert "base_url" not in serialized

    write_result = dd.write_delegation_defaults(
        {"provider": "provider-alpha", "model": "alpha-large", "reasoning_effort": "high"},
        access=access,
    )
    assert "super-secret-value" not in json.dumps(write_result)
    assert access.config["model"] == {"provider": "provider-alpha", "default": "alpha-large"}
    assert access.config["delegation"]["backend"] == "iris_models"
    assert access.config["delegation"]["backends"] == {"model_map": {"fast": "beta-one"}}
    assert access.config["delegation"]["fallback_providers"] == [
        {"provider": "provider-gamma", "model": "gamma-one"}
    ]
    assert access.config["delegation"]["max_concurrent_children"] == 6


def test_read_failure_does_not_leak_exception_text():
    resp = _run(dd.handle_get_defaults(OpenAdapter(), FakeRequest(), FakeAccess(fail_read=True)))
    assert resp.status == 500
    body = _body(resp)
    assert body["error"]["type"] == "iris_bridge_error"
    assert "secret token" not in json.dumps(body)
    assert "/workspace/private" not in json.dumps(body)


# --------------------------------------------------------------------------- managed-install read-only


def test_managed_install_readonly_returns_writable_false_and_409_on_write():
    access = FakeAccess(
        {"delegation": {"provider": "provider-alpha", "model": "alpha-small"}},
        writable=False,
    )
    get_resp = _run(dd.handle_get_defaults(OpenAdapter(), FakeRequest(), access))
    assert get_resp.status == 200
    assert _body(get_resp)["writable"] is False

    put_resp = _run(
        dd.handle_put_defaults(
            OpenAdapter(),
            FakeRequest({"provider": "provider-beta", "model": "beta-one", "reasoning_effort": "low"}),
            access,
        )
    )
    assert put_resp.status == 409
    assert _body(put_resp)["error"]["code"] == "delegation_write_readonly"
    assert access.config["delegation"]["provider"] == "provider-alpha"


def test_write_exception_returns_409_without_leaking_host_paths():
    access = FakeAccess(fail_write=True)
    put_resp = _run(
        dd.handle_put_defaults(
            OpenAdapter(),
            FakeRequest({"provider": "provider-beta", "model": "beta-one", "reasoning_effort": None}),
            access,
        )
    )
    assert put_resp.status == 409
    body = _body(put_resp)
    assert body["error"]["code"] == "delegation_write_failed"
    assert "/workspace/private" not in json.dumps(body)


def test_hermes_config_access_respects_managed_install_guards(monkeypatch):
    fake_cfg = types.ModuleType("hermes_cli.config")
    setattr(fake_cfg, "load_config", lambda: {})
    setattr(fake_cfg, "save_config", lambda cfg: None)
    setattr(fake_cfg, "is_managed", lambda: True)
    fake_pkg = types.ModuleType("hermes_cli")
    setattr(fake_pkg, "config", fake_cfg)

    monkeypatch.setitem(sys.modules, "hermes_cli", fake_pkg)
    monkeypatch.setitem(sys.modules, "hermes_cli.config", fake_cfg)
    monkeypatch.delenv("HERMES_MANAGED_CONFIG", raising=False)

    access = dd.HermesConfigAccess()
    assert access.can_write() is False
    assert dd.read_delegation_defaults(access=access)["writable"] is False
    with pytest.raises(dd.DelegationDefaultsError) as excinfo:
        dd.write_delegation_defaults(
            {"provider": "provider-alpha", "model": "alpha-small", "reasoning_effort": None},
            access=access,
        )
    assert excinfo.value.status == 409

    setattr(fake_cfg, "is_managed", lambda: False)
    assert access.can_write() is True

    setattr(fake_cfg, "user_config_ignored", lambda: True)
    assert access.can_write() is False
    setattr(fake_cfg, "user_config_ignored", lambda: False)
    assert access.can_write() is True

    setattr(fake_cfg, "is_managed_config", lambda: True)
    assert access.can_write() is False
    setattr(fake_cfg, "is_managed_config", lambda: False)
    assert access.can_write() is True

    monkeypatch.setenv("HERMES_MANAGED_CONFIG", "1")
    assert access.can_write() is False


# --------------------------------------------------------------------------- validation & auth


@pytest.mark.parametrize(
    "bad_payload,expected_code",
    [
        ("not-a-dict", "invalid_payload"),
        ({"provider": "provider-alpha", "model": None}, "incomplete_model"),
        ({"provider": "provider-alpha", "model": "   "}, "incomplete_model"),
        ({"provider": None, "model": "alpha-small"}, "incomplete_model"),
        ({"provider": 123, "model": "alpha-small"}, "invalid_model"),
        ({"provider": "provider-alpha", "model": "bad\nmodel"}, "invalid_model"),
        ({"provider": "a" * 201, "model": "alpha-small"}, "invalid_model"),
        ({"provider": None, "model": None, "reasoning_effort": "turbo"}, "invalid_reasoning_effort"),
        ({"provider": None, "model": None, "reasoning_effort": 5}, "invalid_reasoning_effort"),
    ],
)
def test_validation_rejects_half_set_models_and_invalid_efforts(bad_payload, expected_code):
    access = FakeAccess({"delegation": {"provider": "provider-alpha", "model": "alpha-small"}})
    resp = _run(dd.handle_put_defaults(OpenAdapter(), FakeRequest(bad_payload), access))
    assert resp.status == 400
    assert _body(resp)["error"]["code"] == expected_code
    assert access.config["delegation"] == {"provider": "provider-alpha", "model": "alpha-small"}


def test_rejects_malformed_json_and_enforces_gateway_auth():
    access = FakeAccess()
    bad_json = _run(dd.handle_put_defaults(OpenAdapter(), FakeRequest(broken=True), access))
    assert bad_json.status == 400
    assert _body(bad_json)["error"]["code"] == "invalid_json"

    closed = ClosedAdapter()
    assert _run(dd.handle_get_defaults(closed, FakeRequest(), access)).status == 401
    assert _run(dd.handle_put_defaults(closed, FakeRequest({}), access)).status == 401
    assert _run(dd.handle_get_defaults(object(), FakeRequest(), access)).status == 503


def test_install_routes_registers_get_and_put_idempotently():
    class Adapter:
        def _check_auth(self, request):
            return None

        def _http_route_table(self):
            return [("GET", "/health", lambda request: None)]

    access = FakeAccess({"delegation": {"provider": "provider-alpha", "model": "alpha-small"}})
    assert dd.install_routes(Adapter, access) is True
    assert dd.install_routes(Adapter, access) is True
    assert dd.install_routes(None) is False

    adapter = Adapter()
    routes = adapter._http_route_table()
    methods = [(row[0], row[1]) for row in routes]
    assert methods.count(("GET", dd.DEFAULTS_ROUTE)) == 1
    assert methods.count(("PUT", dd.DEFAULTS_ROUTE)) == 1

    get_handler = next(row[2] for row in routes if (row[0], row[1]) == ("GET", dd.DEFAULTS_ROUTE))
    assert _body(_run(get_handler(FakeRequest())))["model"] == "alpha-small"


# --------------------------------------------------------------------------- delegation_models.py fix


def test_delegation_models_drops_service_tier_on_base_passthrough():
    provider = dm.IrisModelsDelegationProvider(catalog_loader=lambda: [])
    base_config = {
        "provider": "provider-alpha",
        "model": "alpha-small",
        "reasoning_effort": "low",
        "service_tier": "priority",
    }
    route = provider.route_task({"goal": "summarize docs"}, base_config)
    assert route == {
        "provider": "provider-alpha",
        "model": "alpha-small",
        "reasoning_effort": "low",
    }
    assert "service_tier" not in route
    # Original config dict must not be mutated.
    assert base_config["service_tier"] == "priority"
