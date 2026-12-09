from __future__ import annotations

import asyncio
import gc
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace


def _load():
    path = Path(__file__).resolve().parents[1] / "session_metrics.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge_session_metrics", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sm = _load()


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


def _stats(**overrides) -> dict:
    stats = {
        "input_tokens": 1200,
        "prompt_tokens": 84000,
        "output_tokens": 640,
        "cache_read_tokens": 80000,
        "cache_write_tokens": 2800,
        "reasoning_tokens": 120,
        "total_tokens": 84640,
        "api_calls": 2,
        "last_prompt_tokens": 84000,
        "context_length": 200000,
        "context_source": "provider_usage",
        "compression_count": 1,
        "model": "alpha-large",
        "provider": "provider-alpha",
        "prompt_cache_warm_until": 1_700_000_300.0,
    }
    stats.update(overrides)
    return stats


class FakeAgent:
    """Stands in for the agent the adapter builds for one request."""

    def __init__(self, session_id="sess-1", stats=None):
        self.session_id = session_id
        self.stats = stats if stats is not None else _stats()
        self.calls: list[tuple] = []

    @property
    def session_api_calls(self):
        return self.stats.get("api_calls", 0)

    def run_conversation(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        if kwargs.get("fail"):
            raise RuntimeError("turn failed")
        return {"final_response": "done"}


class FakeAccess:
    def __init__(self, window=None, stored=None):
        self.window = window
        self.stored_result = stored
        self.stored_calls: list[str] = []
        self.fail_stats = False

    def usage_stats(self, agent):
        if self.fail_stats:
            raise RuntimeError("helper renamed upstream")
        return dict(agent.stats)

    def cache_window(self, agent):
        return self.window

    async def stored(self, adapter, session_id):
        self.stored_calls.append(session_id)
        return self.stored_result


class FakeRequest:
    def __init__(self, session_id="sess-1"):
        self.match_info = {"session_id": session_id}


class OpenAdapter:
    def _check_auth(self, request):
        return None


class ClosedAdapter:
    def _check_auth(self, request):
        return SimpleNamespace(status=401, text='{"error":"denied"}')


def _registry(access=None, **kwargs):
    return sm.MetricsRegistry(access or FakeAccess(), clock=lambda: 1_700_000_000.0, **kwargs)


# --------------------------------------------------------------------------- views


def test_context_is_the_last_prompt_clamped_to_the_context_length():
    assert sm.context_view(_stats()) == {"used": 84000, "max": 200000, "estimated": False, "compressions": 1}
    clamped = sm.context_view(_stats(last_prompt_tokens=250000))
    assert clamped["used"] == 200000


def test_context_is_absent_unless_both_figures_are_known():
    assert sm.context_view(_stats(context_length=None)) is None
    assert sm.context_view(_stats(last_prompt_tokens=0)) is None
    assert sm.context_view({}) is None


def test_context_from_a_local_estimate_is_marked_estimated():
    assert sm.context_view(_stats(context_source="local_estimate"))["estimated"] is True


def test_tokens_keep_unknown_counters_as_null_not_zero():
    tokens = sm.tokens_view({"output_tokens": 5, "reasoning_tokens": "many", "api_calls": True})
    assert tokens["output"] == 5
    assert tokens["reasoning"] is None
    assert tokens["api_calls"] is None
    assert tokens["input"] is None


def test_cache_view_reports_the_clock_and_its_confidence():
    view = sm.cache_view(_stats(), {"tier": "5m", "confidence": "declared", "reason": "requested"})
    assert view == {"warm_until": 1_700_000_300.0, "tier": "5m", "confidence": "declared", "reason": "requested"}


def test_cache_view_keeps_zero_as_certainly_cold():
    view = sm.cache_view(_stats(prompt_cache_warm_until=0.0), {"confidence": "unknown", "reason": "compacted"})
    assert view["warm_until"] == 0.0
    assert view["reason"] == "compacted"


def test_cache_view_without_any_cache_event_says_so_instead_of_guessing():
    view = sm.cache_view(_stats(prompt_cache_warm_until=None), None)
    assert view["warm_until"] is None
    assert view["reason"] == "no_cache_activity"


def test_cache_view_rejects_non_finite_and_negative_ends():
    assert sm.cache_view(_stats(prompt_cache_warm_until=float("nan")), {})["warm_until"] is None
    assert sm.cache_view(_stats(prompt_cache_warm_until=-5), {})["warm_until"] is None


def test_build_metrics_copies_only_the_allow_list():
    stats = _stats(rate_limit={"token": "sk-demo-SECRET"}, base_url="https://example.invalid/v1")
    payload = sm.build_metrics("sess-1", stats, None, source=sm.SOURCE_LAST_TURN, captured_at=10.0)
    assert set(payload) == {
        "session_id", "source", "captured_at", "model", "provider", "token_scope", "tokens", "context", "cache"}
    assert "SECRET" not in json.dumps(payload)
    assert "example.invalid" not in json.dumps(payload)
    assert payload["token_scope"] == "turn"
    assert payload["model"] == "alpha-large"


def test_stored_answers_are_marked_as_session_totals():
    payload = sm.build_metrics("sess-1", _stats(), None, source=sm.SOURCE_STORED, captured_at=10.0)
    assert payload["token_scope"] == "session"


# --------------------------------------------------------------------------- registry


def test_a_finished_turn_leaves_a_snapshot():
    registry = _registry()
    agent = FakeAgent()
    registry.attach(agent, "sess-1")

    assert agent.run_conversation(user_message="hi") == {"final_response": "done"}
    assert agent.calls == [((), {"user_message": "hi"})]

    del agent
    gc.collect()
    snapshot = registry.lookup("sess-1")
    assert snapshot["source"] == sm.SOURCE_LAST_TURN
    assert snapshot["context"]["used"] == 84000
    assert snapshot["captured_at"] == 1_700_000_000.0


def test_a_failed_turn_still_leaves_a_snapshot_and_reraises():
    registry = _registry()
    agent = FakeAgent()
    registry.attach(agent, "sess-1")
    try:
        agent.run_conversation(fail=True)
    except RuntimeError as exc:
        assert str(exc) == "turn failed"
    else:
        raise AssertionError("the turn's own error must propagate")
    assert registry.lookup("sess-1")["source"] == sm.SOURCE_LAST_TURN


def test_a_running_turn_answers_live_once_it_has_called_the_model():
    registry = _registry()
    agent = FakeAgent(stats=_stats(api_calls=0))
    registry.attach(agent, "sess-1")
    assert registry.lookup("sess-1") is None

    agent.stats = _stats(api_calls=1, last_prompt_tokens=90000)
    live = registry.lookup("sess-1")
    assert live["source"] == sm.SOURCE_LIVE
    assert live["context"]["used"] == 90000


def test_a_turn_that_has_not_called_the_model_is_never_read():
    access = FakeAccess()
    read: list[str] = []
    original = access.usage_stats
    access.usage_stats = lambda agent: (read.append("stats"), original(agent))[1]
    registry = _registry(access)
    agent = FakeAgent(stats=_stats(api_calls=0))
    registry.attach(agent, "sess-1")
    assert registry.lookup("sess-1") is None
    assert read == []


def test_the_previous_snapshot_serves_until_the_new_turn_calls_the_model():
    registry = _registry()
    first = FakeAgent()
    registry.attach(first, "sess-1")
    first.run_conversation()

    second = FakeAgent(stats=_stats(api_calls=0))
    registry.attach(second, "sess-1")
    assert registry.lookup("sess-1")["source"] == sm.SOURCE_LAST_TURN


def test_a_compression_that_moves_the_session_files_the_snapshot_under_both_ids():
    registry = _registry()
    agent = FakeAgent(session_id="sess-1")
    registry.attach(agent, "sess-1")
    agent.session_id = "sess-2"
    agent.run_conversation()
    assert registry.lookup("sess-1")["session_id"] == "sess-1"
    assert registry.lookup("sess-2")["session_id"] == "sess-2"


def test_tracking_does_not_keep_an_agent_alive():
    registry = _registry()
    agent = FakeAgent(stats=_stats(api_calls=1))
    registry.attach(agent, "sess-1")
    del agent
    gc.collect()
    assert registry.lookup("sess-1") is None


def test_snapshots_are_bounded():
    registry = _registry(max_snapshots=2)
    for index in range(3):
        agent = FakeAgent(session_id=f"sess-{index}")
        registry.attach(agent, f"sess-{index}")
        agent.run_conversation()
    assert registry.lookup("sess-0") is None
    assert registry.lookup("sess-2") is not None


def test_a_missing_hermes_helper_leaves_no_snapshot_and_does_not_break_the_turn():
    access = FakeAccess()
    access.fail_stats = True
    registry = _registry(access)
    agent = FakeAgent()
    registry.attach(agent, "sess-1")
    assert agent.run_conversation() == {"final_response": "done"}
    assert registry.lookup("sess-1") is None


def test_attaching_twice_wraps_once():
    registry = _registry()
    agent = FakeAgent()
    registry.attach(agent, "sess-1")
    registry.attach(agent, "sess-1")
    agent.run_conversation()
    assert len(agent.calls) == 1


# --------------------------------------------------------------------------- route


def test_route_requires_the_gateway_auth_check():
    registry = _registry()
    denied = asyncio.run(sm.handle_metrics(ClosedAdapter(), FakeRequest(), registry))
    assert denied.status == 401
    missing = asyncio.run(sm.handle_metrics(object(), FakeRequest(), registry))
    assert missing.status == 503


def test_route_answers_from_the_last_turn():
    registry = _registry(FakeAccess(window={"tier": "5m", "confidence": "declared", "reason": "requested"}))
    agent = FakeAgent()
    registry.attach(agent, "sess-1")
    agent.run_conversation()

    body = _body(asyncio.run(sm.handle_metrics(OpenAdapter(), FakeRequest(), registry)))
    assert body["bridge"] == {"version": sm.METRICS_API_VERSION}
    assert body["now"] == 1_700_000_000.0
    assert body["source"] == sm.SOURCE_LAST_TURN
    assert body["cache"]["warm_until"] == 1_700_000_300.0
    assert body["cache"]["tier"] == "5m"
    assert body["tokens"]["cache_read"] == 80000


def test_route_falls_back_to_the_session_store_after_a_restart():
    stored_stats = {"input_tokens": 10, "output_tokens": 20, "cache_read_tokens": 30, "cache_write_tokens": 0,
                    "reasoning_tokens": 0, "prompt_tokens": 40, "total_tokens": 30, "api_calls": 3,
                    "model": "alpha-large", "prompt_cache_warm_until": 1_700_000_120.0}
    access = FakeAccess(stored=(stored_stats, {"tier": "5m", "confidence": "declared", "reason": "requested"}))
    registry = _registry(access)

    body = _body(asyncio.run(sm.handle_metrics(OpenAdapter(), FakeRequest("sess-9"), registry)))
    assert access.stored_calls == ["sess-9"]
    assert body["source"] == sm.SOURCE_STORED
    assert body["token_scope"] == "session"
    assert body["context"] is None
    assert body["cache"]["warm_until"] == 1_700_000_120.0


def test_route_answers_empty_for_an_unknown_session():
    registry = _registry(FakeAccess(stored=None))
    response = asyncio.run(sm.handle_metrics(OpenAdapter(), FakeRequest("sess-missing"), registry))
    assert response.status == 200
    body = _body(response)
    assert body["source"] == sm.SOURCE_NONE
    assert body["context"] is None
    assert body["cache"]["warm_until"] is None
    assert body["tokens"]["output"] is None


def test_route_survives_a_store_failure():
    class BrokenAccess(FakeAccess):
        async def stored(self, adapter, session_id):
            raise RuntimeError("store layout changed")

    registry = _registry(BrokenAccess())
    body = _body(asyncio.run(sm.handle_metrics(OpenAdapter(), FakeRequest(), registry)))
    assert body["source"] == sm.SOURCE_NONE


# --------------------------------------------------------------------------- install


def _adapter_class():
    class Adapter:
        def _check_auth(self, request):
            return None

        def _create_agent(self, ephemeral_system_prompt=None, session_id=None, **kwargs):
            return FakeAgent(session_id=session_id or "sess-default")

        def _http_route_table(self):
            return [("GET", "/health", lambda request: None)]

    return Adapter


def test_install_adds_the_route_once_and_tracks_created_agents():
    adapter_cls = _adapter_class()
    registry = _registry()
    assert sm.install(adapter_cls, registry) is True
    assert sm.install(adapter_cls, registry) is True

    adapter = adapter_cls()
    routes = adapter._http_route_table()
    assert [(m, p) for m, p, _ in routes].count(("GET", sm.ROUTE_PATH)) == 1

    by_keyword = adapter._create_agent(session_id="sess-kw")
    by_keyword.run_conversation()
    by_position = adapter._create_agent(None, "sess-pos")
    by_position.run_conversation()
    assert registry.lookup("sess-kw") is not None
    assert registry.lookup("sess-pos") is not None

    handler = next(h for m, p, h in routes if p == sm.ROUTE_PATH)
    body = _body(asyncio.run(handler(FakeRequest("sess-kw"))))
    assert body["source"] == sm.SOURCE_LAST_TURN


def test_install_without_create_agent_still_serves_stored_figures():
    class Adapter:
        def _check_auth(self, request):
            return None

        def _http_route_table(self):
            return []

    assert sm.install(Adapter, _registry()) is True
    assert any(p == sm.ROUTE_PATH for _, p, _ in Adapter()._http_route_table())


def test_install_skips_when_the_route_table_is_missing():
    class Adapter:
        pass

    assert sm.install(Adapter, _registry()) is False
    assert sm.install(None) is False
