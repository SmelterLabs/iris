"""On-demand gateway restart route for Iris, served on the gateway's own listener.

Route (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``POST /api/iris/gateway/restart``   schedule a detached ``hermes gateway restart``

Design rules:

- Fail closed when the gateway's bearer-token check is unavailable.
- Launches ``hermes gateway restart`` detached after a brief delay so the HTTP 202 response
  reaches Iris cleanly before the gateway begins draining.
- Never accepts arbitrary command strings from the client; only locates the host's own
  ``hermes`` executable and passes fixed arguments (plus the active profile selector when
  running under a named profile).
"""

from __future__ import annotations

import functools
import json
import logging
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

BRIDGE_API_VERSION = 1
ROUTE_PATH = "/api/iris/gateway/restart"
RESTART_DELAY_SECS = 0.25


def _profile_args() -> list[str]:
    try:
        from hermes_constants import profile_cli_selector

        selector = str(profile_cli_selector() or "").strip()
        if selector:
            return selector.split()
    except Exception:
        pass
    return []


def locate_hermes_cli() -> Optional[str]:
    """Locate the host's ``hermes`` CLI executable without trusting any client input."""
    exe_names = ("hermes.exe", "hermes") if os.name == "nt" else ("hermes",)
    candidates: list[Path] = []
    home = Path.home()
    candidates.append(home / ".local" / "bin")
    hermes_home = os.environ.get("HERMES_HOME")
    if hermes_home:
        root = Path(hermes_home)
        candidates.append(root / "hermes-agent" / ".hermes" / "bin")
        candidates.append(root.parent.parent / "hermes-agent" / ".hermes" / "bin")
    candidates.append(home / ".hermes" / "hermes-agent" / ".hermes" / "bin")

    for directory in candidates:
        for name in exe_names:
            path = directory / name
            if path.is_file():
                return str(path)

    for name in exe_names:
        found = shutil.which(name)
        if found:
            return found
    return None


def spawn_detached_restart(
    cli_path: str,
    profile_args: list[str],
    *,
    delay_secs: float = RESTART_DELAY_SECS,
) -> None:
    """Spawn ``<hermes> [<profile>] gateway restart`` detached so it outlives the gateway."""
    argv = [cli_path, *profile_args, "gateway", "restart"]

    def _run() -> None:
        if delay_secs > 0:
            time.sleep(delay_secs)
        kwargs: dict[str, Any] = {
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "close_fds": True,
        }
        if os.name == "nt":
            kwargs["creationflags"] = (
                getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x200)
                | getattr(subprocess, "DETACHED_PROCESS", 0x8)
                | getattr(subprocess, "CREATE_NO_WINDOW", 0x0800_0000)
            )
        else:
            kwargs["start_new_session"] = True
        try:
            subprocess.Popen(argv, **kwargs)
        except Exception as exc:
            logger.warning("iris-gateway-bridge: detached gateway restart failed: %s", exc)

    thread = threading.Thread(target=_run, name="iris-gateway-restart", daemon=False)
    thread.start()


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status)
    except ImportError:
        return SimpleNamespace(status=status, text=json.dumps(payload), body=json.dumps(payload).encode())


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status)


def _denied(adapter: Any, request: Any) -> Any:
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    return check(request)


async def handle_restart(
    adapter: Any,
    request: Any,
    *,
    locator: Callable[[], Optional[str]] = locate_hermes_cli,
    spawner: Callable[[str, list[str]], None] = spawn_detached_restart,
    profile_args_fn: Callable[[], list[str]] = _profile_args,
) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    cli_path = locator()
    if not cli_path:
        return _error("Could not locate the hermes CLI on this host.", 500, "hermes_cli_not_found")
    profile_args = list(profile_args_fn() or [])
    spawner(cli_path, profile_args)
    return _json(
        {
            "bridge": {"version": BRIDGE_API_VERSION},
            "accepted": True,
            "message": "Gateway restart requested on host.",
        },
        status=202,
    )


def install_routes(adapter_cls: Any) -> bool:
    """Extend the adapter's route table idempotently."""
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; gateway control routes skipped")
        return False
    if getattr(orig, "_iris_gateway_control_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        if not any(len(row) >= 2 and (row[0], row[1]) == ("POST", ROUTE_PATH) for row in routes):
            async def _route(request: Any, __adapter: Any = self) -> Any:
                return await handle_restart(__adapter, request)

            _route.__name__ = "iris_handle_gateway_restart"
            routes.append(("POST", ROUTE_PATH, _route))
        return routes

    _wrapped_route_table._iris_gateway_control_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
