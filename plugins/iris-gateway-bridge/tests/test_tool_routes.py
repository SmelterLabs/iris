from __future__ import annotations

import asyncio
import importlib.util
import json
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load_module(filename: str, mod_name: str):
    path = Path(__file__).resolve().parents[1] / filename
    spec = importlib.util.spec_from_file_location(mod_name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


tr = _load_module("tool_routes.py", "iris_gateway_bridge_tool_routes_test")
mc = _load_module("model_chain.py", "iris_gateway_bridge_model_chain_tool_routes_test")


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
    def __init__(
        self,
        config=None,
        *,
        supported=True,
        writable=True,
        scopes=None,
        fail_read=False,
        fail_write=False,
    ):
        self.config = dict(config or {})
        self.supported = supported
        self.writable = writable
        self.scopes = scopes if scopes is not None else {
            "toolsets": [
                {"name": "browser", "enabled": True},
                {"name": "computer_use", "enabled": True},
                {"name": "terminal", "enabled": True},
            ],
            "mcp_servers": [
                {"name": "workstation", "enabled": True},
                {"name": "docs-reader", "enabled": False},
            ],
        }
        self.fail_read = fail_read
        self.fail_write = fail_write

    def read_routes(self):
        if self.fail_read:
            raise RuntimeError("secret config detail from /workspace/private/config.yaml")
        routes = self.config.get("tool_routes")
        return list(routes) if isinstance(routes, list) else []

    def write_computer_use(self, requested):
        if self.fail_write:
            raise RuntimeError("managed config at /workspace/private/config.yaml")
        self.config = tr.apply_computer_use_route(self.config, requested)
        return self.read_routes()

    def can_write(self):
        return self.writable

    def is_supported(self):
        return self.supported

    def discover_scopes(self):
        return self.scopes


# --------------------------------------------------------------------------- read/write & preservation


def test_read_and_write_computer_use_preserves_other_named_tool_routes():
    other_first = {
        "name": "research_loop",
        "enabled": True,
        "provider": "provider-gamma",
        "model": "gamma-research",
        "toolsets": ["web"],
        "min_calls": 2,
        "api_key": "never-touch-other-route-key",
    }
    other_last = {
        "name": "code_loop",
        "enabled": False,
        "provider": "provider-delta",
        "model": "delta-coder",
        "tools": ["apply_patch"],
        "min_calls": 1,
    }
    existing_cu = {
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
        "base_url": "https://private.example.test/v1",
        "api_key": "secret-cu-key",
        "key_env": "CU_SECRET_KEY",
    }
    access = FakeAccess({"tool_routes": [other_first, existing_cu, other_last]})

    read = tr.read_tool_routes(access)
    assert read["api_version"] == 1
    assert read["supported"] is True
    assert read["writable"] is True
    assert read["computer_use"] == {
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
    serialized = json.dumps(read)
    assert "secret-cu-key" not in serialized
    assert "private.example.test" not in serialized
    assert "CU_SECRET_KEY" not in serialized
    assert "never-touch-other-route-key" not in serialized

    # Updating computer_use to a new provider replaces it in-place, clears stale provider keys,
    # and preserves every other named route untouched.
    updated = tr.write_tool_routes(
        {
            "computer_use": {
                "enabled": True,
                "provider": "provider-beta",
                "model": "beta-fast",
                "reasoning_effort": "low",
                "toolsets": ["browser", "computer_use"],
                "mcp_servers": ["workstation"],
                "tools": ["remote_click", "remote_click"],
                "exit_tools": ["release_workstation"],
                "min_calls": 1,
                "exit_after_non_matching_rounds": 4,
            }
        },
        access,
    )
    assert updated["computer_use"]["provider"] == "provider-beta"
    assert updated["computer_use"]["model"] == "beta-fast"
    assert updated["computer_use"]["reasoning_effort"] == "low"
    assert updated["computer_use"]["tools"] == ["remote_click"]
    assert updated["computer_use"]["min_calls"] == 1
    assert updated["computer_use"]["exit_after_non_matching_rounds"] == 4

    stored_routes = access.config["tool_routes"]
    assert [r["name"] for r in stored_routes] == ["research_loop", "computer_use", "code_loop"]
    assert stored_routes[0] == other_first
    assert stored_routes[2] == other_last
    assert "api_key" not in stored_routes[1]
    assert "base_url" not in stored_routes[1]
    assert "key_env" not in stored_routes[1]

    # Removing computer_use (null) keeps other routes intact.
    cleared = tr.write_tool_routes({"computer_use": None}, access)
    assert cleared["computer_use"] is None
    assert access.config["tool_routes"] == [other_first, other_last]


def test_removing_only_computer_use_route_cleans_up_empty_tool_routes_key():
    access = FakeAccess(
        {
            "model": {"default": "alpha-large"},
            "tool_routes": [
                {
                    "name": "computer_use",
                    "enabled": True,
                    "provider": "provider-alpha",
                    "model": "alpha-gui",
                }
            ],
        }
    )
    res = tr.write_tool_routes({"computer_use": None}, access)
    assert res["computer_use"] is None
    assert "tool_routes" not in access.config
    assert access.config["model"] == {"default": "alpha-large"}


def test_disabled_without_model_removes_entry_while_disabled_with_model_preserves_it():
    access = FakeAccess()
    saved_disabled = tr.write_tool_routes(
        {
            "computer_use": {
                "enabled": False,
                "provider": "provider-beta",
                "model": "beta-fast",
                "toolsets": ["browser"],
                "min_calls": 2,
                "exit_after_non_matching_rounds": 3,
            }
        },
        access,
    )
    assert saved_disabled["computer_use"]["enabled"] is False
    assert saved_disabled["computer_use"]["model"] == "beta-fast"

    removed = tr.write_tool_routes(
        {
            "computer_use": {
                "enabled": False,
                "provider": None,
                "model": None,
                "toolsets": [],
                "min_calls": 2,
                "exit_after_non_matching_rounds": 3,
            }
        },
        access,
    )
    assert removed["computer_use"] is None
    assert "tool_routes" not in access.config


def test_omitted_exit_rounds_and_toolsets_preserve_hand_edited_values():
    # User hand-edited exit_after_non_matching_rounds=5 and a custom toolset subset ["browser"].
    access = FakeAccess(
        {
            "tool_routes": [
                {
                    "name": "computer_use",
                    "enabled": True,
                    "provider": "provider-alpha",
                    "model": "alpha-gui",
                    "toolsets": ["browser"],
                    "mcp_servers": [],
                    "tools": [],
                    "exit_tools": [],
                    "min_calls": 2,
                    "exit_after_non_matching_rounds": 5,
                }
            ]
        }
    )

    # Saving from Iris omits exit_after_non_matching_rounds and sends include_builtin_tools=True:
    # hand-edited ["browser"] and exit_after_non_matching_rounds=5 survive intact.
    updated = tr.write_tool_routes(
        {
            "computer_use": {
                "enabled": True,
                "provider": "provider-beta",
                "model": "beta-gui",
                "include_builtin_tools": True,
                "mcp_servers": ["workstation"],
                "tools": [],
                "exit_tools": [],
                "min_calls": 1,
            }
        },
        access,
    )
    assert updated["computer_use"]["toolsets"] == ["browser"]
    assert updated["computer_use"]["exit_after_non_matching_rounds"] == 5
    assert updated["computer_use"]["mcp_servers"] == ["workstation"]
    assert updated["computer_use"]["min_calls"] == 1

    # Hand-edited custom non-builtin toolset survives toggling include_builtin_tools off and back on.
    access.config["tool_routes"][0]["toolsets"] = ["browser", "vision"]
    turned_off = tr.write_tool_routes(
        {
            "computer_use": {
                "enabled": True,
                "provider": "provider-beta",
                "model": "beta-gui",
                "include_builtin_tools": False,
                "mcp_servers": ["workstation"],
                "tools": [],
                "exit_tools": [],
                "min_calls": 1,
            }
        },
        access,
    )
    assert turned_off["computer_use"]["toolsets"] == ["vision"]
    assert turned_off["computer_use"]["exit_after_non_matching_rounds"] == 5

    turned_back_on = tr.write_tool_routes(
        {
            "computer_use": {
                "enabled": True,
                "provider": "provider-beta",
                "model": "beta-gui",
                "include_builtin_tools": True,
                "mcp_servers": ["workstation"],
                "tools": [],
                "exit_tools": [],
                "min_calls": 1,
            }
        },
        access,
    )
    assert turned_back_on["computer_use"]["toolsets"] == ["browser", "computer_use", "vision"]
    assert turned_back_on["computer_use"]["exit_after_non_matching_rounds"] == 5

    # Creating a brand-new entry with include_builtin_tools=True and omitted exit rounds gets defaults.
    fresh_access = FakeAccess()
    created = tr.write_tool_routes(
        {
            "computer_use": {
                "enabled": True,
                "provider": "provider-beta",
                "model": "beta-gui",
                "include_builtin_tools": True,
                "mcp_servers": [],
                "tools": [],
                "exit_tools": [],
                "min_calls": 2,
            }
        },
        fresh_access,
    )
    assert created["computer_use"]["toolsets"] == ["browser", "computer_use"]
    assert created["computer_use"]["exit_after_non_matching_rounds"] == 3

    # Omitting both toolsets and include_builtin_tools preserves existing toolsets as-is.
    access.config["tool_routes"][0]["toolsets"] = ["custom_only"]
    kept = tr.write_tool_routes(
        {
            "computer_use": {
                "enabled": True,
                "provider": "provider-beta",
                "model": "beta-gui",
                "mcp_servers": [],
                "tools": [],
                "exit_tools": [],
                "min_calls": 2,
            }
        },
        access,
    )
    assert kept["computer_use"]["toolsets"] == ["custom_only"]
    assert kept["computer_use"]["exit_after_non_matching_rounds"] == 5


# --------------------------------------------------------------------------- validation


@pytest.mark.parametrize(
    "bad_body,expected_code",
    [
        (None, "invalid_payload"),
        ({}, "invalid_payload"),
        ({"computer_use": "not-an-object"}, "invalid_computer_use"),
        ({"computer_use": {"enabled": "yes", "provider": "p", "model": "m"}}, "invalid_enabled"),
        ({"computer_use": {"enabled": True, "provider": "provider-alpha", "model": None}}, "incomplete_model"),
        ({"computer_use": {"enabled": True, "provider": None, "model": "alpha-gui"}}, "incomplete_model"),
        ({"computer_use": {"enabled": True, "provider": None, "model": None}}, "missing_model"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "reasoning_effort": "turbo"}}, "invalid_reasoning_effort"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "reasoning_effort": 5}}, "invalid_reasoning_effort"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "toolsets": "browser"}}, "invalid_toolsets"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "include_builtin_tools": "yes"}}, "invalid_include_builtin_tools"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "mcp_servers": [123]}}, "invalid_mcp_servers"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "tools": ["bad\nname"]}}, "invalid_tools"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "exit_tools": "release"}}, "invalid_exit_tools"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "min_calls": 0}}, "invalid_min_calls"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "min_calls": 3}}, "invalid_min_calls"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "min_calls": True}}, "invalid_min_calls"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "exit_after_non_matching_rounds": -1}}, "invalid_exit_after_non_matching_rounds"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "exit_after_non_matching_rounds": False}}, "invalid_exit_after_non_matching_rounds"),
        ({"computer_use": {"enabled": True, "provider": "p", "model": "m", "exit_after_non_matching_rounds": 99}}, "invalid_exit_after_non_matching_rounds"),
    ],
)
def test_parse_requested_computer_use_rejects_invalid_inputs(bad_body, expected_code):
    with pytest.raises(tr.ToolRoutesError) as excinfo:
        tr.parse_requested_computer_use(bad_body)
    assert excinfo.value.status == 400
    assert excinfo.value.code == expected_code


