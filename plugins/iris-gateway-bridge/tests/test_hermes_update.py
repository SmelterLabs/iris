import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

PLUGIN_DIR = Path(__file__).resolve().parents[1]


def _load_plugin_modules():
    pkg_name = "iris_hermes_update_test_pkg"
    if pkg_name not in sys.modules:
        pkg = ModuleType(pkg_name)
        pkg.__path__ = [str(PLUGIN_DIR)]
        sys.modules[pkg_name] = pkg
    for mod_name in ("bridge_info", "hermes_update", "plugin_rpc"):
        full = f"{pkg_name}.{mod_name}"
        if full not in sys.modules:
            spec = importlib.util.spec_from_file_location(full, PLUGIN_DIR / f"{mod_name}.py")
            assert spec is not None and spec.loader is not None
            loaded = importlib.util.module_from_spec(spec)
            sys.modules[full] = loaded
            spec.loader.exec_module(loaded)
    return sys.modules[f"{pkg_name}.hermes_update"], sys.modules[f"{pkg_name}.plugin_rpc"]


mod, plugin_rpc = _load_plugin_modules()


class Adapter:
    def _http_route_table(self):
        return [("GET", "/health", None)]

    def _check_auth(self, request):
        return None if request == "allowed" else SimpleNamespace(status=401)


@pytest.fixture
def hermes(monkeypatch, tmp_path):
    """A Hermes whose update check answers per-channel status; calls are recorded in ``calls``."""
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    fake = SimpleNamespace(
        by_channel={},
        default_status={},
        config={},
        install_id="inst-42",
        current_version="1.2.0",
        calls=[],
    )

    def check_for_updates(**kwargs):
        fake.calls.append(kwargs)
        channel = kwargs.get("channel")
        res = fake.by_channel.get(channel, fake.default_status)
        if isinstance(res, Exception):
            raise res
        return res

    config_mod = ModuleType("hermes_cli.config")
    config_mod.recommended_update_command = lambda: "hermes update"
    config_mod.load_config_readonly = lambda: fake.config

    source_mod = ModuleType("hermes_cli.source_check")
    source_mod.check_for_updates = check_for_updates
    source_mod.get_install_id = lambda: fake.install_id

    constants_mod = ModuleType("hermes_constants")
    constants_mod.get_hermes_home = lambda: tmp_path
    constants_mod.VERSION = fake.current_version

    monkeypatch.setitem(sys.modules, "hermes_cli", ModuleType("hermes_cli"))
    monkeypatch.setitem(sys.modules, "hermes_cli.config", config_mod)
    monkeypatch.setitem(sys.modules, "hermes_cli.source_check", source_mod)
    monkeypatch.setitem(sys.modules, "hermes_constants", constants_mod)
    fake.config_mod = config_mod
    fake.source_mod = source_mod
    fake.constants_mod = constants_mod
    fake.hermes_home = tmp_path
    return fake


def ask(request="allowed"):
    response = asyncio.run(mod.handle_update(Adapter(), request))
    return response.status, json.loads(response.text) if getattr(response, "text", None) else None


def test_dual_channel_query_and_cache_isolation(hermes):
    hermes.config = {"updates": {"channel": "stable"}}
    hermes.by_channel = {
        "stable": {"behind": 0, "sourceVersion": "1.2.0", "currentVersion": "1.2.0"},
        "main": {"behind": 14, "sourceVersion": None},
    }

    code, body = ask()
    assert code == 200
    assert body["bridge"] == {"version": 1}
    assert body["current_version"] == "1.2.0"
    assert body["active_channel"] == "stable"
    assert body["update_command"] == "hermes update"
    assert body["channels"] == {
        "stable": {"state": "current", "behind": 0, "version": "1.2.0"},
        "main": {"state": "behind", "behind": 14, "version": None},
    }
    # Backwards-compatible summary reflects active channel (stable -> current).
    assert body["update_available"] is False
    assert body["behind"] == 0
    assert body["source_version"] == "1.2.0"
    assert body["rollback_to"] is None

    assert len(hermes.calls) == 2
    by_chan = {call["channel"]: call for call in hermes.calls}
    assert set(by_chan) == {"stable", "main"}
    assert by_chan["stable"]["passive"] is True
    assert by_chan["main"]["passive"] is True
    stable_cache = Path(by_chan["stable"]["cache_path"])
    main_cache = Path(by_chan["main"]["cache_path"])
    assert stable_cache != main_cache
    assert stable_cache == hermes.hermes_home / "source-checks" / "iris-inst-42-stable.json"
    assert main_cache == hermes.hermes_home / "source-checks" / "iris-inst-42-main.json"


