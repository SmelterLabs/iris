"""Environment references in the model settings that Iris reads and changes.

Hermes replaces ``${NAME}`` by an environment variable when it loads its configuration. These tests
run all four settings routes against one stand-in for Hermes's configuration helpers: no answer and
no saved file may hold a variable's value, and settings the host's owner wrote stay editable.
"""

from __future__ import annotations

import asyncio
import copy
import importlib
import json
import re
import sys
import threading
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

yaml = pytest.importorskip("yaml")

pkg = types.ModuleType("iris_environment_reference_test")
pkg.__path__ = [str(Path(__file__).resolve().parent.parent)]
sys.modules[pkg.__name__] = pkg
rpc = importlib.import_module(f"{pkg.__name__}.plugin_rpc")
chain = importlib.import_module(f"{pkg.__name__}.model_chain")
delegation = importlib.import_module(f"{pkg.__name__}.delegation_defaults")
routes = importlib.import_module(f"{pkg.__name__}.tool_routes")
endpoints = importlib.import_module(f"{pkg.__name__}.custom_endpoints")

SECRET = "invented-gateway-secret"
#: What the gateway's environment holds. DEMO_UNSET is not in it, so Hermes leaves it as text.
ENVIRONMENT = {
    "DEMO_KEY": SECRET, "DEMO_MODEL": "demo/from-env", "DEMO_PROVIDER": "provider-alpha",
    "DEMO_TOOL": "click", "DEMO_EFFORT": "high", "DEMO_OFF": "false", "DEMO_ONE": "1",
}
REF = "${DEMO_KEY}"


def expand(value):
    """Hermes's ``_expand_env_vars``."""
    if isinstance(value, str):
        return re.sub(r"\${(?:env:)?([^}]+)}", lambda m: ENVIRONMENT.get(m.group(1), m.group(0)), value)
    if isinstance(value, dict):
        return {key: expand(item) for key, item in value.items()}
    return [expand(item) for item in value] if isinstance(value, list) else value


def restore(current, raw):
    """How Hermes's ``save_config`` puts references back: lists without unique names by position."""
    if isinstance(current, str) and isinstance(raw, str) and "${" in raw:
        return raw if current in (raw, expand(raw)) else current
    if isinstance(current, dict) and isinstance(raw, dict):
        return {key: restore(value, raw.get(key)) for key, value in current.items()}
    if isinstance(current, list) and isinstance(raw, list):
        return [restore(item, raw[i] if i < len(raw) else None) for i, item in enumerate(current)]
    return current


class Hermes:
    """One profile's settings. ``local`` keeps them in a file that only its path leads to, as an
    older Hermes does; otherwise they are only behind Hermes's reader, as with a remote store."""

    def __init__(self, monkeypatch, path, local):
        self.path, self.local, self.settings, self.saves = path, local, {}, 0
        config = self.config = types.ModuleType("hermes_cli.config")
        config._CONFIG_LOCK = threading.RLock()
        config.get_config_path = lambda: path
        config.load_config = lambda: expand(self.stored())
        config._expand_env_vars = expand
        config.save_config = self.save
        if not local:
            config.read_user_config_raw = self.stored
        fallback = types.ModuleType("hermes_cli.fallback_config")
        fallback.get_fallback_chain = lambda cfg: [
            dict(entry) for entry in [*(cfg.get("fallback_providers") or []), cfg.get("fallback_model")] if entry]
        self.cli = types.ModuleType("hermes_cli")
        self.cli.config, self.cli.fallback_config = config, fallback
        for module in (self.cli, config, fallback):
            monkeypatch.setitem(sys.modules, module.__name__, module)
        monkeypatch.setitem(sys.modules, "hermes_cli.managed_scope", None)
        monkeypatch.setitem(sys.modules, "hermes_yaml", yaml)
        monkeypatch.delenv("HERMES_MANAGED_CONFIG", raising=False)
        monkeypatch.setattr(routes, "discover_available_scopes", lambda *_: {})
        self._monkeypatch = monkeypatch

    def write(self, settings):
        self.settings = copy.deepcopy(settings)
        if self.local:
            self.path.write_text(yaml.safe_dump(settings), encoding="utf-8")

    def stored(self):
        if self.local:
            return yaml.safe_load(self.path.read_text(encoding="utf-8")) or {}
        return copy.deepcopy(self.settings)

    def save(self, settings):
        self.saves += 1
        self.write(restore(settings, self.stored()))

    def pin(self, pinned):
        """Settings an administrator fixed. As in Hermes, a save never stores them for the user."""
        scope = types.ModuleType("hermes_cli.managed_scope")

        def apply_managed_overlay(config, *, strict=False, expand=True):
            assert expand is False, "pinned settings must stay unexpanded"
            return {**config, **copy.deepcopy(pinned)}

        scope.apply_managed_overlay = apply_managed_overlay
        self.cli.managed_scope = scope
        self._monkeypatch.setitem(sys.modules, scope.__name__, scope)
        save = self.config.save_config
        self.config.save_config = lambda cfg: save({k: v for k, v in cfg.items() if k not in pinned})


