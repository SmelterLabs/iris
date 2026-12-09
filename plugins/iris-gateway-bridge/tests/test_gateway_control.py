"""Unit tests for iris-gateway-bridge gateway restart route."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

import gateway_control as gc  # noqa: E402


class FakeAdapter:
    def __init__(self, *, authorized: bool = True, has_check: bool = True) -> None:
        self._authorized = authorized
        if not has_check:
            self._check_auth = None  # type: ignore[assignment]

    def _check_auth(self, request: Any) -> Any:
        if self._authorized:
            return None
        return gc._error("Unauthorized", 401, "unauthorized")


def test_restart_fails_closed_without_auth() -> None:
    denied = asyncio.run(gc.handle_restart(FakeAdapter(authorized=False), object()))
    assert denied.status == 401
    missing = asyncio.run(gc.handle_restart(FakeAdapter(has_check=False), object()))
    assert missing.status == 503


def test_restart_spawns_detached_with_profile_args() -> None:
    captured: list[tuple[str, list[str]]] = []
    resp = asyncio.run(
        gc.handle_restart(
            FakeAdapter(),
            object(),
            locator=lambda: "/usr/local/bin/hermes",
            spawner=lambda cli, args: captured.append((cli, args)),
            profile_args_fn=lambda: ["-p", "worker"],
        )
    )
    assert resp.status == 202
    assert json.loads(resp.text)["accepted"] is True
    assert captured == [("/usr/local/bin/hermes", ["-p", "worker"])]


def test_restart_returns_500_when_cli_missing() -> None:
    resp = asyncio.run(
        gc.handle_restart(
            FakeAdapter(),
            object(),
            locator=lambda: None,
            spawner=lambda _cli, _args: None,
        )
    )
    assert resp.status == 500
    assert json.loads(resp.text)["error"]["code"] == "hermes_cli_not_found"


def test_install_routes_is_idempotent() -> None:
    class Adapter:
        def _http_route_table(self) -> list[tuple[str, str, Any]]:
            return [("GET", "/health", lambda r: None)]

    assert gc.install_routes(Adapter) is True
    assert gc.install_routes(Adapter) is True
    routes = Adapter()._http_route_table()
    assert routes.count(("POST", "/api/iris/gateway/restart", routes[-1][2])) == 1
    assert len(routes) == 2
