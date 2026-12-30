"""Which sessions have a turn in progress on this gateway, for the Iris sidebar.

Iris marks a session as working while it streams that session's turn itself. A turn started by
anything else (another client, another agent's message) is invisible to it,
because the gateway's session list carries no "running" flag. This module counts the turns the
API server is running per session and serves the ids at ``GET /api/iris/sessions/running``.

Only ids are served: no titles, no message text. The route uses the gateway's own bearer check
and fails closed without it.
"""

from __future__ import annotations

import functools
import json
import logging
import threading
import time
from types import SimpleNamespace
from typing import Any, Optional

logger = logging.getLogger(__name__)

RUNNING_API_VERSION = 1
ROUTE_PATH = "/api/iris/sessions/running"
# A turn that never reports its end (a killed worker) stops counting after this long.
STALE_AFTER_SECONDS = 6 * 60 * 60
MAX_IDS = 500
_DEFAULT_REGISTRY: Optional["RunningRegistry"] = None


class RunningRegistry:
    """Turns in progress per session id. Safe to call from any thread."""

    def __init__(self, *, clock: Any = time.time, stale_after: float = STALE_AFTER_SECONDS) -> None:
        self._clock = clock
        self._stale_after = stale_after
        self._lock = threading.Lock()
        self._turns: dict[str, list[float]] = {}

    def begin(self, session_id: Any) -> Optional[tuple[str, float]]:
        """Count one turn for ``session_id``. Returns the handle to pass to ``end``."""
        if not isinstance(session_id, str) or not session_id.strip():
            return None
        key = session_id.strip()
        started = float(self._clock())
        with self._lock:
            self._turns.setdefault(key, []).append(started)
        return key, started

    def end(self, handle: Optional[tuple[str, float]]) -> None:
        if handle is None:
            return
        key, started = handle
        with self._lock:
            starts = self._turns.get(key)
            if not starts:
                return
            try:
                starts.remove(started)
            except ValueError:
                starts.pop(0)
            if not starts:
                self._turns.pop(key, None)

    def is_running(self, session_id: str) -> bool:
        """Exact check for mutations, including turns beyond the sidebar's list cap."""
        with self._lock:
            return bool(self._turns.get(session_id))

    def running(self) -> list[str]:
        """Session ids with a turn in progress, oldest turn first."""
        cutoff = float(self._clock()) - self._stale_after
        with self._lock:
            for key in list(self._turns):
                fresh = [s for s in self._turns[key] if s >= cutoff]
                if fresh:
                    self._turns[key] = fresh
                else:
                    self._turns.pop(key, None)
            ordered = sorted(self._turns.items(), key=lambda item: min(item[1]))
        return [key for key, _ in ordered][:MAX_IDS]


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status)
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(status=status, text=json.dumps(payload), body=json.dumps(payload).encode())


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status)


async def handle_running(adapter: Any, request: Any, registry: RunningRegistry) -> Any:
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        # Fail closed: never list sessions without the gateway's own bearer check.
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    if (denied := check(request)) is not None:
        return denied
    return _json({"bridge": {"version": RUNNING_API_VERSION}, "session_ids": registry.running()})


def _session_id_argument(args: tuple, kwargs: dict[str, Any]) -> Any:
    """``session_id`` as ``_run_agent`` receives it: by keyword, or fourth positional after ``self``."""
    if "session_id" in kwargs:
        return kwargs["session_id"]
    return args[3] if len(args) > 3 else None


def install(adapter_cls: Any, registry: Optional[RunningRegistry] = None) -> bool:
    """Count the adapter's turns per session and add the route, both idempotently."""
    if adapter_cls is None:
        return False
    table = adapter_cls.__dict__.get("_http_route_table")
    if not callable(table):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; running sessions skipped")
        return False
    if getattr(table, "_iris_running_sessions_patched", False):
        return True
    global _DEFAULT_REGISTRY
    shared = registry if registry is not None else RunningRegistry()
    _DEFAULT_REGISTRY = shared

    run = adapter_cls.__dict__.get("_run_agent")
    if callable(run):
        @functools.wraps(run)
        async def _wrapped_run_agent(self: Any, *args: Any, **kwargs: Any) -> Any:
            handle = None
            try:
                handle = shared.begin(_session_id_argument(args, kwargs))
            except Exception:
                logger.debug("iris-gateway-bridge: turn tracking failed", exc_info=True)
            try:
                return await run(self, *args, **kwargs)
            finally:
                try:
                    shared.end(handle)
                except Exception:
                    logger.debug("iris-gateway-bridge: turn tracking failed", exc_info=True)

        adapter_cls._run_agent = _wrapped_run_agent
        adapter_cls._iris_running = shared
    else:
        # The route still answers, with an empty list.
        logger.warning("iris-gateway-bridge: _run_agent not found; running sessions unavailable")

    @functools.wraps(table)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(table(self, *args, **kwargs))
        if not any(len(row) >= 2 and (row[0], row[1]) == ("GET", ROUTE_PATH) for row in routes):
            async def _route(request: Any, __adapter: Any = self) -> Any:
                return await handle_running(__adapter, request, shared)

            _route.__name__ = "iris_handle_running_sessions"
            routes.append(("GET", ROUTE_PATH, _route))
        return routes

    _wrapped_route_table._iris_running_sessions_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