@pytest.fixture(params=["older Hermes, local file", "settings behind Hermes's reader"])
def hermes(request, monkeypatch, tmp_path):
    return Hermes(monkeypatch, tmp_path / "config.yaml", request.param.startswith("older"))


#: Settings that no route here may touch, and the ways a key can stand beside a model name.
OTHERS = {
    "model": {"default": "demo/default", "api_key": REF},
    "mcp_servers": {"lab": {"headers": {"Authorization": f"Bearer {REF}"}}},
}
PLAIN = {
    **OTHERS,
    "custom_providers": [{"name": "Plain", "base_url": "http://127.0.0.1:8080/v1", "model": "demo/a", "api_key": REF}],
    "fallback_providers": [{"provider": "provider-alpha", "model": "alpha-large", "api_key": REF}],
    "delegation": {"provider": "provider-alpha", "model": "alpha-small", "api_key": REF, "max_concurrent_children": 4},
    "tool_routes": [{"name": "computer_use", "provider": "provider-alpha", "model": "alpha-gui",
                     "toolsets": ["browser"], "tools": ["click"], "api_key": REF}],
}


def written_by_owner(model, provider="provider-alpha", tool="click"):
    settings = copy.deepcopy(PLAIN)
    settings["custom_providers"][0]["model"] = model
    settings["fallback_providers"][0].update(provider=provider, model=model)
    settings["delegation"].update(provider=provider, model=model)
    settings["tool_routes"][0].update(provider=provider, model=model, tools=[tool])
    return settings


def endpoint(model, id="custom:plain", name="Plain", url="http://127.0.0.1:8080/v1"):
    return {"action": "save", "id": id, "name": name, "api_url": url, "model": model}


def one_chain(provider="provider-alpha", model="alpha-large"):
    return {"chain": [{"provider": provider, "model": model}]}


def subagent(provider="provider-alpha", model="alpha-small", effort=None):
    return {"provider": provider, "model": model, "reasoning_effort": effort}


def computer_use(**fields):
    return {"computer_use": {"provider": "provider-alpha", "model": "alpha-gui", "toolsets": ["browser"],
                             "tools": ["click"], **fields}}


# --------------------------------------------------------------------------- a client adds a reference

REFUSED = [
    (rpc.rpc_custom_endpoints, endpoint(REF)),
    (rpc.rpc_custom_endpoints, endpoint(f"  {REF}  ")),
    (rpc.rpc_custom_endpoints, endpoint(f"demo/{REF}")),
    (rpc.rpc_custom_endpoints, endpoint("${env:DEMO_KEY}")),
    (rpc.rpc_custom_endpoints, endpoint(REF, id=None, name="New", url="http://192.0.2.10/v1")),
    (rpc.rpc_model_fallback_set, one_chain(model=REF)),
    (rpc.rpc_model_fallback_set, one_chain(provider=REF)),
    (rpc.rpc_model_fallback_set, one_chain(model="demo/${env:DEMO_KEY}")),
    (rpc.rpc_model_fallback_set, {"chain": [*one_chain()["chain"], *one_chain(model=f"demo/{REF}")["chain"]]}),
    (rpc.rpc_delegation_defaults_set, subagent(model=REF)),
    (rpc.rpc_delegation_defaults_set, subagent(provider=REF)),
    (rpc.rpc_tool_routes_set, computer_use(model=REF)),
    (rpc.rpc_tool_routes_set, computer_use(provider=REF)),
    (rpc.rpc_tool_routes_set, computer_use(enabled=False, model=REF)),
    *((rpc.rpc_tool_routes_set, computer_use(**{field: ["click", REF]}))
      for field in ("toolsets", "mcp_servers", "tools", "exit_tools")),
]


@pytest.mark.parametrize("stored", [PLAIN, written_by_owner("${DEMO_MODEL}"), OTHERS],
                         ids=["plain settings", "owner's references", "nothing set"])
