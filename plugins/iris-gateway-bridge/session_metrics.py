"""Per-session context, token and prompt-cache figures for Iris's status bar.

Route (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET /api/iris/sessions/{session_id}/metrics``

The stock API server reports only a turn's token totals, on the terminal run event. The figures a
status bar needs beyond that already exist on the agent that ran the turn: the size of its last
prompt, the model's context length and Hermes's own prompt-cache clock. This module reads them
without changing how a turn runs:

- A gateway runs a session's turn on an agent, and the figures live on that agent. Two places hand
  an agent a turn, depending on the gateway's build, and both are wrapped so the agent is tracked
  by session id (weakly) for the length of the turn and one snapshot is recorded when it ends:
  ``TurnRunner._run_conversation_with_approval`` (a gateway whose session authority runs every
  turn, whatever route or platform started it) and ``APIServerAdapter._create_agent`` (a gateway
  that builds an agent per API request).
- While a turn runs the route answers from the agent (``source: "live"``); afterwards from the
  snapshot (``"last_turn"``). The gateway may keep the agent for the next turn or drop it the
  moment the turn ends, so nothing is read from an agent between turns.
- After a gateway restart neither exists, so it answers from the session store: cumulative token
  counters and the saved cache clock (``"stored"``), with no context size.
- A compression continues a conversation under a new session id. The route answers any id of the
  conversation with its newest figures.

What the context figures are:

- ``used`` is the prompt size the provider reported for the session's most recent model request
  (uncached input, cache reads and cache writes together), as Hermes recorded it on the agent. It
  is marked ``estimated`` only when Hermes holds its own estimate instead: the provider reported
  no usage for that request.
- ``max`` is the context window Hermes resolved for the model on the agent, which follows a model
  switch. ``max_defaulted`` says Hermes found no declared window and fell back to its default.

Design rules:

- Nothing is computed here that Hermes does not already compute. Figures come from
  ``gateway.session_usage.usage_stats`` and ``agent.prompt_cache_clock``; each is imported lazily
  and a missing helper leaves its part of the answer empty instead of breaking the gateway.
- A figure that is not known is ``null``. Nothing is estimated or defaulted to zero.
- The answer is rebuilt from an allow-list of numeric and short text fields; no prompt text,
  credential or route URL is copied.
- Reading never changes a session and never calls a model.
"""

from __future__ import annotations

import asyncio
import dataclasses
import functools
import json
import logging
import math
import threading
import time
import weakref
from collections import OrderedDict
from types import SimpleNamespace
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

METRICS_API_VERSION = 1
ROUTE_PATH = "/api/iris/sessions/{session_id}/metrics"
MAX_SNAPSHOTS = 256

SOURCE_LIVE = "live"
SOURCE_LAST_TURN = "last_turn"
SOURCE_STORED = "stored"
SOURCE_NONE = "none"
_DEFAULT_REGISTRY: Optional["MetricsRegistry"] = None

# (answer key, ``usage_stats`` key). ``prompt`` is the whole prompt including cached tokens;
# ``input`` is the part that was not served from the cache.
_TOKEN_FIELDS: tuple[tuple[str, str], ...] = (
    ("input", "input_tokens"),
    ("prompt", "prompt_tokens"),
    ("output", "output_tokens"),
    ("cache_read", "cache_read_tokens"),
    ("cache_write", "cache_write_tokens"),
    ("reasoning", "reasoning_tokens"),
    ("total", "total_tokens"),
    ("api_calls", "api_calls"),
)
_STORED_COUNTERS: tuple[str, ...] = (
    "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens")


# --------------------------------------------------------------------------- pure helpers


def _text(value: Any, limit: int = 200) -> Optional[str]:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned[:limit] if cleaned else None


