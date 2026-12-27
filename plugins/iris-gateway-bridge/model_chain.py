"""Fallback model chain of a Hermes profile, and a record of the switches it causes.

Hermes walks an ordered chain of fallback models by itself (``fallback_providers`` in the
profile's ``config.yaml``): when the current model cannot answer, it moves to the next entry in
the middle of the turn, with the same messages, so no tool runs twice. What the stock ``:8642``
API lacks is a way to read or write that chain, and any sign on the ``/v1/runs`` event stream
that a switch happened. This module adds both:

- ``GET /api/iris/model/fallback`` returns the chain of the profile the request addresses.
- ``PUT /api/iris/model/fallback`` replaces it. Hermes reads the chain again for every run, so
  the next run uses it without a gateway restart.
- ``GET /api/iris/sessions/{session_id}/model-events`` lists the switches Hermes made in that
  session's recent turns: which model could not answer and which one took over.

Like every route of this plugin they are added through ``_http_route_table``, so the gateway
also registers them under ``/p/<profile>`` and scopes them to that profile, and each handler
first runs the gateway's own bearer check.

Only provider and model ids are ever returned. An entry of the chain can carry an endpoint or
the name of a key variable; those stay in the file, are kept when the same model is written
again, and are never sent to a client. The ids are read, answered and saved as written in the
configuration, and a client cannot add an environment reference to it (see "environment
references" in ``tool_routes.py``).
"""

from __future__ import annotations

import asyncio
import functools
import inspect
import json
import logging
import re
import threading
import time
import weakref
from collections import OrderedDict
from types import SimpleNamespace
from typing import Any, Callable, Optional

from .tool_routes import (
    answer_as_sent, config_in_use, config_lock, expand, has_reference, stored_config)

logger = logging.getLogger(__name__)

API_VERSION = 1
CHAIN_ROUTE = "/api/iris/model/fallback"
EVENTS_ROUTE = "/api/iris/sessions/{session_id}/model-events"

#: Most entries a client may write. Hermes itself has no limit.
MAX_CHAIN_ENTRIES = 32
MAX_ID_LENGTH = 200
MAX_EVENTS_PER_SESSION = 20
MAX_TRACKED_SESSIONS = 256
MAX_REASON_LENGTH = 160

#: The status kind Hermes uses for the notice of a fallback switch.
FALLBACK_STATUS_KIND = "fallback"
#: The status kind Hermes uses for temporary per-turn tool-route transitions.
MODEL_ROUTE_STATUS_KIND = "model_route"

_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
# "… could not respond (rate limited); using …": the part in brackets is the reason. It runs to
# the last "); using", so a provider error with brackets of its own stays whole.
_REASON_RE = re.compile(r"could not respond \((?P<reason>.{1,300})\)\s*;\s*using\s", re.DOTALL)
_REASON_FALLBACK_RE = re.compile(r"could not respond \((?P<reason>[^)]{1,300})\)")


class ChainError(Exception):
    def __init__(self, message: str, status: int, code: str) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


# --------------------------------------------------------------------------- pure helpers


def _clean_id(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > MAX_ID_LENGTH or any(ord(ch) < 32 for ch in text):
        return None
    return text


def _identity(provider: str, model: str) -> tuple[str, str]:
    return (provider.strip().lower(), model.strip().lower())


def public_chain(entries: Any) -> list[dict[str, str]]:
    """The chain as a client sees it: provider and model ids only, in order, without repeats."""
    out: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict):
            continue
        provider, model = _clean_id(entry.get("provider")), _clean_id(entry.get("model"))
        if not provider or not model or _identity(provider, model) in seen:
            continue
        seen.add(_identity(provider, model))
        out.append({"provider": provider, "model": model})
    return out


def parse_requested_chain(body: Any) -> list[dict[str, str]]:
    """Validate the body of a write. An empty list is valid and means "no fallback"."""
    chain = body.get("chain") if isinstance(body, dict) else None
    if not isinstance(chain, list):
        raise ChainError("Send the chain as a list under 'chain'.", 400, "invalid_chain")
    if len(chain) > MAX_CHAIN_ENTRIES:
        raise ChainError(
            f"A fallback chain holds at most {MAX_CHAIN_ENTRIES} models.", 400, "chain_too_long")
    cleaned: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for entry in chain:
        provider = _clean_id(entry.get("provider")) if isinstance(entry, dict) else None
        model = _clean_id(entry.get("model")) if isinstance(entry, dict) else None
        if not provider or not model:
            raise ChainError(
                "Every entry needs a 'provider' and a 'model'.", 400, "invalid_chain_entry")
        if _identity(provider, model) in seen:
            continue
        seen.add(_identity(provider, model))
        cleaned.append({"provider": provider, "model": model})
    return cleaned