@pytest.mark.parametrize(("call", "params"), REFUSED)
def test_a_request_cannot_add_a_reference(hermes, call, params, stored):
    if call is rpc.rpc_custom_endpoints and stored is OTHERS:
        params = {**params, "id": None}
    hermes.write(stored)
    with pytest.raises(Exception) as refused:
        call(params)
    assert SECRET not in str(refused.value)
    assert hermes.saves == 0 and hermes.stored() == stored
    # Only the reference was wrong: the same request with a plain name in its place is stored.
    call(json.loads(re.sub(r"\${[^}]+}", "plain-name", json.dumps(params))))
    assert "plain-name" in json.dumps(hermes.stored())


@pytest.mark.parametrize(("handler", "access", "body", "code"), [
    (chain.handle_put_chain, chain.HermesConfigAccess(), one_chain(model=REF), "invalid_chain_entry"),
    (delegation.handle_put_defaults, delegation.HermesConfigAccess(), subagent(model=REF), "invalid_model"),
    (routes.handle_put_tool_routes, routes.HermesConfigAccess(), computer_use(model=REF), "invalid_model"),
    (routes.handle_put_tool_routes, routes.HermesConfigAccess(), computer_use(tools=[REF]), "invalid_tools"),
])
def test_the_http_routes_answer_400(hermes, handler, access, body, code):
    hermes.write(PLAIN)

    async def read_body():
        return body

    adapter = SimpleNamespace(_check_auth=lambda _: None)
    response = asyncio.run(handler(adapter, SimpleNamespace(json=read_body), access))
    assert response.status == 400
    assert json.loads(response.text)["error"]["code"] == code
    assert hermes.saves == 0


def test_a_reference_cannot_move_to_another_field_or_entry(hermes):
    hermes.write(written_by_owner("${DEMO_MODEL}", provider="${DEMO_PROVIDER}", tool="${DEMO_TOOL}"))
    for call, params in (
        (rpc.rpc_model_fallback_set, one_chain("provider-beta", "${DEMO_MODEL}")),
        (rpc.rpc_delegation_defaults_set, subagent("${DEMO_MODEL}", "alpha-small")),
        (rpc.rpc_tool_routes_set, computer_use(tools=["${DEMO_MODEL}"])),
        (rpc.rpc_tool_routes_set, computer_use(exit_tools=["${DEMO_TOOL}"])),
        (rpc.rpc_custom_endpoints, endpoint("${DEMO_MODEL}", id=None, name="New")),
    ):
        with pytest.raises(Exception):
            call(params)
    assert hermes.saves == 0


# --------------------------------------------------------------------------- answers and saved files


def test_no_answer_holds_the_value_of_a_stored_reference(hermes):
    """Also covers a reference that was saved before clients were kept from adding one."""
    hermes.write(written_by_owner(REF, provider=REF, tool=REF))
    answers = [
        rpc.rpc_model_fallback_get({}), rpc.rpc_delegation_defaults_get({}), rpc.rpc_tool_routes_get({}),
        rpc.rpc_custom_endpoints({"action": "list"}),
    ]
    answers += [
        rpc.rpc_model_fallback_set({"chain": answers[0]["chain"]}),
        rpc.rpc_delegation_defaults_set({**answers[1], "reasoning_effort": "low"}),
        rpc.rpc_tool_routes_set({"computer_use": answers[2]["computer_use"]}),
        rpc.rpc_custom_endpoints(endpoint(answers[3]["endpoints"][0]["model"], name="Renamed")),
    ]
    assert hermes.saves == 4
    assert all(REF in json.dumps(answer) for answer in answers)
    assert SECRET not in json.dumps(answers) and SECRET not in json.dumps(hermes.stored())


def test_a_save_never_writes_the_value_of_a_key(hermes):
    """List entries that move must keep their own reference, also where names repeat or are missing."""
    neighbours = [{"provider": "provider-beta", "model": "beta-one", "api_key": "${DEMO_KEY}"},
                  {"provider": "provider-gamma", "model": "gamma-one", "api_key": "${env:DEMO_KEY}"}]
    named = [{"name": "nightly", "api_key": "${DEMO_KEY}"}, {"name": "nightly", "api_key": "${env:DEMO_KEY}"}]
    hermes.write({**PLAIN, "fallback_providers": [*PLAIN["fallback_providers"], *neighbours],
                  "tool_routes": [*PLAIN["tool_routes"], *named]})
    rpc.rpc_model_fallback_set({"chain": [{"provider": "provider-delta", "model": "delta-one"},
                                          {"provider": "provider-gamma", "model": "gamma-one"},
                                          {"provider": "provider-beta", "model": "beta-one"}]})
    rpc.rpc_tool_routes_set({"computer_use": None})
    rpc.rpc_delegation_defaults_set(subagent(model="alpha-other"))
    rpc.rpc_custom_endpoints(endpoint("demo/b"))
    stored = hermes.stored()
    assert SECRET not in json.dumps(stored)
    assert stored["fallback_providers"] == [
        {"provider": "provider-delta", "model": "delta-one"}, neighbours[1], neighbours[0]]
    assert stored["tool_routes"] == named
    assert stored["delegation"] == {**PLAIN["delegation"], "model": "alpha-other"}
    assert stored["custom_providers"] == [{**PLAIN["custom_providers"][0], "model": "demo/b"}]
    assert {key: stored[key] for key in OTHERS} == OTHERS