# --------------------------------------------------------------------------- core support probe


def test_has_tool_routes_support_fails_open_when_absent_and_detects_module(monkeypatch):
    def missing_import(name, *args, **kwargs):
        raise ModuleNotFoundError(name)

    monkeypatch.setattr(tr.importlib, "import_module", missing_import)
    assert tr.has_tool_routes_support() is False

    # Partial module lacking expected functions also fails open.
    monkeypatch.setattr(tr.importlib, "import_module", lambda name: types.ModuleType(name))
    assert tr.has_tool_routes_support() is False

    # Full Hermes tool_turn_route module reports supported: True.
    fake_mod = types.ModuleType("agent.tool_turn_route")
    fake_mod.after_tool_round = lambda *a, **kw: None
    fake_mod.parse_tool_routes = lambda *a, **kw: []
    monkeypatch.setattr(tr.importlib, "import_module", lambda name: fake_mod)
    assert tr.has_tool_routes_support() is True


def test_read_tool_routes_fails_open_with_supported_false():
    access = FakeAccess(supported=False)
    payload = tr.read_tool_routes(access)
    assert payload["api_version"] == 1
    assert payload["supported"] is False
    assert payload["computer_use"] is None


# --------------------------------------------------------------------------- scope discovery & secrets


def test_discover_available_scopes_uses_hermes_inventory_and_strips_secrets(monkeypatch):
    fake_inv = types.ModuleType("hermes_cli.inventory")

    def fake_list_scopes():
        return {
            "toolsets": [
                {"name": "browser", "enabled": True, "secret_hint": "drop-me"},
                {"name": "computer_use", "enabled": False},
            ],
            "mcp_servers": [
                {
                    "name": "workstation",
                    "enabled": True,
                    "url": "https://secret-mcp.example.test/sse",
                    "headers": {"Authorization": "Bearer super-secret-token"},
                    "env": {"API_KEY": "do-not-leak"},
                },
                {"name": "notes", "enabled": False},
            ],
        }

    fake_inv.list_tool_route_scopes = fake_list_scopes
    monkeypatch.setattr(
        tr.importlib,
        "import_module",
        lambda name: fake_inv if name == "hermes_cli.inventory" else (_ for _ in ()).throw(ModuleNotFoundError(name)),
    )

    scopes = tr.discover_available_scopes()
    assert scopes == {
        "toolsets": [
            {"name": "browser", "enabled": True},
            {"name": "computer_use", "enabled": False},
        ],
        "mcp_servers": [
            {"name": "notes", "enabled": False},
            {"name": "workstation", "enabled": True},
        ],
    }
    raw = json.dumps(scopes)
    assert "super-secret-token" not in raw
    assert "secret-mcp.example.test" not in raw
    assert "do-not-leak" not in raw
    assert "drop-me" not in raw