def merge_chain(requested: list[dict[str, str]], existing: Any) -> list[dict[str, Any]]:
    """The entries to store. An entry already in the file for the same provider and model is
    kept as it is, with whatever else it carries (an endpoint, the name of a key variable). So
    is one whose environment references stand for that provider and model. A new entry cannot
    hold a reference."""
    current: dict[tuple[str, str], dict[str, Any]] = {}
    references: list[tuple[str, str, dict[str, Any]]] = []
    for entry in existing if isinstance(existing, list) else []:
        if isinstance(entry, dict):
            provider, model = _clean_id(entry.get("provider")), _clean_id(entry.get("model"))
            if provider and model:
                current.setdefault(_identity(provider, model), dict(entry))
                if has_reference(provider) or has_reference(model):
                    references.append((provider, model, entry))
    for provider, model, entry in references:
        current.setdefault(_identity(expand(provider), expand(model)), dict(entry))
    merged: list[dict[str, Any]] = []
    for wanted in requested:
        kept = current.get(_identity(wanted["provider"], wanted["model"]))
        if kept is None and (has_reference(wanted["provider"]) or has_reference(wanted["model"])):
            raise ChainError(
                "A new entry cannot hold an environment reference.", 400, "invalid_chain_entry")
        merged.append(dict(wanted) if kept is None else kept)
    return merged


def fallback_reason(message: Any) -> Optional[str]:
    """The reason Hermes gives in its switch notice, when it gives one."""
    text = str(message or "")
    match = _REASON_RE.search(text) or _REASON_FALLBACK_RE.search(text)
    if not match:
        return None
    reason = " ".join(match.group("reason").split())
    return reason[:MAX_REASON_LENGTH] or None


