"""Unit tests for iris-gateway-bridge native credential-pool routes."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Optional

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

import credential_pool as cp  # noqa: E402


class FakeEntry:
    def __init__(
        self,
        cid: str,
        label: str,
        *,
        auth_type: str = "oauth",
        priority: int = 0,
        source: str = "manual:device_code",
        last_status: str = "ok",
        model_cooldowns: Optional[dict[str, float]] = None,
        api_key: str = "sk-secret-do-not-leak",
        access_token: str = "tok-secret-do-not-leak",
        refresh_token: str = "rt-secret-do-not-leak",
    ) -> None:
        self.id = cid
        self.label = label
        self.auth_type = auth_type
        self.priority = priority
        self.source = source
        self.last_status = last_status
        self.model_cooldowns = model_cooldowns or {}
        # Secret fields that must never appear in any response.
        self.api_key = api_key
        self.access_token = access_token
        self.refresh_token = refresh_token


class FakePool:
    def __init__(self, entries: list[FakeEntry]) -> None:
        self._entries = list(entries)

    def entries(self) -> list[FakeEntry]:
        return sorted(self._entries, key=lambda e: e.priority)

    def peek(self) -> Optional[FakeEntry]:
        for entry in self.entries():
            if entry.last_status == "ok":
                return entry
        return None

    def move_entry(self, entry_id: str, priority: int) -> Optional[FakeEntry]:
        ordered = self.entries()
        target = next((e for e in ordered if e.id == entry_id), None)
        if target is None:
            return None
        ordered = [e for e in ordered if e.id != entry_id]
        pos = max(0, min(priority, len(ordered)))
        ordered.insert(pos, target)
        for idx, entry in enumerate(ordered):
            entry.priority = idx
        return target

    def reset_status(self, entry_id: str) -> Optional[FakeEntry]:
        target = next((e for e in self._entries if e.id == entry_id), None)
        if target is None:
            return None
        target.last_status = "ok"
        target.model_cooldowns = {}
        return target

    def reset_statuses(self) -> int:
        for entry in self._entries:
            entry.last_status = "ok"
            entry.model_cooldowns = {}
        return len(self._entries)

    def _adopt(self, entry: FakeEntry, *, persist: bool = True, **updates: Any) -> FakeEntry:
        for key, value in updates.items():
            setattr(entry, key, value)
        return entry


class FakeAccess:
    def __init__(self, pools: dict[str, FakePool], *, available: bool = True) -> None:
        self._pools = pools
        self._available = available

    def available(self) -> bool:
        return self._available

    def redactor(self) -> Any:
        return lambda s: s.replace("sk-secret", "[REDACTED]")

    def provider_catalog(self) -> list[tuple[str, str]]:
        return [
            ("alpha-sub", "Alpha Subscription"),
            ("beta-codex", "Beta Codex"),
            ("empty-prov", "Empty Provider"),
        ]

    def load_pool(self, provider_id: str) -> FakePool:
        return self._pools.get(provider_id, FakePool([]))

    def strategy(self, provider_id: str) -> str:
        return "fill_first"

    def status_formatter(self) -> Any:
        return lambda e: "rate-limited (429)" if e.last_status == "exhausted" else ""

    def is_free_tier_only(self, provider_id: str, entries: list[Any]) -> bool:
        return False


class FakeRequest:
    def __init__(self, *, match_info: Optional[dict[str, str]] = None, body: Any = None) -> None:
        self.match_info = match_info or {}
        self._body = body

    async def json(self) -> Any:
        if isinstance(self._body, Exception):
            raise self._body
        return self._body


class FakeAdapter:
    def __init__(self, *, authorized: bool = True, has_check: bool = True) -> None:
        self._authorized = authorized
        if not has_check:
            self._check_auth = None  # type: ignore[assignment]

    def _check_auth(self, request: Any) -> Any:
        if self._authorized:
            return None
        return cp._error("Unauthorized", 401, "unauthorized")


def _body(resp: Any) -> dict[str, Any]:
    return json.loads(resp.text)


def test_list_orders_multi_account_pools_first_and_strips_secrets() -> None:
    access = FakeAccess({
        "alpha-sub": FakePool([FakeEntry("a1", "Account One", priority=0)]),
        "beta-codex": FakePool([
            FakeEntry("b1", "Work", priority=0),
            FakeEntry("b2", "Personal", priority=1, last_status="exhausted"),
        ]),
    })
    resp = asyncio.run(cp.handle_list(FakeAdapter(), FakeRequest(), access))
    assert resp.status == 200
    data = _body(resp)
    assert data["bridge"] == {"version": 1, "available": True}
    # Multi-account pool sorted before single-account pool; empty provider omitted.
    assert [p["id"] for p in data["providers"]] == ["beta-codex", "alpha-sub"]
    beta = data["providers"][0]
    assert beta["active_id"] == "b1"
    assert beta["credentials"][0]["active"] is True
    assert beta["credentials"][1]["status"] == "exhausted"
    assert beta["credentials"][1]["status_text"] == "rate-limited (429)"
    # Verify no secret leaked anywhere in serialized JSON.
    raw = json.dumps(data)
    assert "sk-secret" not in raw
    assert "tok-secret" not in raw
    assert "rt-secret" not in raw


def test_set_priority_switches_active_credential_without_restart() -> None:
    access = FakeAccess({
        "beta-codex": FakePool([
            FakeEntry("b1", "Work", priority=0),
            FakeEntry("b2", "Personal", priority=1),
        ]),
    })
    req = FakeRequest(match_info={"provider_id": "beta-codex"}, body={"credential_id": "b2", "priority": 0})
    resp = asyncio.run(cp.handle_set_priority(FakeAdapter(), req, access))
    assert resp.status == 200
    prov = _body(resp)["provider"]
    assert prov["active_id"] == "b2"
    assert [c["id"] for c in prov["credentials"]] == ["b2", "b1"]
    assert prov["credentials"][0]["priority"] == 0
    assert prov["credentials"][0]["active"] is True


def test_reset_clears_exhausted_status_and_cooldowns() -> None:
    access = FakeAccess({
        "beta-codex": FakePool([
            FakeEntry("b1", "Work", priority=0, last_status="exhausted", model_cooldowns={"model-x": 9_999_999_999.0}),
        ]),
    })
    req = FakeRequest(match_info={"provider_id": "beta-codex"}, body={"credential_id": "b1"})
    resp = asyncio.run(cp.handle_reset(FakeAdapter(), req, access))
    assert resp.status == 200
    cred = _body(resp)["provider"]["credentials"][0]
    assert cred["status"] == "ok"
    assert cred["model_cooldowns"] == []


def test_handlers_fail_closed_when_auth_missing_or_denied() -> None:
    access = FakeAccess({})
    denied = asyncio.run(cp.handle_list(FakeAdapter(authorized=False), FakeRequest(), access))
    assert denied.status == 401
    missing = asyncio.run(cp.handle_list(FakeAdapter(has_check=False), FakeRequest(), access))
    assert missing.status == 503


def test_install_routes_is_idempotent() -> None:
    class Adapter:
        def _http_route_table(self) -> list[tuple[str, str, Any]]:
            return [("GET", "/health", lambda r: None)]

    assert cp.install_routes(Adapter, access=FakeAccess({})) is True
    assert cp.install_routes(Adapter, access=FakeAccess({})) is True
    routes = Adapter()._http_route_table()
    paths = [(m, p) for m, p, _ in routes]
    assert ("GET", "/api/iris/credential-pool") in paths
    assert ("POST", "/api/iris/credential-pool/{provider_id}/priority") in paths
    assert ("POST", "/api/iris/credential-pool/{provider_id}/reset") in paths
    assert ("POST", "/api/iris/credential-pool/{provider_id}/label") in paths
    assert len(paths) == 5


def test_set_label_renames_credential() -> None:
    access = FakeAccess({
        "beta-codex": FakePool([
            FakeEntry("b1", "device_code", priority=0),
            FakeEntry("b2", "device_code_2", priority=1),
        ]),
    })
    req = FakeRequest(match_info={"provider_id": "beta-codex"}, body={"credential_id": "b1", "label": "Personal"})
    resp = asyncio.run(cp.handle_set_label(FakeAdapter(), req, access))
    assert resp.status == 200
    creds = _body(resp)["provider"]["credentials"]
    assert creds[0]["label"] == "Personal"