def _number(value: Any) -> Optional[float]:
    """A finite, non-negative number; None for anything else (bools included)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) and number >= 0 else None


def _count(value: Any) -> Optional[int]:
    number = _number(value)
    return int(number) if number is not None else None


def context_view(stats: dict[str, Any]) -> Optional[dict[str, Any]]:
    """Context occupancy: the last prompt's size against the model's context window. None unless
    both are known. ``used`` is not clamped: a prompt the provider counted above the window means
    the window is wrong, and hiding that would make both figures look right."""
    used = _count(stats.get("last_prompt_tokens")) or 0
    maximum = _count(stats.get("context_length")) or 0
    if used <= 0 or maximum <= 0:
        return None
    source = _text(stats.get("context_source")) or "provider_usage"
    return {
        "used": used,
        "max": maximum,
        # Anything but the provider's own usage report is an estimate of the prompt size.
        "estimated": source != "provider_usage",
        "max_defaulted": stats.get("context_length_defaulted") is True,
        "compressions": _count(stats.get("compression_count")) or 0,
    }


def tokens_view(stats: dict[str, Any]) -> dict[str, Optional[int]]:
    return {key: _count(stats.get(source)) for key, source in _TOKEN_FIELDS}


def cache_view(stats: dict[str, Any], window: Optional[dict[str, Any]]) -> dict[str, Any]:
    """The prompt cache's end as Hermes's clock reports it. ``warm_until`` is epoch seconds, ``0``
    when the next request certainly rewrites the prefix, and ``None`` when nothing is known: no
    cache was touched, or the route publishes no lifetime."""
    warm_until = _number(stats.get("prompt_cache_warm_until"))
    view: dict[str, Any] = {
        "warm_until": warm_until,
        "tier": None,
        "confidence": None,
        "reason": None,
    }
    if isinstance(window, dict):
        view["tier"] = _text(window.get("tier"), 40)
        view["confidence"] = _text(window.get("confidence"), 40)
        view["reason"] = _text(window.get("reason"), 80)
    elif warm_until is None:
        # No cache event at all: the last turn neither read nor wrote a cached prefix.
        view["reason"] = "no_cache_activity"
    return view


def build_metrics(
    session_id: str,
    stats: dict[str, Any],
    window: Optional[dict[str, Any]],
    *,
    source: str,
    captured_at: float,
) -> dict[str, Any]:
    """The answer for one session, from a ``usage_stats`` shaped dict and a cache window dict."""
    return {
        "session_id": session_id,
        "source": source,
        "captured_at": round(float(captured_at), 3),
        "model": _text(stats.get("model")),
        "provider": _text(stats.get("provider")),
        # A per-request agent counts one turn; the store holds the session's running totals.
        "token_scope": "session" if source == SOURCE_STORED else "turn",
        "tokens": tokens_view(stats),
        "context": context_view(stats),
        "cache": cache_view(stats, window),
    }


def empty_metrics(session_id: str, now: float) -> dict[str, Any]:
    return build_metrics(session_id, {}, None, source=SOURCE_NONE, captured_at=now)


# --------------------------------------------------------------------------- Hermes access


class HermesAccess:
    """Every read of Hermes internals, imported lazily so a rename upstream empties one figure."""

    def usage_stats(self, agent: Any) -> dict[str, Any]:
        from gateway.session_usage import usage_stats

        stats = usage_stats(agent)
        if not isinstance(stats, dict):
            return {}
        compressor = getattr(agent, "context_compressor", None)
        # With several models answering one turn, Hermes adds the advisers' prompts to the figure
        # its compressor keeps. The size of the answering model's own prompt is recorded beside
        # it; it is used only when both came from the same response.
        last_usage = getattr(agent, "_last_turn_usage", None)
        own_prompt = _count(getattr(agent, "_last_prompt_size_tokens", None)) or 0
        recorded = _count(getattr(compressor, "last_prompt_tokens", None)) or 0
        if (isinstance(last_usage, dict) and own_prompt > 0 and recorded > 0
                and last_usage.get("prompt_tokens") == recorded
                and stats.get("context_source") == "provider_usage"):
            stats["last_prompt_tokens"] = min(own_prompt, recorded)
        # The resolver records when a window is its own default and not one a source declared.
        default = getattr(compressor, "_context_default", None)
        stats["context_length_defaulted"] = (
            isinstance(default, tuple) and len(default) == 3
            and default[2] is not None and default[2] == stats.get("context_length"))
        return stats

    def cache_window(self, agent: Any) -> Optional[dict[str, Any]]:
        try:
            from agent.prompt_cache_clock import cache_window

            window = cache_window(agent)
        except Exception:
            return None
        if window is None:
            return None
        return dataclasses.asdict(window) if dataclasses.is_dataclass(window) else None

    async def lineage(self, adapter: Any, session_id: str) -> tuple[str, ...]:
        """Every id the conversation has had across compressions, the asked one first."""
        store = adapter._store_beside(await adapter._ensure_store_async())
        ids = [session_id]
        if store is not None:
            for walk in (store.aio.lineage.lineage, store.aio.lineage.chain):
                ids.extend(sid for sid in map(str, await walk(session_id)) if sid not in ids)
        return tuple(ids)

    async def stored(self, adapter: Any, session_id: str) -> Optional[tuple[dict[str, Any], Optional[dict[str, Any]]]]:
        """``(stats, cache window)`` from the session store, or None when the session is unknown."""
        store = adapter._store_beside(await adapter._ensure_store_async())
        if store is None:
            return None
        session = await store.aio.sessions.get(session_id)
        if session is None:
            return None
        counters = {key: _count(getattr(session, key, None)) or 0 for key in _STORED_COUNTERS}
        stats: dict[str, Any] = {
            **counters,
            "prompt_tokens": counters["input_tokens"] + counters["cache_read_tokens"] + counters["cache_write_tokens"],
            "total_tokens": counters["input_tokens"] + counters["output_tokens"],
            "api_calls": _count(getattr(session, "api_call_count", None)) or 0,
            "model": getattr(session, "model", None),
        }
        window: Optional[dict[str, Any]] = None
        try:
            window, warm_until = await asyncio.to_thread(self._stored_cache, store, session, session_id)
            if warm_until is not None:
                stats["prompt_cache_warm_until"] = warm_until
        except Exception:
            logger.debug("iris-gateway-bridge: stored cache clock unavailable", exc_info=True)
        return stats, window

    @staticmethod
    def _stored_cache(store: Any, session: Any, session_id: str) -> tuple[Optional[dict[str, Any]], Optional[float]]:
        from agent.prompt_cache_clock import (
            current_generation, stored_cache_window, stored_prompt_cache_warm_until)

        raw_clock = getattr(session, "prompt_cache_clock", None)
        if not raw_clock:
            return None, None
        config = getattr(session, "model_config", None)
        config = dict(config) if isinstance(config, dict) else {}
        route = (config.get("provider"), config.get("base_url"), getattr(session, "model", None))
        generation = current_generation(getattr(store, "usage", None), session_id)
        window = stored_cache_window(raw_clock, session_id=session_id, generation=generation, saved_route=route)
        warm_until = stored_prompt_cache_warm_until(
            raw_clock, session_id=session_id, generation=generation, saved_route=route)
        return (window if isinstance(window, dict) else None), warm_until


# --------------------------------------------------------------------------- registry


class MetricsRegistry:
    """Agents by session id (weak) while they run a turn, and the snapshot each finished turn left."""

    def __init__(self, access: Any = None, *, max_snapshots: int = MAX_SNAPSHOTS,
                 clock: Callable[[], float] = time.time) -> None:
        self._access = access if access is not None else HermesAccess()
        self._max = max(1, int(max_snapshots))
        self._clock = clock
        self._lock = threading.Lock()
        # session id -> (weak agent, its token counters when the turn began)
        self._live: dict[str, tuple[Callable[[], Any], dict[str, Optional[int]]]] = {}
        self._snapshots: OrderedDict[str, dict[str, Any]] = OrderedDict()

    @property
    def access(self) -> Any:
        return self._access

    def now(self) -> float:
        return float(self._clock())

    def live_count(self) -> int:
        """Number of sessions currently mid-turn with a live agent reference."""
        with self._lock:
            stale = [sid for sid, (ref, _base) in self._live.items() if ref() is None]
            for sid in stale:
                del self._live[sid]
            return len(self._live)

    def _read(self, agent: Any, session_id: str, source: str,
              base: dict[str, Optional[int]]) -> Optional[dict[str, Any]]:
        # Only an agent that has finished a model call is read: by then it has set up its own
        # counters and cache clock, so this read observes and initialises nothing.
        if (_count(getattr(agent, "session_api_calls", 0)) or 0) <= 0:
            return None
        try:
            stats = self._access.usage_stats(agent)
        except Exception:
            logger.debug("iris-gateway-bridge: usage_stats unavailable", exc_info=True)
            return None
        if not isinstance(stats, dict):
            return None
        try:
            window = self._access.cache_window(agent)
        except Exception:
            window = None
        payload = build_metrics(session_id, stats, window, source=source, captured_at=self.now())
        # An agent the gateway kept from an earlier turn counts from when it was built; the
        # turn's own tokens are what it added since the turn began.
        payload["tokens"] = {
            key: value if value is None or base.get(key) is None else max(0, value - base[key])
            for key, value in payload["tokens"].items()}
        return payload

    def begin(self, agent: Any, session_id: Any) -> Optional[str]:
        """Track ``agent`` for the turn it is about to run. Returns the id to pass to ``finish``,
        or None when the agent cannot be tracked."""
        sid = _text(session_id) or _text(getattr(agent, "session_id", None))
        if agent is None or not sid:
            return None
        try:
            ref: Callable[[], Any] = weakref.ref(agent)
        except TypeError:
            return None  # not weak-referenceable: never hold an agent alive for a status bar
        before = self._read(agent, sid, SOURCE_LIVE, {})
        with self._lock:
            self._live[sid] = (ref, before["tokens"] if before is not None else {})
        return sid

    def finish(self, agent: Any, session_id: str) -> None:
        """Snapshot the turn that just ended. A compression may have moved the turn to a new
        session id, so the snapshot is filed under both."""
        ids = [session_id]
        final_id = _text(getattr(agent, "session_id", None))
        if final_id and final_id != session_id:
            ids.append(final_id)
        with self._lock:
            _ref, base = self._live.get(session_id, (None, {}))
            for sid in ids:
                entry = self._live.get(sid)
                if entry is not None and entry[0]() in (agent, None):
                    del self._live[sid]
        snapshot = self._read(agent, session_id, SOURCE_LAST_TURN, base)
        if snapshot is None:
            return
        with self._lock:
            for sid in ids:
                self._snapshots.pop(sid, None)
                self._snapshots[sid] = {**snapshot, "session_id": sid}
            while len(self._snapshots) > self._max:
                self._snapshots.popitem(last=False)

    def lookup(self, session_ids: tuple[str, ...]) -> Optional[dict[str, Any]]:
        """The freshest in-memory answer for a conversation known by ``session_ids``: a running
        turn that has called the model, else the newest finished turn, else None."""
        with self._lock:
            live = [(sid, *self._live[sid]) for sid in session_ids if sid in self._live]
            snapshots = [self._snapshots[sid] for sid in session_ids if sid in self._snapshots]
        for sid, ref, base in live:
            agent = ref()
            if agent is not None:
                payload = self._read(agent, sid, SOURCE_LIVE, base)
                if payload is not None:
                    return payload
        return dict(max(snapshots, key=lambda snapshot: snapshot["captured_at"])) if snapshots else None

    def tracked(self, run: Callable[..., Any], agent: Any, session_id: Any, *args: Any, **kwargs: Any) -> Any:
        """``run(*args, **kwargs)`` as one tracked turn of ``agent``. Tracking never changes the
        turn: its result and its error pass through, and a tracking failure is only logged."""
        sid = None
        try:
            sid = self.begin(agent, session_id)
        except Exception:
            logger.debug("iris-gateway-bridge: agent tracking failed", exc_info=True)
        try:
            return run(*args, **kwargs)
        finally:
            if sid is not None:
                try:
                    self.finish(agent, sid)
                except Exception:
                    logger.debug("iris-gateway-bridge: turn snapshot failed", exc_info=True)


# --------------------------------------------------------------------------- HTTP


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status)
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(status=status, text=json.dumps(payload), body=json.dumps(payload).encode())


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status)


async def handle_metrics(adapter: Any, request: Any, registry: MetricsRegistry) -> Any:
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        # Fail closed: never serve session figures without the gateway's own bearer check.
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    if (denied := check(request)) is not None:
        return denied
    session_id = _text(request.match_info.get("session_id"))
    if not session_id:
        return _error("Missing session id.", 400, "invalid_session_id")

    try:
        session_ids = await registry.access.lineage(adapter, session_id)
    except Exception:
        logger.debug("iris-gateway-bridge: session lineage unavailable", exc_info=True)
        session_ids = (session_id,)
    payload = await asyncio.to_thread(registry.lookup, session_ids)
    if payload is not None:
        payload["session_id"] = session_id
    else:
        try:
            stored = await registry.access.stored(adapter, session_id)
        except Exception:
            logger.debug("iris-gateway-bridge: stored session metrics unavailable", exc_info=True)
            stored = None
        if stored is None:
            payload = empty_metrics(session_id, registry.now())
        else:
            stats, window = stored
            payload = build_metrics(session_id, stats, window, source=SOURCE_STORED, captured_at=registry.now())
    # ``now`` lets a client on another machine turn ``warm_until`` into time left without trusting
    # that the two clocks agree.
    return _json({"bridge": {"version": METRICS_API_VERSION}, "now": round(registry.now(), 3), **payload})


def _session_id_argument(args: tuple, kwargs: dict[str, Any]) -> Any:
    """``session_id`` as ``_create_agent`` receives it: by keyword, or second positional."""
    if "session_id" in kwargs:
        return kwargs["session_id"]
    return args[1] if len(args) > 1 else None


def _track_created_agents(adapter_cls: Any, registry: MetricsRegistry) -> bool:
    """A gateway that builds an agent per API request: track each one over its ``run_conversation``."""
    create = adapter_cls.__dict__.get("_create_agent")
    if not callable(create):
        return False

    @functools.wraps(create)
    def _wrapped_create_agent(self: Any, *args: Any, **kwargs: Any) -> Any:
        agent = create(self, *args, **kwargs)
        # The class function, not the bound method: a bound method stored on the agent would
        # reference the agent from itself and delay its collection.
        func = getattr(type(agent), "run_conversation", None)
        if callable(func) and not getattr(agent, "_iris_metrics_attached", False):
            try:
                ref = weakref.ref(agent)
                session_id = _session_id_argument(args, kwargs)

                @functools.wraps(func)
                def run_conversation(*run_args: Any, **run_kwargs: Any) -> Any:
                    target = ref()
                    return registry.tracked(func, target, session_id, target, *run_args, **run_kwargs)

                agent.run_conversation = run_conversation
                agent._iris_metrics_attached = True
            except Exception:
                logger.debug("iris-gateway-bridge: agent tracking failed", exc_info=True)
        return agent

    adapter_cls._create_agent = _wrapped_create_agent
    return True


def _track_runner_turns(turn_runner_cls: Any, registry: MetricsRegistry) -> bool:
    """A gateway whose turn runner runs every turn: track the agent it hands each turn to."""
    run = getattr(turn_runner_cls, "__dict__", {}).get("_run_conversation_with_approval")
    if not callable(run):
        return False
    if getattr(run, "_iris_session_metrics_patched", False):
        return True

    @functools.wraps(run)
    def _wrapped_run(self: Any, agent: Any, *args: Any, **kwargs: Any) -> Any:
        session_id = getattr(getattr(self, "_ctx", None), "session_id", None)
        return registry.tracked(run, agent, session_id, self, agent, *args, **kwargs)

    _wrapped_run._iris_session_metrics_patched = True  # type: ignore[attr-defined]
    turn_runner_cls._run_conversation_with_approval = _wrapped_run
    return True


def _hermes_turn_runner() -> Any:
    try:
        from gateway.run_turn_runner import TurnRunner
    except ImportError:
        return None
    return TurnRunner


def install(adapter_cls: Any, registry: Optional[MetricsRegistry] = None, turn_runner_cls: Any = None) -> bool:
    """Track the agents that run turns and add the metrics route, all idempotently."""
    if adapter_cls is None:
        return False
    table = adapter_cls.__dict__.get("_http_route_table")
    if not callable(table):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; session metrics skipped")
        return False
    if getattr(table, "_iris_session_metrics_patched", False):
        return True
    global _DEFAULT_REGISTRY
    shared = registry if registry is not None else MetricsRegistry()
    _DEFAULT_REGISTRY = shared

    runner_cls = turn_runner_cls if turn_runner_cls is not None else _hermes_turn_runner()
    # Both are wrapped when both exist: which one runs a turn is the gateway's choice at run time.
    hooked = [_track_runner_turns(runner_cls, shared), _track_created_agents(adapter_cls, shared)]
    if not any(hooked):
        # The route still answers from the session store.
        logger.warning("iris-gateway-bridge: no turn hook found upstream; context size and live figures unavailable")

    @functools.wraps(table)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(table(self, *args, **kwargs))
        if not any(len(row) >= 2 and (row[0], row[1]) == ("GET", ROUTE_PATH) for row in routes):
            async def _route(request: Any, __adapter: Any = self) -> Any:
                return await handle_metrics(__adapter, request, shared)

            _route.__name__ = "iris_handle_session_metrics"
            routes.append(("GET", ROUTE_PATH, _route))
        return routes

    _wrapped_route_table._iris_session_metrics_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