def _clean_reason(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    text = " ".join(value.split())
    return text[:MAX_REASON_LENGTH] or None


def _pair_from_mapping(raw: Any, fallback: dict[str, Optional[str]]) -> dict[str, Optional[str]]:
    if not isinstance(raw, dict):
        return dict(fallback)
    provider = _clean_id(raw.get("provider"))
    model = _clean_id(raw.get("model"))
    if provider is None and model is None:
        return dict(fallback)
    return {
        "provider": provider if provider is not None else fallback.get("provider"),
        "model": model if model is not None else fallback.get("model"),
    }


def _accepts_payload_kwarg(fn: Any) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
        if param.name == "payload" and param.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            return True
    return False


def _runtime_pair(agent: Any) -> dict[str, Optional[str]]:
    return {"provider": _clean_id(getattr(agent, "provider", None)),
            "model": _clean_id(getattr(agent, "model", None))}


# --------------------------------------------------------------------------- Hermes access


class HermesConfigAccess:
    """Everything this module takes from Hermes, imported only when used. Each call acts on the
    profile the current request is scoped to: Hermes resolves the config path from that scope."""

    def read_chain(self) -> list[dict[str, Any]]:
        from hermes_cli.fallback_config import get_fallback_chain

        return get_fallback_chain(config_in_use(stored_config()))

    def write_chain(self, requested: list[dict[str, str]]) -> list[dict[str, Any]]:
        from hermes_cli.config import save_config
        from hermes_cli.fallback_config import get_fallback_chain

        with config_lock():
            config = stored_config()
            chain = merge_chain(requested, get_fallback_chain(config_in_use(config)))
            # The same two steps as `hermes fallback`: one list, and the older single-entry key gone.
            config["fallback_providers"] = chain
            config.pop("fallback_model", None)
            save_config(config)
            return answer_as_sent(self.read_chain(), requested)

    def can_write(self) -> bool:
        try:
            from hermes_cli import config as hermes_config
            from hermes_cli import fallback_config  # noqa: F401 - presence check only
        except Exception:
            return False
        return callable(getattr(hermes_config, "load_config", None)) and callable(
            getattr(hermes_config, "save_config", None))


# --------------------------------------------------------------------------- switch record


class ModelEventRegistry:
    """Switches to a fallback model, per session, kept in memory. Gone after a gateway restart."""

    def __init__(self, *, clock: Callable[[], float] = time.time,
                 max_sessions: int = MAX_TRACKED_SESSIONS,
                 max_events: int = MAX_EVENTS_PER_SESSION) -> None:
        self._clock = clock
        self._max_sessions = max_sessions
        self._max_events = max_events
        self._events: "OrderedDict[str, list[dict[str, Any]]]" = OrderedDict()
        self._seq = 0
        self._lock = threading.Lock()

    def now(self) -> float:
        return self._clock()

    def _append_event(self, session_id: str, event: dict[str, Any]) -> None:
        with self._lock:
            self._seq += 1
            entry = {"seq": self._seq, "at": round(self._clock(), 3), **event}
            events = self._events.setdefault(session_id, [])
            events.append(entry)
            del events[:-self._max_events]
            self._events.move_to_end(session_id)
            while len(self._events) > self._max_sessions:
                self._events.popitem(last=False)

    def record(self, session_id: str, source: dict[str, Optional[str]],
               target: dict[str, Optional[str]], reason: Optional[str]) -> None:
        self._append_event(
            session_id,
            {
                "kind": "fallback",
                "from": dict(source),
                "to": dict(target),
                "reason": reason,
            },
        )

    def record_routed(
        self,
        session_id: str,
        *,
        route: Optional[str],
        action: Optional[str],
        source: dict[str, Optional[str]],
        target: dict[str, Optional[str]],
        effort: Optional[str],
        reason: Optional[str],
    ) -> None:
        self._append_event(
            session_id,
            {
                "kind": "routed",
                "route": route,
                "action": action,
                "from": dict(source),
                "to": dict(target),
                "effort": effort,
                "reason": reason,
            },
        )

    def events(self, session_id: str) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(event) for event in self._events.get(session_id, [])]

    def attach(self, agent: Any, session_id: Any) -> None:
        """Listen to the agent's status notices. Hermes reports a fallback switch as a status of
        kind ``fallback`` right after it moved the agent to the new model, so the model the agent
        was on before is the one that failed, and reports temporary tool-route transitions as
        kind ``model_route`` with a structured ``payload``. Whatever listener was already set
        still runs."""
        if agent is None or not isinstance(session_id, str) or not session_id:
            return
        if getattr(agent, "_iris_model_events_attached", False):
            return
        previous = getattr(agent, "status_callback", None)
        previous_accepts_payload = callable(previous) and _accepts_payload_kwarg(previous)
        last_known = _runtime_pair(agent)
        ref = weakref.ref(agent)
        registry = self

        def status_callback(
            kind: Any, message: Any = "", *args: Any, payload: Any = None, **kwargs: Any
        ) -> Any:
            try:
                if kind == MODEL_ROUTE_STATUS_KIND:
                    live = ref()
                    live_pair = _runtime_pair(live) if live is not None else {"provider": None, "model": None}
                    detail = payload if isinstance(payload, dict) else {}
                    source = _pair_from_mapping(detail.get("from"), last_known)
                    target = _pair_from_mapping(detail.get("to"), live_pair)
                    to_raw = detail.get("to") if isinstance(detail.get("to"), dict) else {}
                    effort = (
                        _clean_id(to_raw.get("reasoning_effort"))
                        or _clean_id(detail.get("effort"))
                        or _clean_id(detail.get("reasoning_effort"))
                    )
                    route = _clean_id(detail.get("route"))
                    action = _clean_id(detail.get("action"))
                    reason = _clean_reason(detail.get("reason")) or _clean_reason(message)
                    registry.record_routed(
                        session_id,
                        route=route,
                        action=action,
                        source=source,
                        target=target,
                        effort=effort,
                        reason=reason,
                    )
                elif kind == FALLBACK_STATUS_KIND:
                    live = ref()
                    target = _runtime_pair(live) if live is not None else {"provider": None, "model": None}
                    registry.record(session_id, dict(last_known), target, fallback_reason(message))
                    last_known.update(target)
            except Exception:
                logger.debug("iris-gateway-bridge: model switch not recorded", exc_info=True)
            if callable(previous):
                if payload is not None and previous_accepts_payload:
                    return previous(kind, message, *args, payload=payload, **kwargs)
                return previous(kind, message, *args, **kwargs)
            return None

        try:
            agent.status_callback = status_callback
            agent._iris_model_events_attached = True
        except Exception:
            logger.debug("iris-gateway-bridge: agent status listener not set", exc_info=True)


# --------------------------------------------------------------------------- HTTP handlers


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status)
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(status=status, text=json.dumps(payload), body=json.dumps(payload).encode())


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status)


