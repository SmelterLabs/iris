from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    path = Path(__file__).resolve().parents[1] / "model_chain.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge_model_chain", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


mc = _load()


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


def _run(coro):
    return asyncio.run(coro)


class FakeRequest:
    def __init__(self, body=None, session_id=None, broken=False):
        self._body = body
        self._broken = broken
        self.match_info = {"session_id": session_id} if session_id is not None else {}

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
    """Stands in for the profile's config file."""

    def __init__(self, chain=None, writable=True, fail_read=False, fail_write=False):
        self.config = {"fallback_providers": list(chain or [])}
        self.writable = writable
        self.fail_read = fail_read
        self.fail_write = fail_write

    def read_chain(self):
        if self.fail_read:
            raise RuntimeError("secret detail from the config file")
        return [dict(entry) for entry in self.config["fallback_providers"]]

    def write_chain(self, requested):
        if self.fail_write:
            raise RuntimeError("config is managed: /workspace/private/config.yaml")
        self.config["fallback_providers"] = mc.merge_chain(requested, self.config["fallback_providers"])
        return self.read_chain()

    def can_write(self):
        return self.writable


ALPHA = {"provider": "provider-alpha", "model": "alpha-large"}
BETA = {"provider": "provider-beta", "model": "beta-one"}
GAMMA = {"provider": "provider-gamma", "model": "gamma-one"}


# --------------------------------------------------------------------------- pure helpers


def test_public_chain_keeps_order_and_only_provider_and_model():
    chain = [
        {"provider": "provider-beta", "model": "beta-one", "base_url": "http://127.0.0.1:9000/v1",
         "api_key": "do-not-return", "key_env": "BETA_KEY"},
        {"provider": "provider-alpha", "model": "alpha-large"},
        {"provider": "PROVIDER-BETA", "model": "Beta-One"},
        {"provider": "", "model": "nameless"},
        "not-a-dict",
    ]
    assert mc.public_chain(chain) == [BETA, ALPHA]
    assert mc.public_chain(None) == []


def test_parse_requested_chain_accepts_an_empty_list_and_rejects_bad_shapes():
    assert mc.parse_requested_chain({"chain": []}) == []
    assert mc.parse_requested_chain({"chain": [ALPHA, BETA, dict(ALPHA)]}) == [ALPHA, BETA]
    for bad in (None, {}, {"chain": "alpha"}, {"chain": [{"provider": "provider-alpha"}]},
                {"chain": [{"provider": "provider-alpha", "model": "x\ny"}]}):
        with pytest.raises(mc.ChainError):
            mc.parse_requested_chain(bad)
    too_long = {"chain": [{"provider": "provider-alpha", "model": f"alpha-{i}"}
                          for i in range(mc.MAX_CHAIN_ENTRIES + 1)]}
    with pytest.raises(mc.ChainError) as excinfo:
        mc.parse_requested_chain(too_long)
    assert excinfo.value.code == "chain_too_long"


def test_merge_chain_keeps_what_an_existing_entry_carries():
    existing = [
        {"provider": "provider-beta", "model": "beta-one", "base_url": "http://127.0.0.1:9000/v1",
         "key_env": "BETA_KEY"},
        {"provider": "provider-gamma", "model": "gamma-one"},
    ]
    merged = mc.merge_chain([ALPHA, BETA], existing)
    assert merged[0] == ALPHA
    assert merged[1]["base_url"] == "http://127.0.0.1:9000/v1"
    assert merged[1]["key_env"] == "BETA_KEY"
    assert len(merged) == 2, "an entry that was not requested is gone"


def test_fallback_reason_reads_the_bracketed_part_of_the_notice():
    notice = ("Model fallback: alpha-large via provider-alpha could not respond "
              "(rate limited); using beta-one via provider-beta.")
    assert mc.fallback_reason(notice) == "rate limited"
    nested = ("⚠️ Model fallback: local-27b via custom could not respond "
              "(provider server error: upstream (502) failed); using omega-large-5.5 via provider-omega."
              " Primary retry eligible in ~30 s; recovery is not guaranteed.")
    assert mc.fallback_reason(nested) == "provider server error: upstream (502) failed"
    assert mc.fallback_reason("x could not respond (timeout) and stopped") == "timeout"
    assert mc.fallback_reason("Something else happened.") is None
    assert mc.fallback_reason(None) is None