# --------------------------------------------------------------------------- owners keep editing


@pytest.mark.parametrize("name", ["DEMO_MODEL", "DEMO_UNSET"])
def test_what_a_route_lists_can_be_sent_back(hermes, name):
    ref = "${%s}" % name
    hermes.write(written_by_owner(ref, tool=ref))
    kept_key = PLAIN["fallback_providers"][0]["api_key"]

    entries = rpc.rpc_model_fallback_get({})["chain"]
    assert entries == [{"provider": "provider-alpha", "model": ref}]
    entries.insert(0, {"provider": "provider-beta", "model": "beta-one"})
    assert rpc.rpc_model_fallback_set({"chain": entries})["chain"] == entries

    defaults = rpc.rpc_delegation_defaults_get({})
    assert defaults["model"] == ref
    assert rpc.rpc_delegation_defaults_set({**defaults, "reasoning_effort": "low"})["model"] == ref

    route = rpc.rpc_tool_routes_get({})["computer_use"]
    assert (route["model"], route["tools"]) == (ref, [ref])
    saved = rpc.rpc_tool_routes_set({"computer_use": {**route, "tools": [ref, "scroll"]}})["computer_use"]
    assert (saved["model"], saved["tools"]) == (ref, [ref, "scroll"])

    listed = rpc.rpc_custom_endpoints({"action": "list"})["endpoints"][0]
    renamed = rpc.rpc_custom_endpoints(endpoint(listed["model"], name="Renamed"))["endpoints"]
    assert renamed == [{**listed, "id": "custom:renamed", "name": "Renamed"}]

    stored = hermes.stored()
    for entry in (stored["fallback_providers"][1], stored["delegation"], stored["tool_routes"][0],
                  stored["custom_providers"][0]):
        assert (entry["model"], entry["api_key"]) == (ref, kept_key)


def test_the_plain_name_of_a_reference_keeps_it_and_its_endpoint(hermes):
    """Iris offers the names from the model list, which are the values, and checks the answer."""
    hermes.write(written_by_owner("${DEMO_MODEL}", provider="${DEMO_PROVIDER}", tool="${DEMO_TOOL}"))
    before = hermes.stored()

    wanted = [{"provider": "provider-beta", "model": "beta-one"}, *one_chain(model="demo/from-env")["chain"]]
    assert rpc.rpc_model_fallback_set({"chain": wanted})["chain"] == wanted
    assert hermes.stored()["fallback_providers"] == [wanted[0], before["fallback_providers"][0]]

    # Another model of the same provider, in another spelling: its key and address stay.
    answer = rpc.rpc_delegation_defaults_set(subagent("provider-alpha", "alpha-new"))
    assert (answer["provider"], answer["model"]) == ("provider-alpha", "alpha-new")
    assert hermes.stored()["delegation"] == {**before["delegation"], "model": "alpha-new"}
    rpc.rpc_delegation_defaults_set(subagent("Provider-Alpha", "alpha-new"))
    assert hermes.stored()["delegation"]["api_key"] == REF
    rpc.rpc_delegation_defaults_set(subagent("provider-beta", "beta-one"))
    assert "api_key" not in hermes.stored()["delegation"]

    route = rpc.rpc_tool_routes_set(computer_use(model="alpha-new"))["computer_use"]
    assert (route["provider"], route["model"], route["tools"]) == ("provider-alpha", "alpha-new", ["click"])
    stored = hermes.stored()["tool_routes"][0]
    assert (stored["provider"], stored["tools"], stored["api_key"]) == ("${DEMO_PROVIDER}", ["${DEMO_TOOL}"], REF)

    rpc.rpc_custom_endpoints(endpoint("demo/from-env", name="Renamed"))
    assert hermes.stored()["custom_providers"] == [{**before["custom_providers"][0], "name": "Renamed"}]