def test_cache_path_falls_back_cleanly_without_install_id(hermes):
    delattr(hermes.source_mod, "get_install_id")
    hermes.by_channel = {
        "stable": {"behind": 2, "sourceVersion": "1.3.0"},
        "main": {"behind": 5},
    }

    code, body = ask()
    assert code == 200
    assert body["channels"]["stable"] == {"state": "behind", "behind": 2, "version": "1.3.0"}
    assert body["channels"]["main"] == {"state": "behind", "behind": 5, "version": None}
    assert body["update_available"] is True
    assert body["behind"] == 2

    caches = [Path(call["cache_path"]) for call in hermes.calls]
    assert len(caches) == 2
    assert caches[0] != caches[1]
    assert all(p.parent == hermes.hermes_home / "source-checks" for p in caches)
    assert caches[0].name.startswith("iris-") and caches[0].name.endswith("-stable.json")
    assert caches[1].name.startswith("iris-") and caches[1].name.endswith("-main.json")


def test_rollback_on_stable_is_ahead_never_behind(hermes):
    hermes.config = {"updates": {"channel": "main"}}
    hermes.by_channel = {
        "stable": {"behind": 3, "sourceVersion": "1.2.0", "rollback": True},
        "main": {"behind": 0},
    }

    code, body = ask()
    assert code == 200
    assert body["channels"] == {
        "stable": {"state": "ahead", "behind": 0, "version": "1.2.0"},
        "main": {"state": "current", "behind": 0, "version": None},
    }
    assert body["update_available"] is False
    assert body["behind"] == 0
    assert body["rollback_to"] is None

    # When active channel is stable and rollback is true, rollback_to is preserved for legacy clients.
    hermes.config = {"updates": {"channel": "stable"}}
    code_stable, body_stable = ask()
    assert code_stable == 200
    assert body_stable["channels"]["stable"] == {"state": "ahead", "behind": 0, "version": "1.2.0"}
    assert body_stable["update_available"] is False
    assert body_stable["behind"] == 0
    assert body_stable["rollback_to"] == "1.2.0"


def test_uncountable_behind_minus_one_keeps_release_version(hermes):
    hermes.by_channel = {
        "stable": {"behind": -1, "sourceVersion": "2.4.0"},
        "main": {"behind": None, "reason": "offline"},
    }

    code, body = ask()
    assert code == 200
    assert body["channels"] == {
        "stable": {"state": "behind", "behind": None, "version": "2.4.0"},
        "main": {"state": "unknown", "behind": None, "version": None},
    }
    assert body["update_available"] is True
    assert body["behind"] == -1
    assert body["source_version"] == "2.4.0"


def test_held_error_with_zero_behind_is_unknown(hermes):
    hermes.by_channel = {
        "stable": {"behind": 0, "error": "rate limited"},
        "main": {"behind": 0, "reason": "private_branch"},
    }

    code, body = ask()
    assert code == 200
    assert body["channels"] == {
        "stable": {"state": "unknown", "behind": None, "version": None},
        "main": {"state": "unknown", "behind": None, "version": None},
    }
    assert body["update_available"] is False
    assert body["behind"] is None


def test_updates_check_false_skips_source_checks(hermes):
    hermes.config = {"updates": {"check": False, "channel": "stable"}}
    hermes.by_channel = {
        "stable": {"behind": 5, "sourceVersion": "2.5.0"},
        "main": {"behind": 10},
    }

    code, body = ask()
    assert code == 200
    assert hermes.calls == []
    assert body["active_channel"] == "stable"
    assert body["channels"] == {
        "stable": {"state": "unknown", "behind": None, "version": None},
        "main": {"state": "unknown", "behind": None, "version": None},
    }
    assert body["update_available"] is False
    assert body["behind"] is None
    assert body["update_command"] == "hermes update"