def test_discover_available_scopes_falls_back_safely_without_inventory_helper(monkeypatch):
    def no_hermes_modules(name, *args, **kwargs):
        raise ModuleNotFoundError(name)

    monkeypatch.setattr(tr.importlib, "import_module", no_hermes_modules)

    config = {
        "mcp_servers": {
            "workstation": {
                "command": "npx",
                "args": ["-y", "workstation-mcp"],
                "env": {"WORKSTATION_TOKEN": "top-secret"},
                "headers": {"X-Api-Key": "header-secret"},
                "url": "https://internal.example.test/mcp",
                "enabled": True,
            },
            "disabled-server": {"disabled": True, "url": "https://blocked.example.test"},
        }
    }
    scopes = tr.discover_available_scopes(config=config)
    assert scopes == {
        "toolsets": [],
        "mcp_servers": [
            {"name": "disabled-server", "enabled": False},
            {"name": "workstation", "enabled": True},
        ],
    }
    raw = json.dumps(scopes)
    assert "top-secret" not in raw
    assert "header-secret" not in raw
    assert "internal.example.test" not in raw
    assert "npx" not in raw


# --------------------------------------------------------------------------- managed-install readonly


def test_managed_readonly_install_refuses_writes(monkeypatch):
    fake_cfg = types.ModuleType("hermes_cli.config")
    fake_cfg.load_config = lambda: {}
    fake_cfg.save_config = lambda cfg: None
    fake_cfg.is_managed = lambda: True

    monkeypatch.setitem(sys.modules, "hermes_cli", types.ModuleType("hermes_cli"))
    monkeypatch.setitem(sys.modules, "hermes_cli.config", fake_cfg)
    access = tr.HermesConfigAccess()
    assert access.can_write() is False

    with pytest.raises(tr.ToolRoutesError) as excinfo:
        tr.write_tool_routes(
            {
                "computer_use": {
                    "enabled": True,
                    "provider": "provider-alpha",
                    "model": "alpha-gui",
                }
            },
            access,
        )
    assert excinfo.value.status == 409
    assert excinfo.value.code == "tool_routes_write_readonly"