# --------------------------------------------------------------------------- chain routes


def test_get_chain_returns_the_ordered_chain_without_endpoint_details():
    access = FakeAccess([{**BETA, "api_key": "do-not-return"}, ALPHA, GAMMA])
    response = _run(mc.handle_get_chain(OpenAdapter(), FakeRequest(), access))
    assert response.status == 200
    body = _body(response)
    assert body["bridge"] == {"version": mc.API_VERSION, "write": True}
    assert body["chain"] == [BETA, ALPHA, GAMMA]
    assert "do-not-return" not in json.dumps(body)


def test_get_chain_failure_does_not_forward_the_exception_text():
    response = _run(mc.handle_get_chain(OpenAdapter(), FakeRequest(), FakeAccess(fail_read=True)))
    assert response.status == 500
    body = _body(response)
    assert body["error"]["type"] == "iris_bridge_error"
    assert "secret detail" not in json.dumps(body)


def test_put_chain_replaces_the_chain_in_order_and_an_empty_list_clears_it():
    access = FakeAccess([GAMMA])
    response = _run(mc.handle_put_chain(
        OpenAdapter(), FakeRequest({"chain": [BETA, ALPHA, GAMMA]}), access))
    assert response.status == 200
    assert _body(response)["chain"] == [BETA, ALPHA, GAMMA]
    assert [e["model"] for e in access.config["fallback_providers"]] == ["beta-one", "alpha-large", "gamma-one"]

    response = _run(mc.handle_put_chain(OpenAdapter(), FakeRequest({"chain": []}), access))
    assert response.status == 200
    assert _body(response)["chain"] == []
    assert access.config["fallback_providers"] == []


def test_put_chain_rejects_bad_input_and_leaves_the_chain_alone():
    access = FakeAccess([GAMMA])
    for request in (FakeRequest(broken=True), FakeRequest({"chain": "x"}),
                    FakeRequest({"chain": [{"model": "alpha-large"}]})):
        response = _run(mc.handle_put_chain(OpenAdapter(), request, access))
        assert response.status == 400
    assert access.config["fallback_providers"] == [GAMMA]


def test_put_chain_degrades_when_hermes_cannot_store_it():
    response = _run(mc.handle_put_chain(
        OpenAdapter(), FakeRequest({"chain": [ALPHA]}), FakeAccess(writable=False)))
    assert response.status == 501
    assert _body(response)["error"]["code"] == "chain_write_unavailable"

    response = _run(mc.handle_put_chain(
        OpenAdapter(), FakeRequest({"chain": [ALPHA]}), FakeAccess(fail_write=True)))
    assert response.status == 409
    body = _body(response)
    assert body["error"]["code"] == "chain_write_failed"
    assert "/workspace/private" not in json.dumps(body)


def test_every_route_runs_the_gateway_auth_check_first():
    access, registry = FakeAccess([ALPHA]), mc.ModelEventRegistry()
    closed = ClosedAdapter()
    assert _run(mc.handle_get_chain(closed, FakeRequest(), access)).status == 401
    assert _run(mc.handle_put_chain(closed, FakeRequest({"chain": []}), access)).status == 401
    assert _run(mc.handle_model_events(closed, FakeRequest(session_id="sess-1"), registry)).status == 401
    assert access.config["fallback_providers"] == [ALPHA]
    # Without the gateway's own check nothing is served at all.
    assert _run(mc.handle_get_chain(object(), FakeRequest(), access)).status == 503


# --------------------------------------------------------------------------- switch record


class FakeAgent:
    def __init__(self, provider, model, status_callback=None):
        self.provider = provider
        self.model = model
        self.status_callback = status_callback

    def switch(self, provider, model, reason="rate limited"):
        """What Hermes does: move to the new model, then report it."""
        old_model, old_provider = self.model, self.provider
        self.provider, self.model = provider, model
        self.status_callback(
            "fallback",
            f"Model fallback: {old_model} via {old_provider} could not respond ({reason}); "
            f"using {model} via {provider}.")


