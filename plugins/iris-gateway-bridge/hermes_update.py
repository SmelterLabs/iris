"""Whether this gateway's Hermes has an update, as Hermes's own update check reports it.

Hermes's web server answers the same question on ``/api/hermes/update/check``; the HTTP API does not,
so this read-only route lends it to clients that reach the gateway there. The check is the passive
one: it keeps its answer for a day and honours ``updates.check: false``.
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
from types import SimpleNamespace
from typing import Any

logger = logging.getLogger(__name__)

HERMES_UPDATE_API_VERSION = 1
ROUTE = "/api/iris/hermes-update"


def read_update() -> dict[str, Any]:
    from hermes_cli.config import recommended_update_command
    from hermes_cli.source_check import check_for_updates

    status = check_for_updates(passive=True)
    behind = status.get("behind")
    return {
        "update_available": bool(behind),
        "behind": behind,
        "source_version": status.get("sourceVersion"),
        "rollback_to": status.get("sourceVersion") if status.get("rollback") else None,
        "update_command": recommended_update_command(),
    }


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web
    except ImportError:
        return SimpleNamespace(status=status, text=json.dumps(payload))
    return web.json_response(payload, status=status, headers={"Cache-Control": "no-store"})


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status)


async def handle_update(adapter: Any, request: Any) -> Any:
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    if (denied := check(request)) is not None:
        return denied
    try:
        result = await asyncio.to_thread(read_update)
        return _json({"bridge": {"version": HERMES_UPDATE_API_VERSION}, **result})
    except ImportError:
        return _error("This Hermes has no update check.", 404, "update_check_unavailable")
    except Exception as exc:
        logger.warning("iris-gateway-bridge: Hermes update check failed: %s", exc)
        return _error("The Hermes update check failed.", 502, "update_check_failed")


def install_routes(adapter_cls: Any) -> bool:
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        return False
    if getattr(orig, "_iris_hermes_update_route_patched", False):
        return True

    @functools.wraps(orig)
    def wrapped(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        if not any(len(row) >= 2 and (row[0], row[1]) == ("GET", ROUTE) for row in routes):
            async def route(request: Any, __adapter: Any = self) -> Any:
                return await handle_update(__adapter, request)

            route.__name__ = "iris_handle_hermes_update"
            routes.append(("GET", ROUTE, route))
        return routes

    wrapped._iris_hermes_update_route_patched = True
    adapter_cls._http_route_table = wrapped
    return True