def test_env_managed_flag_forces_readonly(monkeypatch):
    fake_cfg = types.ModuleType("hermes_cli.config")
    fake_cfg.load_config = lambda: {}
    fake_cfg.save_config = lambda cfg: None
    fake_cfg.is_managed = lambda: False

    monkeypatch.setitem(sys.modules, "hermes_cli", types.ModuleType("hermes_cli"))
    monkeypatch.setitem(sys.modules, "hermes_cli.config", fake_cfg)
    monkeypatch.setenv("HERMES_MANAGED_CONFIG", "1")
    access = tr.HermesConfigAccess()
    assert access.can_write() is False


def test_http_handlers_enforce_auth_readonly_and_error_redaction():
    access = FakeAccess()
    assert _run(tr.handle_get_tool_routes(ClosedAdapter(), FakeRequest(), access)).status == 401
    assert _run(tr.handle_put_tool_routes(ClosedAdapter(), FakeRequest({"computer_use": None}), access)).status == 401
    assert _run(tr.handle_get_tool_routes(object(), FakeRequest(), access)).status == 503

    read_fail = _run(tr.handle_get_tool_routes(OpenAdapter(), FakeRequest(), FakeAccess(fail_read=True)))
    assert read_fail.status == 500
    assert "/workspace/private" not in json.dumps(_body(read_fail))

    ro_resp = _run(
        tr.handle_put_tool_routes(
            OpenAdapter(),
            FakeRequest(
                {
                    "computer_use": {
                        "enabled": True,
                        "provider": "provider-alpha",
                        "model": "alpha-gui",
                    }
                }
            ),
            FakeAccess(writable=False),
        )
    )
    assert ro_resp.status == 409
    assert _body(ro_resp)["error"]["code"] == "tool_routes_write_readonly"

    write_fail = _run(
        tr.handle_put_tool_routes(
            OpenAdapter(),
            FakeRequest(
                {
                    "computer_use": {
                        "enabled": True,
                        "provider": "provider-alpha",
                        "model": "alpha-gui",
                    }
                }
            ),
            FakeAccess(fail_write=True),
        )
    )
    assert write_fail.status == 409
    assert _body(write_fail)["error"]["code"] == "tool_routes_write_failed"
    assert "/workspace/private" not in json.dumps(_body(write_fail))

    bad_json = _run(tr.handle_put_tool_routes(OpenAdapter(), FakeRequest(broken=True), access))
    assert bad_json.status == 400
    assert _body(bad_json)["error"]["code"] == "invalid_json"


