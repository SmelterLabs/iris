from __future__ import annotations

import asyncio
import gc
import importlib.util
import json
import sys
import weakref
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
    """Stands in for the agent that runs a turn. ``during`` runs inside the turn, where the real
    agent would be calling the model."""

    def __init__(self, session_id="sess-1", stats=None, during=None):
        self.session_id = session_id
        self.stats = stats if stats is not None else _stats()
        self.during = during
        self.calls: list[tuple] = []

    @property
    def session_api_calls(self):
        return self.stats.get("api_calls", 0)

    def run_conversation(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        if self.during is not None:
            self.during(self)
        if kwargs.get("fail"):
            raise RuntimeError("turn failed")
        return {"final_response": "done"}


class FakeAccess:
    def __init__(self, window=None, stored=None, lineage=None):
        self.window = window
        self.stored_result = stored
        self.lineage_result = lineage
        self.stored_calls: list[str] = []
        self.fail_stats = False

    def usage_stats(self, agent):
        if self.fail_stats:
            raise RuntimeError("helper renamed upstream")
        return dict(agent.stats)

    def cache_window(self, agent):
        return self.window

    async def lineage(self, adapter, session_id):
        return self.lineage_result or (session_id,)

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


_CONTEXT = {"used": 84000, "max": 200000, "estimated": False, "max_defaulted": False, "compressions": 1}


def test_context_is_the_last_prompt_against_the_context_length():
    assert sm.context_view(_stats()) == _CONTEXT


def test_a_prompt_the_provider_counted_above_the_window_is_reported_as_counted():
    assert sm.context_view(_stats(last_prompt_tokens=250000))["used"] == 250000


def test_a_window_hermes_defaulted_is_flagged():
    assert sm.context_view(_stats(context_length_defaulted=True))["max_defaulted"] is True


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


def _turn(registry, agent, session_id="sess-1", **kwargs):
    return registry.tracked(agent.run_conversation, agent, session_id, **kwargs)


def test_a_finished_turn_leaves_a_snapshot():
    registry = _registry()
    agent = FakeAgent()

    assert _turn(registry, agent, user_message="hi") == {"final_response": "done"}
    assert agent.calls == [((), {"user_message": "hi"})]

    del agent
    gc.collect()
    snapshot = registry.lookup(("sess-1",))
    assert snapshot["source"] == sm.SOURCE_LAST_TURN
    assert snapshot["context"]["used"] == 84000
    assert snapshot["captured_at"] == 1_700_000_000.0


def test_a_failed_turn_still_leaves_a_snapshot_and_reraises():
    registry = _registry()
    try:
        _turn(registry, FakeAgent(), fail=True)
    except RuntimeError as exc:
        assert str(exc) == "turn failed"
    else:
        raise AssertionError("the turn's own error must propagate")
    assert registry.lookup(("sess-1",))["source"] == sm.SOURCE_LAST_TURN


def test_a_running_turn_follows_the_latest_model_request():
    registry = _registry()
    seen: list = []

    def during(agent):
        seen.append(registry.lookup(("sess-1",)))  # the turn has not called the model yet
        for prompt in (90000, 91000):
            agent.stats = _stats(api_calls=agent.stats["api_calls"] + 1, last_prompt_tokens=prompt)
            seen.append(registry.lookup(("sess-1",)))

    _turn(registry, FakeAgent(stats=_stats(api_calls=0), during=during))
    assert seen[0] is None
    assert [(s["source"], s["context"]["used"]) for s in seen[1:]] == [(sm.SOURCE_LIVE, 90000), (sm.SOURCE_LIVE, 91000)]
    after = registry.lookup(("sess-1",))
    assert (after["source"], after["context"]["used"]) == (sm.SOURCE_LAST_TURN, 91000)


def test_an_agent_that_has_not_called_the_model_is_never_read():
    access = FakeAccess()
    read: list[str] = []
    original = access.usage_stats
    access.usage_stats = lambda agent: (read.append("stats"), original(agent))[1]
    registry = _registry(access)
    _turn(registry, FakeAgent(stats=_stats(api_calls=0), during=lambda agent: registry.lookup(("sess-1",))))
    assert read == []
    assert registry.lookup(("sess-1",)) is None


def test_the_previous_snapshot_serves_until_the_new_turn_calls_the_model():
    registry = _registry()
    _turn(registry, FakeAgent())
    seen: list = []
    _turn(registry, FakeAgent(stats=_stats(api_calls=0), during=lambda agent: seen.append(registry.lookup(("sess-1",)))))
    assert seen[0]["source"] == sm.SOURCE_LAST_TURN


def test_an_agent_kept_across_turns_reports_each_turn_s_own_tokens():
    registry = _registry()
    agent = FakeAgent(stats=_stats(api_calls=2, output_tokens=640))
    agent.during = lambda a: setattr(a, "stats", _stats(api_calls=5, output_tokens=700, last_prompt_tokens=86000))
    _turn(registry, agent)
    snapshot = registry.lookup(("sess-1",))
    assert snapshot["tokens"]["api_calls"] == 3
    assert snapshot["tokens"]["output"] == 60
    # The context figure is a size, not a counter: it is the last prompt, never a difference.
    assert snapshot["context"]["used"] == 86000


def test_a_compression_that_moves_the_session_files_the_snapshot_under_both_ids():
    registry = _registry()
    agent = FakeAgent(session_id="sess-1", during=lambda a: setattr(a, "session_id", "sess-2"))
    _turn(registry, agent)
    assert registry.lookup(("sess-1",))["session_id"] == "sess-1"
    assert registry.lookup(("sess-2",))["session_id"] == "sess-2"


def test_a_conversation_answers_with_its_newest_turn_whichever_id_is_asked():
    times = iter([100.0, 100.0, 200.0, 200.0, 300.0])
    registry = sm.MetricsRegistry(FakeAccess(), clock=lambda: next(times))
    _turn(registry, FakeAgent(stats=_stats(last_prompt_tokens=150000)), "sess-root")
    _turn(registry, FakeAgent(stats=_stats(last_prompt_tokens=30000)), "sess-tip")
    assert registry.lookup(("sess-root", "sess-tip"))["context"]["used"] == 30000


def test_tracking_does_not_keep_an_agent_alive():
    registry = _registry()
    agent = FakeAgent(stats=_stats(api_calls=1))
    assert registry.begin(agent, "sess-1") == "sess-1"
    gone = weakref.ref(agent)
    del agent
    gc.collect()
    assert gone() is None
    assert registry.lookup(("sess-1",)) is None


def test_an_agent_that_cannot_be_weakly_referenced_is_not_tracked():
    registry = _registry()
    assert registry.begin(object.__new__(type("Slotted", (), {"__slots__": ("session_id",)})), "sess-1") is None
    assert registry.begin(None, "sess-1") is None


def test_snapshots_are_bounded():
    registry = _registry(max_snapshots=2)
    for index in range(3):
        _turn(registry, FakeAgent(session_id=f"sess-{index}"), f"sess-{index}")
    assert registry.lookup(("sess-0",)) is None
    assert registry.lookup(("sess-2",)) is not None


def test_a_missing_hermes_helper_leaves_no_snapshot_and_does_not_break_the_turn():
    access = FakeAccess()
    access.fail_stats = True
    registry = _registry(access)
    assert _turn(registry, FakeAgent()) == {"final_response": "done"}
    assert registry.lookup(("sess-1",)) is None


# --------------------------------------------------------------------------- Hermes access


def _hermes_usage_stats(monkeypatch, stats):
    monkeypatch.setitem(sys.modules, "gateway", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "gateway.session_usage", SimpleNamespace(usage_stats=lambda agent: dict(stats)))


def test_access_reports_the_answering_model_s_prompt_when_advisers_were_folded_in(monkeypatch):
    _hermes_usage_stats(monkeypatch, _stats(last_prompt_tokens=120000))
    agent = SimpleNamespace(
        context_compressor=SimpleNamespace(last_prompt_tokens=120000),
        _last_turn_usage={"prompt_tokens": 120000}, _last_prompt_size_tokens=84000)
    assert sm.HermesAccess().usage_stats(agent)["last_prompt_tokens"] == 84000

    # A record from an earlier response says nothing about the latest one.
    agent._last_turn_usage = {"prompt_tokens": 99000}
    assert sm.HermesAccess().usage_stats(agent)["last_prompt_tokens"] == 120000


def test_access_flags_a_window_the_resolver_defaulted(monkeypatch):
    _hermes_usage_stats(monkeypatch, _stats(context_length=256000))
    access = sm.HermesAccess()

    def agent(default):
        return SimpleNamespace(context_compressor=SimpleNamespace(last_prompt_tokens=84000, _context_default=default))

    assert access.usage_stats(agent(("alpha-large", "", 256000)))["context_length_defaulted"] is True
    assert access.usage_stats(agent(("alpha-large", "", None)))["context_length_defaulted"] is False
    assert access.usage_stats(agent(None))["context_length_defaulted"] is False


# --------------------------------------------------------------------------- route


def test_route_requires_the_gateway_auth_check():
    registry = _registry()
    denied = asyncio.run(sm.handle_metrics(ClosedAdapter(), FakeRequest(), registry))
    assert denied.status == 401
    missing = asyncio.run(sm.handle_metrics(object(), FakeRequest(), registry))
    assert missing.status == 503


def test_route_answers_from_the_last_turn():
    registry = _registry(FakeAccess(window={"tier": "5m", "confidence": "declared", "reason": "requested"}))
    _turn(registry, FakeAgent(stats=_stats(api_calls=0), during=lambda agent: setattr(agent, "stats", _stats())))

    body = _body(asyncio.run(sm.handle_metrics(OpenAdapter(), FakeRequest(), registry)))
    assert body["bridge"] == {"version": sm.METRICS_API_VERSION}
    assert body["now"] == 1_700_000_000.0
    assert body["source"] == sm.SOURCE_LAST_TURN
    assert body["context"] == _CONTEXT
    assert body["cache"]["warm_until"] == 1_700_000_300.0
    assert body["cache"]["tier"] == "5m"
    assert body["tokens"]["cache_read"] == 80000


def test_route_answers_the_asked_id_with_the_figures_of_the_compressed_continuation():
    access = FakeAccess(lineage=("sess-root", "sess-tip"))
    registry = _registry(access)
    _turn(registry, FakeAgent(session_id="sess-tip", stats=_stats(last_prompt_tokens=30000)), "sess-tip")

    body = _body(asyncio.run(sm.handle_metrics(OpenAdapter(), FakeRequest("sess-root"), registry)))
    assert body["session_id"] == "sess-root"
    assert body["context"]["used"] == 30000


def test_route_survives_a_lineage_it_cannot_read():
    class BrokenAccess(FakeAccess):
        async def lineage(self, adapter, session_id):
            raise AttributeError("store layout changed")

    registry = _registry(BrokenAccess())
    _turn(registry, FakeAgent())
    body = _body(asyncio.run(sm.handle_metrics(OpenAdapter(), FakeRequest(), registry)))
    assert body["source"] == sm.SOURCE_LAST_TURN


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


def _turn_runner_class():
    class TurnRunner:
        """The gateway's turn runner: handed an agent the gateway built elsewhere, it runs one turn."""

        def __init__(self, session_id):
            self._ctx = SimpleNamespace(session_id=session_id)

        def _run_conversation_with_approval(self, agent, agent_history, *, on_event=None):
            return agent.run_conversation(agent_history, on_event=on_event)

    return TurnRunner


_STORED_ROW = {"input_tokens": 900, "output_tokens": 70, "cache_read_tokens": 5000, "cache_write_tokens": 40,
               "reasoning_tokens": 0, "prompt_tokens": 5940, "total_tokens": 970, "api_calls": 31,
               "model": "alpha-large"}


def test_a_gateway_whose_turn_runner_runs_every_turn_still_reports_the_context_size():
    """The shape that left the status bar without a context figure: the gateway's session
    authority runs each turn through its turn runner on an agent it builds itself, so the API
    adapter's ``_create_agent`` is never called, and the agent is dropped when the turn ends."""
    adapter_cls = _adapter_class()
    runner_cls = _turn_runner_class()
    created: list = []
    original_create = adapter_cls._create_agent
    adapter_cls._create_agent = lambda self, *a, **k: created.append(1) or original_create(self, *a, **k)
    registry = _registry(FakeAccess(stored=(dict(_STORED_ROW), None)))
    assert sm.install(adapter_cls, registry, turn_runner_cls=runner_cls) is True
    handler = next(h for m, p, h in adapter_cls()._http_route_table() if p == sm.ROUTE_PATH)

    during: list = []
    agent = FakeAgent(stats=_stats(api_calls=0))

    def model_request(a):
        a.stats = _stats(api_calls=1, last_prompt_tokens=84000)
        during.append(_body(asyncio.run(handler(FakeRequest()))))

    agent.during = model_request
    gone = weakref.ref(agent)
    result = runner_cls("sess-1")._run_conversation_with_approval(agent, ["history"], on_event="cb")
    assert result == {"final_response": "done"}
    assert agent.calls == [((["history"],), {"on_event": "cb"})]
    assert created == []
    assert (during[0]["source"], during[0]["context"]["used"]) == (sm.SOURCE_LIVE, 84000)

    del agent  # the gateway drops the agent at the end of the turn
    gc.collect()
    assert gone() is None
    body = _body(asyncio.run(handler(FakeRequest())))
    assert body["source"] == sm.SOURCE_LAST_TURN
    assert body["context"] == _CONTEXT


def test_install_wraps_the_turn_runner_once():
    adapter_cls = _adapter_class()
    runner_cls = _turn_runner_class()
    registry = _registry()
    assert sm.install(adapter_cls, registry, turn_runner_cls=runner_cls) is True
    wrapped = runner_cls._run_conversation_with_approval
    # A second adapter class (or a plugin reload) must not wrap the shared runner again.
    assert sm.install(_adapter_class(), registry, turn_runner_cls=runner_cls) is True
    assert runner_cls._run_conversation_with_approval is wrapped

    agent = FakeAgent()
    runner_cls("sess-1")._run_conversation_with_approval(agent, [])
    assert len(agent.calls) == 1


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
    by_position.run_conversation(user_message="hi")
    assert by_position.calls == [((), {"user_message": "hi"})]
    assert registry.lookup(("sess-kw",)) is not None
    assert registry.lookup(("sess-pos",)) is not None

    handler = next(h for m, p, h in routes if p == sm.ROUTE_PATH)
    body = _body(asyncio.run(handler(FakeRequest("sess-kw"))))
    assert body["source"] == sm.SOURCE_LAST_TURN


def test_a_created_agent_is_not_kept_alive_by_its_tracking():
    adapter_cls = _adapter_class()
    assert sm.install(adapter_cls, _registry()) is True
    agent = adapter_cls()._create_agent(session_id="sess-1")
    agent.run_conversation()
    gone = weakref.ref(agent)
    del agent
    gc.collect()
    assert gone() is None


def test_install_without_any_turn_hook_still_serves_stored_figures():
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