def _denied(adapter: Any, request: Any) -> Any:
    """The gateway's own bearer check; refuse when it is missing rather than serve unauthenticated."""
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    return check(request)


def _chain_payload(access: Any, chain: Any) -> dict[str, Any]:
    return {"bridge": {"version": API_VERSION, "write": bool(access.can_write())},
            "chain": public_chain(chain)}


async def handle_get_chain(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        payload = await asyncio.to_thread(lambda: _chain_payload(access, access.read_chain()))
    except Exception as exc:
        # The exception text is not forwarded: it can quote the contents of the config file.
        logger.warning("iris-gateway-bridge: fallback chain could not be read: %s", type(exc).__name__)
        return _error("The fallback chain could not be read.", 500, "chain_read_failed")
    return _json(payload)


async def handle_put_chain(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return _error("The request body is not JSON.", 400, "invalid_json")
    try:
        requested = parse_requested_chain(body)
    except ChainError as exc:
        return _error(exc.message, exc.status, exc.code)
    if not await asyncio.to_thread(access.can_write):
        return _error("This Hermes version cannot store a fallback chain through the plugin.",
                      501, "chain_write_unavailable")
    try:
        payload = await asyncio.to_thread(lambda: _chain_payload(access, access.write_chain(requested)))
    except ChainError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: fallback chain could not be saved: %s", type(exc).__name__)
        return _error("The fallback chain could not be saved. The host's configuration may be "
                      "managed or read-only.", 409, "chain_write_failed")
    return _json(payload)


async def handle_model_events(adapter: Any, request: Any, registry: ModelEventRegistry) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    session_id = str((getattr(request, "match_info", None) or {}).get("session_id", ""))
    if not _SESSION_ID_RE.match(session_id):
        return _error("Invalid session id.", 400, "invalid_session_id")
    # `now` is the gateway's clock, the one `at` is on, so a client can tell how long ago a
    # switch happened without assuming that the two clocks agree.
    return _json({"bridge": {"version": API_VERSION}, "now": round(registry.now(), 3),
                  "events": registry.events(session_id)})


# --------------------------------------------------------------------------- installation


def _session_id_argument(args: tuple, kwargs: dict[str, Any]) -> Any:
    """``session_id`` as ``_create_agent`` receives it: by keyword, or second positional."""
    if "session_id" in kwargs:
        return kwargs["session_id"]
    return args[1] if len(args) > 1 else None


def install(adapter_cls: Any, registry: Optional[ModelEventRegistry] = None,
            access: Any = None) -> bool:
    """Add the three routes and start recording fallback switches, both idempotently."""
    if adapter_cls is None:
        return False
    table = adapter_cls.__dict__.get("_http_route_table")
    if not callable(table):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; fallback chain routes skipped")
        return False
    if getattr(table, "_iris_model_chain_patched", False):
        return True
    shared = registry if registry is not None else ModelEventRegistry()
    config = access if access is not None else HermesConfigAccess()

    create = adapter_cls.__dict__.get("_create_agent")
    if callable(create):
        @functools.wraps(create)
        def _wrapped_create_agent(self: Any, *args: Any, **kwargs: Any) -> Any:
            agent = create(self, *args, **kwargs)
            try:
                shared.attach(agent, _session_id_argument(args, kwargs))
            except Exception:
                logger.debug("iris-gateway-bridge: agent status listener failed", exc_info=True)
            return agent

        adapter_cls._create_agent = _wrapped_create_agent
    else:
        # The chain can still be read and written; only the record of switches is missing.
        logger.warning("iris-gateway-bridge: _create_agent not found; fallback switches are not recorded")

    @functools.wraps(table)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(table(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}

        async def _get_chain(request: Any, __adapter: Any = self) -> Any:
            return await handle_get_chain(__adapter, request, config)

        async def _put_chain(request: Any, __adapter: Any = self) -> Any:
            return await handle_put_chain(__adapter, request, config)

        async def _events(request: Any, __adapter: Any = self) -> Any:
            return await handle_model_events(__adapter, request, shared)

        _get_chain.__name__ = "iris_handle_get_fallback_chain"
        _put_chain.__name__ = "iris_handle_put_fallback_chain"
        _events.__name__ = "iris_handle_model_events"
        for method, path, handler in (
            ("GET", CHAIN_ROUTE, _get_chain), ("PUT", CHAIN_ROUTE, _put_chain),
            ("GET", EVENTS_ROUTE, _events)):
            if (method, path) not in taken:
                routes.append((method, path, handler))
        return routes

    _wrapped_route_table._iris_model_chain_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