def test_install_routes_registers_get_and_put_once():
    class Adapter:
        def _check_auth(self, request):
            return None

        def _http_route_table(self):
            return [("GET", "/health", lambda request: None)]

    access = FakeAccess()
    assert tr.install_routes(Adapter, access) is True
    assert tr.install_routes(Adapter, access) is True
    assert tr.install_routes(None) is False

    adapter = Adapter()
    routes = adapter._http_route_table()
    paths = [(row[0], row[1]) for row in routes]
    assert paths.count(("GET", tr.TOOL_ROUTES_ROUTE)) == 1
    assert paths.count(("PUT", tr.TOOL_ROUTES_ROUTE)) == 1

    put_handler = next(row[2] for row in routes if (row[0], row[1]) == ("PUT", tr.TOOL_ROUTES_ROUTE))
    get_handler = next(row[2] for row in routes if (row[0], row[1]) == ("GET", tr.TOOL_ROUTES_ROUTE))

    put_resp = _run(
        put_handler(
            FakeRequest(
                {
                    "computer_use": {
                        "enabled": True,
                        "provider": "provider-alpha",
                        "model": "alpha-gui",
                        "reasoning_effort": "medium",
                        "toolsets": ["browser", "computer_use"],
                        "min_calls": 2,
                        "exit_after_non_matching_rounds": 3,
                    }
                }
            )
        )
    )
    assert put_resp.status == 200
    assert _body(put_resp)["computer_use"]["model"] == "alpha-gui"

    get_resp = _run(get_handler(FakeRequest()))
    assert get_resp.status == 200
    assert _body(get_resp)["computer_use"]["model"] == "alpha-gui"


# --------------------------------------------------------------------------- ModelEventRegistry