def test_a_chain_of_switches_is_recorded_hop_by_hop():
    clock = iter([100.0, 101.5, 103.0])
    registry = mc.ModelEventRegistry(clock=lambda: next(clock))
    agent = FakeAgent("provider-alpha", "alpha-large")
    registry.attach(agent, "sess-1")

    agent.switch("provider-beta", "beta-one")
    agent.switch("provider-gamma", "gamma-one", reason="overloaded")

    events = registry.events("sess-1")
    assert [(e["from"]["model"], e["to"]["model"], e["reason"]) for e in events] == [
        ("alpha-large", "beta-one", "rate limited"),
        ("beta-one", "gamma-one", "overloaded"),
    ]
    assert events[0]["from"]["provider"] == "provider-alpha"
    assert events[1]["seq"] > events[0]["seq"]
    assert events[0]["at"] == 100.0
    assert registry.events("sess-other") == []


def test_the_listener_already_on_the_agent_still_runs_and_other_kinds_are_not_recorded():
    seen = []
    registry = mc.ModelEventRegistry()
    agent = FakeAgent("provider-alpha", "alpha-large", status_callback=lambda kind, msg: seen.append(kind))
    registry.attach(agent, "sess-1")
    registry.attach(agent, "sess-1")  # a second attach must not stack listeners

    agent.status_callback("lifecycle", "Retrying in 2 s")
    agent.switch("provider-beta", "beta-one")

    assert seen == ["lifecycle", "fallback"]
    assert len(registry.events("sess-1")) == 1


def test_the_record_is_capped_per_session_and_across_sessions():
    registry = mc.ModelEventRegistry(max_sessions=2, max_events=3)
    for i in range(5):
        registry.record("sess-1", ALPHA, {"provider": "provider-beta", "model": f"beta-{i}"}, None)
    assert [e["to"]["model"] for e in registry.events("sess-1")] == ["beta-2", "beta-3", "beta-4"]
    registry.record("sess-2", ALPHA, BETA, None)
    registry.record("sess-3", ALPHA, BETA, None)
    assert registry.events("sess-1") == []
    assert len(registry.events("sess-3")) == 1


def test_model_events_route_returns_the_gateway_clock_with_the_events():
    registry = mc.ModelEventRegistry(clock=lambda: 500.25)
    registry.record("sess-1", ALPHA, BETA, "rate limited")
    response = _run(mc.handle_model_events(OpenAdapter(), FakeRequest(session_id="sess-1"), registry))
    assert response.status == 200
    body = _body(response)
    assert body["now"] == 500.25
    assert body["events"][0]["to"] == BETA

    # An unknown session is an empty list, so a 404 always means "no plugin".
    empty = _run(mc.handle_model_events(OpenAdapter(), FakeRequest(session_id="sess-none"), registry))
    assert empty.status == 200 and _body(empty)["events"] == []
    bad = _run(mc.handle_model_events(OpenAdapter(), FakeRequest(session_id="../etc"), registry))
    assert bad.status == 400


# --------------------------------------------------------------------------- installation


def test_install_adds_the_routes_once_and_records_switches_of_new_agents():
    class Adapter:
        def _check_auth(self, request):
            return None

        def _http_route_table(self):
            return [("GET", "/health", lambda request: None)]

        def _create_agent(self, ephemeral_system_prompt=None, session_id=None, **kwargs):
            return FakeAgent("provider-alpha", "alpha-large")

    registry, access = mc.ModelEventRegistry(), FakeAccess([BETA])
    assert mc.install(Adapter, registry, access) is True
    assert mc.install(Adapter, registry, access) is True

    adapter = Adapter()
    routes = adapter._http_route_table()
    paths = [(row[0], row[1]) for row in routes]
    assert paths.count(("GET", mc.CHAIN_ROUTE)) == 1
    assert ("PUT", mc.CHAIN_ROUTE) in paths and ("GET", mc.EVENTS_ROUTE) in paths

    handler = next(row[2] for row in routes if (row[0], row[1]) == ("GET", mc.CHAIN_ROUTE))
    assert _body(_run(handler(FakeRequest())))["chain"] == [BETA]

    agent = adapter._create_agent(session_id="sess-9")
    agent.switch("provider-beta", "beta-one")
    assert registry.events("sess-9")[0]["to"] == BETA


def test_install_degrades_when_the_gateway_layout_is_not_recognised():
    class NoTable:
        pass

    assert mc.install(NoTable) is False
    assert mc.install(None) is False
