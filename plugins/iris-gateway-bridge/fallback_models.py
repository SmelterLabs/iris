"""The profile's fallback model, readable and writable from Iris, on the gateway's own listener.

Hermes keeps a fallback chain per profile (``fallback_providers`` in ``config.yaml``): when the
model of a turn cannot answer (rate or quota limit, provider error, model not offered), the agent
moves to the next entry of the chain inside the same turn. The gateway reads the chain again for
every turn, so a change takes effect on the next turn without a restart. Stock ``:8642`` has no
route for it; these do (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``,
where they act on that profile's own ``config.yaml``):

- ``GET /api/iris/fallback``  the chain as ``[{provider, model, custom_route}]``
- ``PUT /api/iris/fallback``  ``{"provider": "...", "model": "..."}`` or ``{"none": true}``

Design rules:

- Iris sets one fallback model. A model becomes the *first* entry of the chain; entries that were
  already there stay behind it in their order, so a chain set up with ``hermes fallback`` is not
  lost. ``none`` empties the chain.
- Nothing but provider and model ids leaves this module. An entry's ``base_url``, ``api_key`` and
  key variable names are never returned; ``custom_route`` only says an entry has its own address.
- The file is written with Hermes's own ``load_config`` / ``save_config``, the same way
  ``hermes fallback`` writes it. Each helper is imported lazily; when one is missing the matching
  capability is reported as unavailable instead of failing the plugin.
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import threading
from types import SimpleNamespace
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

BRIDGE_API_VERSION = 1
ROUTE_PATH = "/api/iris/fallback"
MAX_ID_LENGTH = 200
MAX_CHAIN_VIEW = 20


class FallbackError(Exception):
    """A request the route refuses, with the HTTP status and a stable error code."""

    def __init__(self, message: str, status: int, code: str) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


# --------------------------------------------------------------------------- pure helpers


def _clean_id(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if not text or len(text) > MAX_ID_LENGTH or any(ord(ch) < 32 or ord(ch) == 127 for ch in text):
        return ""
    return text


def parse_choice(body: Any) -> Optional[dict[str, str]]:
    """The requested fallback: a ``{provider, model}`` dict, or None for "no fallback"."""
    if not isinstance(body, dict):
        raise FallbackError("Send a JSON object.", 400, "invalid_body")
    provider = _clean_id(body.get("provider"))
    model = _clean_id(body.get("model"))
    if provider and model:
        return {"provider": provider, "model": model}
    if body.get("provider") or body.get("model"):
        raise FallbackError("Send both a provider and a model.", 400, "invalid_choice")
    if body.get("none") is True:
        return None
    raise FallbackError('Send a provider and a model, or {"none": true}.', 400, "invalid_choice")


def _same_model(entry: dict[str, Any], choice: dict[str, str]) -> bool:
    return (
        str(entry.get("provider") or "").strip().lower() == choice["provider"].lower()
        and str(entry.get("model") or "").strip() == choice["model"]
    )


def _route(entry: dict[str, Any]) -> tuple[str, str, str]:
    """What makes two chain entries the same route, as Hermes itself tells them apart."""
    return (
        str(entry.get("provider") or "").strip().lower(),
        str(entry.get("model") or "").strip(),
        str(entry.get("base_url") or "").strip().rstrip("/"),
    )


def plan_chain(existing: Any, choice: Optional[dict[str, str]]) -> list[dict[str, Any]]:
    """The chain to store: ``choice`` first, then the entries that were already there.

    The first existing entry for the same provider and model is moved to the front as it is, so
    its own address or key settings stay with it. Every other entry keeps its place, including
    another route to the same model (the same provider and model at a different address); only
    an exact repeat of the moved route is left out. ``None`` empties the chain.
    """
    if choice is None:
        return []
    entries = [dict(e) for e in existing if isinstance(e, dict)] if isinstance(existing, list) else []
    first = next((e for e in entries if _same_model(e, choice)), None)
    if first is None:
        return [dict(choice), *entries]
    rest = [e for e in entries if e is not first and _route(e) != _route(first)]
    return [first, *rest]


def chain_view(chain: Any) -> list[dict[str, Any]]:
    """The chain as Iris may see it: provider and model ids only."""
    rows: list[dict[str, Any]] = []
    for entry in chain if isinstance(chain, list) else []:
        if not isinstance(entry, dict):
            continue
        provider = _clean_id(entry.get("provider"))
        model = _clean_id(entry.get("model"))
        if not provider or not model:
            continue
        rows.append({"provider": provider, "model": model, "custom_route": bool(entry.get("base_url"))})
        if len(rows) >= MAX_CHAIN_VIEW:
            break
    return rows


# --------------------------------------------------------------------------- Hermes access (lazy)


class HermesAccess:
    """The Hermes helpers this module uses, imported on first use so a renamed one only disables
    its own capability."""

    def __init__(self) -> None:
        # Writes are read-modify-write on config.yaml and run on worker threads: one at a time,
        # so two changes sent close together are stored in the order they arrive.
        self._write_lock = threading.Lock()

    def _chain_reader(self) -> Optional[Callable[[Any], list[dict[str, Any]]]]:
        try:
            from hermes_cli.fallback_config import get_fallback_chain

            return get_fallback_chain
        except Exception:
            return None

    def _config_io(self) -> tuple[Optional[Callable[[], dict[str, Any]]], Optional[Callable[..., Any]]]:
        try:
            from hermes_cli.config import load_config, save_config

            return load_config, save_config
        except Exception:
            return None, None

    def can_read(self) -> bool:
        return self._chain_reader() is not None and self._config_io()[0] is not None

    def can_write(self) -> bool:
        return self.can_read() and self._config_io()[1] is not None

    def managed(self) -> bool:
        """True when the configuration is owned by a package manager and may not be written."""
        try:
            from hermes_cli.config import is_managed

            return bool(is_managed())
        except Exception:
            return False

    def read_chain(self) -> list[dict[str, Any]]:
        reader = self._chain_reader()
        load, _save = self._config_io()
        if reader is None or load is None:
            raise FallbackError("This Hermes version does not expose its fallback chain.", 501, "unsupported")
        return reader(load())

    def write_choice(self, choice: Optional[dict[str, str]]) -> list[dict[str, Any]]:
        reader = self._chain_reader()
        load, save = self._config_io()
        if reader is None or load is None or save is None:
            raise FallbackError("This Hermes version cannot store a fallback model.", 501, "unsupported")
        if self.managed():
            raise FallbackError(
                "This gateway's configuration is managed by its installer and cannot be changed from Iris.",
                409,
                "config_managed",
            )
        with self._write_lock:
            config = load()
            chain = plan_chain(reader(config), choice)
            # One source of truth, as `hermes fallback` leaves it: the list, without the legacy key.
            config["fallback_providers"] = chain
            config.pop("fallback_model", None)
            save(config)
            return reader(load())


def describe(access: Any, chain: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "bridge": {"version": BRIDGE_API_VERSION, "write": bool(access.can_write())},
        "managed": bool(access.managed()),
        "chain": chain_view(chain),
    }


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


async def handle_get(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        # A thread started with to_thread carries the request's profile scope with it.
        chain = await asyncio.to_thread(access.read_chain)
    except FallbackError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: reading the fallback chain failed: %s", type(exc).__name__)
        return _error("The fallback setting could not be read.", 500, "fallback_read_failed")
    return _json(describe(access, chain))


async def handle_put(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return _error("Send a JSON object.", 400, "invalid_body")
    try:
        choice = parse_choice(body)
        chain = await asyncio.to_thread(access.write_choice, choice)
    except FallbackError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        # The exception text is not forwarded: it can quote configuration values.
        logger.warning("iris-gateway-bridge: storing the fallback model failed: %s", type(exc).__name__)
        return _error("The fallback setting could not be stored.", 500, "fallback_write_failed")
    return _json(describe(access, chain))


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", ROUTE_PATH, handle_get),
    ("PUT", ROUTE_PATH, handle_put),
)


def _bind(handler: Callable[..., Any], adapter: Any, access: Any) -> Callable[[Any], Any]:
    async def _route(request: Any) -> Any:
        return await handler(adapter, request, access)

    _route.__name__ = f"iris_fallback_{handler.__name__}"
    return _route


def install_routes(adapter_cls: Any, access: Any = None) -> bool:
    """Extend the adapter's route table idempotently. The gateway registers each row natively and
    under ``/p/<profile>``."""
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; fallback routes skipped")
        return False
    if getattr(orig, "_iris_fallback_routes_patched", False):
        return True
    shared = access if access is not None else HermesAccess()

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self, shared)))
        return routes

    _wrapped_route_table._iris_fallback_routes_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
