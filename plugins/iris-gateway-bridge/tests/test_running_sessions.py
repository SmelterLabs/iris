from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path


def _load():
    path = Path(__file__).resolve().parents[1] / "running_sessions.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge_running_sessions", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


rs = _load()


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


class _Clock:
    def __init__(self, now: float = 1000.0) -> None:
        self.now = now

    def __call__(self) -> float:
        self.now += 1.0
        return self.now


def test_registry_lists_a_session_only_while_a_turn_runs():
    registry = rs.RunningRegistry(clock=_Clock())
    assert registry.running() == []
    handle = registry.begin("sess-1")
    assert registry.running() == ["sess-1"]
    registry.end(handle)
    assert registry.running() == []


def test_registry_keeps_a_session_until_its_last_turn_ends():
    registry = rs.RunningRegistry(clock=_Clock())
    first = registry.begin("sess-1")
    second = registry.begin("sess-1")
    other = registry.begin("sess-2")
    registry.end(first)
    assert registry.running() == ["sess-1", "sess-2"]
    registry.end(second)
    assert registry.running() == ["sess-2"]
    registry.end(other)
    registry.end(other)  # ending twice is harmless
    assert registry.running() == []


def test_registry_ignores_a_missing_session_id():
    registry = rs.RunningRegistry(clock=_Clock())
    assert registry.begin(None) is None
    assert registry.begin("   ") is None
    registry.end(None)
    assert registry.running() == []


def test_registry_drops_a_turn_that_never_ended():
    clock = _Clock()
    registry = rs.RunningRegistry(clock=clock, stale_after=60)
    registry.begin("sess-lost")
    clock.now += 30
    registry.begin("sess-fresh")
    clock.now += 45
    assert registry.running() == ["sess-fresh"]


def _adapter_class(calls: list):
    class Adapter:
        def _check_auth(self, request):
            return getattr(request, "denied", None)

        def _http_route_table(self):
            return [("GET", "/health", None)]

        async def _run_agent(self, user_message, conversation_history, ephemeral_system_prompt=None,
                             session_id=None, **kwargs):
            calls.append((session_id, list(self.registry.running())))
            if user_message == "boom":
                raise RuntimeError("turn failed")
            return "ok", {}

    return Adapter


def _route(adapter):
    return next(row[2] for row in adapter._http_route_table() if row[1] == rs.ROUTE_PATH)


def test_install_adds_the_route_once_and_counts_turns():
    calls: list = []
    cls = _adapter_class(calls)
    registry = rs.RunningRegistry(clock=_Clock())
    cls.registry = registry
    assert rs.install(cls, registry) is True
    assert rs.install(cls, registry) is True
    adapter = cls()
    assert [row[1] for row in adapter._http_route_table()].count(rs.ROUTE_PATH) == 1

    request = type("Request", (), {})()
    assert _body(asyncio.run(_route(adapter)(request)))["session_ids"] == []

    assert asyncio.run(adapter._run_agent("hi", [], session_id="sess-kw")) == ("ok", {})
    assert asyncio.run(adapter._run_agent("hi", [], None, "sess-pos")) == ("ok", {})
    # Each turn saw itself as running, and nothing is left afterwards.
    assert calls == [("sess-kw", ["sess-kw"]), ("sess-pos", ["sess-pos"])]
    assert _body(asyncio.run(_route(adapter)(request))) == {
        "bridge": {"version": rs.RUNNING_API_VERSION},
        "session_ids": [],
    }


def test_a_failed_turn_stops_counting():
    calls: list = []
    cls = _adapter_class(calls)
    registry = rs.RunningRegistry(clock=_Clock())
    cls.registry = registry
    rs.install(cls, registry)
    adapter = cls()
    try:
        asyncio.run(adapter._run_agent("boom", [], session_id="sess-err"))
    except RuntimeError:
        pass
    else:  # pragma: no cover
        raise AssertionError("the turn's own error must pass through")
    assert registry.running() == []


def test_route_requires_the_gateway_auth_check():
    registry = rs.RunningRegistry(clock=_Clock())
    registry.begin("sess-1")

    class NoAuth:
        pass

    response = asyncio.run(rs.handle_running(NoAuth(), object(), registry))
    assert response.status == 503

    cls = _adapter_class([])
    denied = type("Request", (), {"denied": rs._error("no", 401, "unauthorized")})()
    response = asyncio.run(rs.handle_running(cls(), denied, registry))
    assert response.status == 401
    assert "session_ids" not in _body(response)


def test_install_without_run_agent_still_answers_empty():
    class Bare:
        def _check_auth(self, request):
            return None

        def _http_route_table(self):
            return []

    assert rs.install(Bare) is True
    adapter = Bare()
    assert _body(asyncio.run(_route(adapter)(object())))["session_ids"] == []


def test_install_refuses_an_unknown_adapter_layout():
    class NoTable:
        pass

    assert rs.install(NoTable) is False
    assert rs.install(None) is False