def test_settings_that_are_not_names_show_their_value(hermes):
    settings = copy.deepcopy(PLAIN)
    settings["delegation"]["reasoning_effort"] = "${DEMO_EFFORT}"
    settings["tool_routes"][0].update(enabled="${DEMO_OFF}", reasoning_effort="${DEMO_EFFORT}",
                                      min_calls="${DEMO_ONE}", exit_after_non_matching_rounds="${DEMO_ONE}")
    hermes.write(settings)
    assert rpc.rpc_delegation_defaults_get({})["reasoning_effort"] == "high"
    route = rpc.rpc_tool_routes_get({})["computer_use"]
    assert (route["enabled"], route["reasoning_effort"]) == (False, "high")
    assert (route["min_calls"], route["exit_after_non_matching_rounds"]) == (1, 1)


@pytest.mark.parametrize(("models", "accepted"), [
    (["${DEMO_MODEL}", "demo/b"], True),
    ({"${DEMO_MODEL}": {"context_length": 4096}}, False),  # Hermes fills these from the server's answer
])
def test_an_endpoint_without_a_model_accepts_only_what_its_owner_listed(hermes, models, accepted):
    entry = {"name": "Plain", "base_url": "http://127.0.0.1:8080/v1", "models": models}
    hermes.write({"custom_providers": [entry]})
    if accepted:
        saved = rpc.rpc_custom_endpoints(endpoint("${DEMO_MODEL}", name="Renamed"))["endpoints"][0]
        assert (saved["name"], saved["model"]) == ("Renamed", "${DEMO_MODEL}")
    else:
        with pytest.raises(ValueError):
            rpc.rpc_custom_endpoints(endpoint("${DEMO_MODEL}", name="Renamed"))
        assert hermes.stored() == {"custom_providers": [entry]}


# --------------------------------------------------------------------------- where settings come from


def test_settings_an_administrator_pinned_are_listed_as_written_and_can_be_sent_back(hermes):
    pinned = written_by_owner("${DEMO_MODEL}")
    pinned = {key: pinned[key] for key in ("fallback_providers", "delegation", "tool_routes")}
    hermes.write(OTHERS)
    hermes.pin(pinned)

    entries = rpc.rpc_model_fallback_get({})["chain"]
    assert entries == one_chain(model="${DEMO_MODEL}")["chain"]
    assert rpc.rpc_model_fallback_set({"chain": entries})["chain"] == entries
    defaults = rpc.rpc_delegation_defaults_get({})
    assert rpc.rpc_delegation_defaults_set(defaults) == defaults
    route = rpc.rpc_tool_routes_get({})["computer_use"]
    assert rpc.rpc_tool_routes_set({"computer_use": route})["computer_use"] == route
    assert route["model"] == defaults["model"] == "${DEMO_MODEL}"
    assert hermes.stored() == OTHERS, "nothing pinned is stored for the user"


def test_an_ignored_user_configuration_is_not_listed(hermes):
    hermes.write(PLAIN)
    hermes.config.user_config_ignored = lambda: True
    assert rpc.rpc_model_fallback_get({})["chain"] == []
    assert rpc.rpc_delegation_defaults_get({})["model"] is None
    assert rpc.rpc_tool_routes_get({})["computer_use"] is None


@pytest.mark.parametrize(("call", "params"), [
    (rpc.rpc_model_fallback_get, {}), (rpc.rpc_model_fallback_set, one_chain()),
    (rpc.rpc_delegation_defaults_get, {}), (rpc.rpc_delegation_defaults_set, subagent()),
    (rpc.rpc_tool_routes_get, {}), (rpc.rpc_tool_routes_set, computer_use()),
    (rpc.rpc_custom_endpoints, {"action": "list"}), (rpc.rpc_custom_endpoints, endpoint("demo/a")),
])
@pytest.mark.parametrize("broken", ["api_key: do-not-return\ncustom_providers: [broken", "- do-not-return\n"])
def test_a_file_that_cannot_be_read_is_neither_quoted_nor_replaced(monkeypatch, tmp_path, call, params, broken):
    hermes = Hermes(monkeypatch, tmp_path / "config.yaml", local=True)
    hermes.path.write_text(broken, encoding="utf-8")
    with pytest.raises(Exception) as refused:
        call(params)
    # Native RPC passes the text of an error on; a parser's message quotes the file.
    assert "do-not-return" not in str(refused.value) and "broken" not in str(refused.value)
    assert hermes.saves == 0 and hermes.path.read_text(encoding="utf-8") == broken


def test_a_settings_store_that_hermes_cannot_reach_is_an_error_not_an_exit(hermes):
    def unreachable():
        raise SystemExit("store address")

    hermes.config.read_user_config_raw = unreachable
    with pytest.raises(RuntimeError) as refused:
        rpc.rpc_model_fallback_get({})
    assert "store address" not in str(refused.value)