def test_rpc_hermes_update_handler(hermes, monkeypatch):
    hermes.config = {"updates": {"channel": "stable"}}
    hermes.by_channel = {
        "stable": {"behind": 1, "sourceVersion": "1.3.0"},
        "main": {"behind": 8},
    }

    assert any(name == "hermes_update" for name, _ in plugin_rpc.RPC_METHODS)
    res = plugin_rpc.rpc_hermes_update({})
    assert res["bridge"]["version"] == 1
    assert isinstance(res["bridge"].get("plugin_version"), str) and res["bridge"]["plugin_version"]
    assert res["active_channel"] == "stable"
    assert res["channels"] == {
        "stable": {"state": "behind", "behind": 1, "version": "1.3.0"},
        "main": {"state": "behind", "behind": 8, "version": None},
    }
    assert res["update_command"] == "hermes update"

    # Runtime errors are sanitized.
    hermes.by_channel = {"stable": RuntimeError("secret path"), "main": RuntimeError("secret path")}
    with pytest.raises(RuntimeError, match="The Hermes update check failed.") as exc_info:
        plugin_rpc.rpc_hermes_update({})
    assert "secret path" not in str(exc_info.value)

    # Missing source_check returns supported: False cleanly.
    monkeypatch.setitem(sys.modules, "hermes_cli.source_check", None)
    unsupported = plugin_rpc.rpc_hermes_update({})
    assert unsupported["supported"] is False


def test_a_refused_caller_starts_no_check(hermes):
    assert ask("denied")[0] == 401
    missing_auth = asyncio.run(mod.handle_update(object(), None))
    assert missing_auth.status == 503
    assert json.loads(missing_auth.text) == {
        "error": {
            "message": "Gateway auth check unavailable.",
            "type": "iris_bridge_error",
            "code": "auth_check_unavailable",
        }
    }
    assert hermes.calls == []


def test_a_failed_or_missing_check_is_not_an_answer(hermes, monkeypatch):
    hermes.default_status = RuntimeError("private detail")
    code, body = ask()
    assert code == 502 and "private detail" not in json.dumps(body)
    assert body == {
        "error": {
            "message": "The Hermes update check failed.",
            "type": "iris_bridge_error",
            "code": "update_check_failed",
        }
    }
    monkeypatch.setitem(sys.modules, "hermes_cli.source_check", None)
    code_404, body_404 = ask()
    assert code_404 == 404
    assert body_404 == {
        "error": {
            "message": "This Hermes has no update check.",
            "type": "iris_bridge_error",
            "code": "update_check_unavailable",
        }
    }


def test_partial_channel_failure_still_returns_working_channel(hermes):
    hermes.by_channel = {
        "stable": {"behind": 0, "sourceVersion": "1.2.0"},
        "main": RuntimeError("git fetch failed"),
    }
    code, body = ask()
    assert code == 200
    assert body["channels"] == {
        "stable": {"state": "current", "behind": 0, "version": "1.2.0"},
        "main": {"state": "unknown", "behind": None, "version": None},
    }


def test_route_is_added_once():
    class Table(Adapter):
        def _http_route_table(self):
            return super()._http_route_table()

    assert mod.install_routes(Table) and mod.install_routes(Table)
    assert [row[:2] for row in Table()._http_route_table()] == [("GET", "/health"), ("GET", mod.ROUTE)]
    assert not mod.install_routes(None)


def test_route_install_is_additive_and_keeps_existing_gateway_route():
    existing_handler = object()

    class ExistingRouteAdapter(Adapter):
        def _http_route_table(self):
            return [("GET", "/health", None), ("GET", mod.ROUTE, existing_handler)]

    assert mod.install_routes(ExistingRouteAdapter)
    rows = ExistingRouteAdapter()._http_route_table()
    assert [row[:2] for row in rows] == [("GET", "/health"), ("GET", mod.ROUTE)]
    assert rows[1][2] is existing_handler