class FakeAgent:
    def __init__(self, provider, model, status_callback=None):
        self.provider = provider
        self.model = model
        self.status_callback = status_callback


def test_model_event_registry_captures_model_route_without_colliding_with_fallback():
    seen_legacy = []
    clock = iter([200.0, 201.0, 202.0, 203.0])
    registry = mc.ModelEventRegistry(clock=lambda: next(clock))
    # Legacy 2-argument status_callback must not crash when payload= is passed.
    agent = FakeAgent(
        "provider-alpha",
        "alpha-large",
        status_callback=lambda kind, msg: seen_legacy.append((kind, msg)),
    )
    registry.attach(agent, "sess-route-1")

    # 1. Tool route activates.
    agent.provider, agent.model = "provider-beta", "beta-gui"
    agent.status_callback(
        "model_route",
        "Switched to beta-gui (medium) for computer_use",
        payload={
            "kind": "tool_route",
            "route": "computer_use",
            "action": "activated",
            "from": {"provider": "provider-alpha", "model": "alpha-large", "reasoning_effort": "high"},
            "to": {"provider": "provider-beta", "model": "beta-gui", "reasoning_effort": "medium"},
            "reason": "computer_use",
            "secret_field": "never-forwarded",
        },
    )

    # 2. Tool route restores back to primary.
    agent.provider, agent.model = "provider-alpha", "alpha-large"
    agent.status_callback(
        "model_route",
        "Restored alpha-large (high) after computer_use",
        payload={
            "kind": "tool_route",
            "route": "computer_use",
            "action": "restored",
            "from": {"provider": "provider-beta", "model": "beta-gui", "reasoning_effort": "medium"},
            "to": {"provider": "provider-alpha", "model": "alpha-large", "reasoning_effort": "high"},
            "reason": "turn_end",
        },
    )

    # 3. Later, a real fallback switch happens from primary -> gamma.
    agent.provider, agent.model = "provider-gamma", "gamma-backup"
    agent.status_callback(
        "fallback",
        "Model fallback: alpha-large via provider-alpha could not respond (rate limited); "
        "using gamma-backup via provider-gamma.",
    )

    events = registry.events("sess-route-1")
    assert len(events) == 3
    assert [e["kind"] for e in events] == ["routed", "routed", "fallback"]
    assert events[0]["route"] == "computer_use"
    assert events[0]["action"] == "activated"
    assert events[0]["from"] == {"provider": "provider-alpha", "model": "alpha-large"}
    assert events[0]["to"] == {"provider": "provider-beta", "model": "beta-gui"}
    assert events[0]["effort"] == "medium"
    assert events[0]["reason"] == "computer_use"
    assert "secret_field" not in json.dumps(events)

    assert events[1]["action"] == "restored"
    assert events[1]["to"] == {"provider": "provider-alpha", "model": "alpha-large"}
    assert events[1]["effort"] == "high"
    assert events[1]["reason"] == "turn_end"

    # Fallback still saw the original primary model as `from` (not polluted by the temporary route).
    assert events[2]["kind"] == "fallback"
    assert events[2]["from"] == {"provider": "provider-alpha", "model": "alpha-large"}
    assert events[2]["to"] == {"provider": "provider-gamma", "model": "gamma-backup"}
    assert events[2]["reason"] == "rate limited"

    # Existing 2-arg listener still received every callback cleanly.
    assert [k for k, _ in seen_legacy] == ["model_route", "model_route", "fallback"]


def test_model_event_registry_forwards_payload_to_payload_aware_previous_callback():
    received = []

    def prev_cb(kind, message="", *, payload=None):
        received.append((kind, message, payload))

    registry = mc.ModelEventRegistry()
    agent = FakeAgent("provider-alpha", "alpha-large", status_callback=prev_cb)
    registry.attach(agent, "sess-route-2")

    payload = {
        "kind": "tool_route",
        "route": "computer_use",
        "action": "activated",
        "from": {"provider": "provider-alpha", "model": "alpha-large"},
        "to": {"provider": "provider-beta", "model": "beta-gui", "reasoning_effort": "low"},
        "reason": "computer_use",
    }
    agent.status_callback("model_route", "Switched", payload=payload)

    assert len(received) == 1
    assert received[0][0] == "model_route"
    assert received[0][2] == payload
