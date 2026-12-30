"""Unit tests for gateway-wide pending approval routes in iris-gateway-bridge."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace


def _load_approvals():
    path = Path(__file__).resolve().parents[1] / "approvals.py"
    spec = importlib.util.spec_from_file_location("iris_bridge_approvals_test", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class _FakeControls:
    def __init__(self, prompts):
        self._prompts = prompts

    def snapshot(self, session_id, generation=None):
        return list(self._prompts)


class _FakeRequest:
    def __init__(self, body=None):
        self._body = body

    async def json(self):
        return self._body


def test_collect_pending_approvals_filters_and_normalizes():
    mod = _load_approvals()
    live_session = SimpleNamespace(
        generation=9,
        controls=_FakeControls(
            [
                {
                    "kind": "approval",
                    "prompt_id": "prompt_1",
                    "timeout_s": 300,
                    "payload": {
                        "tool": "patch",
                        "command": "<write to AGENTS.md>",
                        "description": "Protected file write",
                        "choices": ["once", "deny"],
                    },
                },
                {
                    "kind": "clarify",
                    "prompt_id": "prompt_2",
                    "payload": {"question": "Which env?"},
                },
            ]
        ),
    )
    authority = SimpleNamespace(sessions={"sess-alpha": live_session}, profile_id="default")
    adapter = SimpleNamespace(
        gateway_runner=SimpleNamespace(session_authority=authority),
        _run_statuses={"run_7": {"session_id": "sess-alpha", "status": "waiting_for_approval"}},
        _check_auth=lambda _req: None,
    )

    items = mod.collect_pending_approvals(adapter)
    assert len(items) == 1
    assert items[0] == {
        "session_id": "sess-alpha",
        "run_id": "run_7",
        "request_id": "prompt_1",
        "execution_generation": 9,
        "tool": "patch",
        "command": "<write to AGENTS.md>",
        "description": "Protected file write",
        "reason": None,
        "choices": ["once", "deny"],
        "timeout_s": 300,
    }


def test_extract_prompt_fields_drops_unusable_timeouts():
    mod = _load_approvals()
    for raw in (None, 0, -5, True, "300"):
        prompt = {"kind": "approval", "prompt_id": "p", "timeout_s": raw}
        assert mod._extract_prompt_fields("sess-alpha", 1, prompt)["timeout_s"] is None


def test_install_routes_adds_approval_endpoints_idempotently():
    mod = _load_approvals()

    class _Adapter:
        def _http_route_table(self):
            return [("GET", "/health", lambda r: r)]

    assert mod.install_routes(_Adapter) is True
    assert mod.install_routes(_Adapter) is True
    routes = _Adapter()._http_route_table()
    pairs = [(m, p) for m, p, _ in routes]
    assert ("GET", "/api/iris/approvals") in pairs
    assert ("POST", "/api/iris/approvals/respond") in pairs
    assert pairs.count(("GET", "/api/iris/approvals")) == 1


def test_handle_list_approvals_enforces_auth():
    mod = _load_approvals()
    denied = {"status": 401, "body": "unauthorized"}
    adapter = SimpleNamespace(_check_auth=lambda _req: denied)
    res = asyncio.run(mod.handle_list_approvals(adapter, _FakeRequest()))
    assert res == denied


def test_handle_approvals_fail_closed_when_auth_check_missing():
    mod = _load_approvals()
    for adapter in (SimpleNamespace(), SimpleNamespace(_check_auth=None)):
        list_res = asyncio.run(mod.handle_list_approvals(adapter, _FakeRequest()))
        list_status = getattr(list_res, "status", None) if not isinstance(list_res, dict) else list_res["status"]
        assert list_status == 503

        respond_res = asyncio.run(
            mod.handle_respond_approval(
                adapter,
                _FakeRequest({"session_id": "s1", "request_id": "p1", "choice": "once"}),
            )
        )
        respond_status = (
            getattr(respond_res, "status", None) if not isinstance(respond_res, dict) else respond_res["status"]
        )
        assert respond_status == 503


def test_handle_respond_approval_rejects_invalid_params():
    mod = _load_approvals()
    adapter = SimpleNamespace(_check_auth=lambda _req: None, gateway_runner=None)
    res = asyncio.run(
        mod.handle_respond_approval(
            adapter,
            _FakeRequest({"session_id": "s1", "request_id": "p1", "choice": "invalid"}),
        )
    )
    status = getattr(res, "status", None) if not isinstance(res, dict) else res["status"]
    assert status == 400


def test_handle_list_approvals_reports_bridge_version_and_fingerprint():
    mod = _load_approvals()
    adapter = SimpleNamespace(_check_auth=lambda _req: None, gateway_runner=None)
    res = asyncio.run(mod.handle_list_approvals(adapter, _FakeRequest()))
    raw_body = res["body"] if isinstance(res, dict) else res.text
    payload = json.loads(raw_body)
    assert payload["approvals"] == []
    bridge = payload["bridge"]
    assert bridge["version"] == 1
    assert isinstance(bridge["plugin_version"], str) and bridge["plugin_version"]
    assert isinstance(bridge["fingerprint"], str) and len(bridge["fingerprint"]) == 64
