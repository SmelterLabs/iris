from __future__ import annotations

import asyncio
import importlib.util
import json
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    path = Path(__file__).resolve().parents[1] / "provider_auth.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge_provider_auth", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pa = _load()

SECRET = "sk-demo-SECRETVALUE-0123456789"


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


class FakeRequest:
    def __init__(self, match_info=None, payload=None, bad_json=False):
        self.match_info = match_info or {}
        self._payload = payload
        self._bad_json = bad_json

    async def json(self):
        if self._bad_json:
            raise ValueError("not json")
        return self._payload


class OpenAdapter:
    def _check_auth(self, request):
        return None


class ClosedAdapter:
    def _check_auth(self, request):
        return SimpleNamespace(status=401, text='{"error":"denied"}')


class FakeAccess:
    """Stands in for the Hermes helpers; records what the handlers ask it to do."""

    def __init__(self, *, device=True, key_write=True):
        self.device = device
        self.key_write = key_write
        self.saved: list[tuple[str, str]] = []
        self.started: list[str] = []
        self.sessions: dict[str, dict] = {}
        self.lock = threading.Lock()
        self.save_error: Exception | None = None

    def redactor(self):
        return lambda text: text.replace(SECRET, "[REDACTED]")

    def device_login_available(self):
        return self.device

    def api_key_write_available(self):
        return self.key_write

    def profile_selector(self):
        return ""

    def catalog(self):
        return [
            {"id": "provider-device", "name": "Device Provider", "flow": "device_code",
             "cli_command": "hermes auth add provider-device", "docs_url": "https://example.com/docs"},
            {"id": "provider-terminal", "name": "Terminal Provider", "flow": "external",
             "cli_command": "hermes auth add provider-terminal", "docs_url": ""},
        ]

    def registry(self):
        return [
            {"id": "provider-device", "name": "Device Provider", "auth_type": "oauth_device_code", "key_env": ""},
            {"id": "provider-terminal", "name": "Terminal Provider", "auth_type": "api_key",
             "key_env": "PROVIDER_TERMINAL_API_KEY"},
            {"id": "provider-key", "name": "Key Provider", "auth_type": "api_key", "key_env": "PROVIDER_KEY_API_KEY"},
            {"id": "provider-cloud", "name": "Cloud Provider", "auth_type": "aws_sdk", "key_env": ""},
        ]

    def status(self, row):
        pid = row["id"]
        if pid == "provider-device":
            return {"logged_in": True, "source_label": "Demo account", "token_preview": "…ABCDEF",
                    "api_key": SECRET, "access_token": SECRET, "expires_at": "2030-01-01T00:00:00+00:00",
                    "has_refresh_token": True}
        if pid == "provider-terminal":
            return {"logged_in": False, "error": f"refresh failed for {SECRET}"}
        if pid == "provider-key":
            return {"configured": True, "key_source": "PROVIDER_KEY_API_KEY", "api_key": SECRET}
        raise RuntimeError(f"boom {SECRET}")

    async def start_device_login(self, provider_id):
        self.started.append(provider_id)
        self.sessions["sess-1"] = {"provider": provider_id, "status": "pending", "device_code": SECRET}
        return {"session_id": "sess-1", "user_code": "ABCD-1234", "device_code": SECRET,
                "verification_url": "https://example.com/device", "expires_in": 600, "poll_interval": 3}

    def get_session(self, session_id):
        return self.sessions.get(session_id)

    def cancel_session(self, session_id):
        sess = self.sessions.pop(session_id, None)
        if sess is None:
            return False
        sess["cancelled"] = True
        return True

    def save_api_key(self, env_var, value):
        if self.save_error is not None:
            raise self.save_error
        self.saved.append((env_var, value))


def _run(coro):
    return asyncio.run(coro)


# --------------------------------------------------------------------------- pure helpers


def test_sanitize_status_copies_only_allow_listed_fields():
    status = pa.sanitize_status({
        "logged_in": True, "source_label": "Demo account", "api_key": SECRET, "access_token": SECRET,
        "token_preview": "…ABCDEF", "refresh_token": SECRET, "expires_at": 1893456000000,
        "has_refresh_token": 1, "inherited": True,
    })
    assert status == {
        "logged_in": True, "source_label": "Demo account", "expires_at": 1893456000000,
        "error": None, "has_refresh_token": True, "inherited": True,
    }
    assert SECRET not in json.dumps(status)


def test_sanitize_status_reads_configured_and_reports_unknown():
    assert pa.sanitize_status({"configured": False})["logged_in"] is False
    assert pa.sanitize_status({"configured": True, "key_source": ".env"})["source_label"] == ".env"
    assert pa.sanitize_status({})["logged_in"] is None
    assert pa.sanitize_status(None)["logged_in"] is None


def test_sanitize_status_drops_text_the_redactor_cannot_process():
    def broken(_text):
        raise RuntimeError("no redactor")

    assert pa.sanitize_status({"logged_in": True, "source_label": SECRET}, broken)["source_label"] is None


def test_scope_cli_command_pins_hermes_commands_to_the_profile():
    assert pa.scope_cli_command("hermes auth add provider-key", "-p worker ") == "hermes -p worker auth add provider-key"
    assert pa.scope_cli_command("hermes -p other model", "-p worker ") == "hermes -p other model"
    assert pa.scope_cli_command("othercli login", "-p worker ") == "othercli login"
    assert pa.scope_cli_command("hermes model", "") == "hermes model"


def test_build_provider_rows_merges_cards_and_registry_without_secrets():
    access = FakeAccess()
    payload = pa.collect_provider_auth(access)
    assert payload["bridge"] == {"version": pa.BRIDGE_API_VERSION, "device_login": True, "api_key_write": True}
    rows = {row["id"]: row for row in payload["providers"]}
    assert list(rows) == ["provider-device", "provider-terminal", "provider-key", "provider-cloud"]

    device = rows["provider-device"]
    assert device["flow"] == "device_code" and device["can_device_login"] is True
    assert device["can_set_api_key"] is False and device["account_card"] is True
    assert device["status"]["logged_in"] is True and device["status"]["source_label"] == "Demo account"

    terminal = rows["provider-terminal"]
    assert terminal["flow"] == "external" and terminal["can_device_login"] is False
    assert terminal["key_env"] == "PROVIDER_TERMINAL_API_KEY" and terminal["can_set_api_key"] is True
    assert terminal["status"]["error"] == "refresh failed for [REDACTED]"

    key = rows["provider-key"]
    assert key["flow"] == "api_key" and key["account_card"] is False
    assert key["cli_command"] == "hermes auth add provider-key --type api-key"
    assert key["status"]["logged_in"] is True and key["status"]["source_label"] == "PROVIDER_KEY_API_KEY"

    cloud = rows["provider-cloud"]
    assert cloud["cli_command"] == "hermes model" and cloud["can_set_api_key"] is False
    assert cloud["status"]["logged_in"] is None and "RuntimeError" in cloud["status"]["error"]

    assert SECRET not in json.dumps(payload)
    assert "ABCDEF" not in json.dumps(payload)


def test_capabilities_follow_what_the_gateway_can_do():
    rows = {r["id"]: r for r in pa.collect_provider_auth(FakeAccess(device=False, key_write=False))["providers"]}
    assert rows["provider-device"]["can_device_login"] is False
    assert rows["provider-key"]["can_set_api_key"] is False
    assert rows["provider-key"]["cli_command"]


def test_validate_api_key_rejects_bad_values_without_echoing_them():
    assert pa.validate_api_key(f"  {SECRET}\n") == SECRET
    for bad in (None, 5, "", "   ", "two words", "x" * (pa.MAX_API_KEY_LENGTH + 1)):
        with pytest.raises(ValueError) as err:
            pa.validate_api_key(bad)
        assert "two words" not in str(err.value)


def test_start_view_requires_display_fields():
    with pytest.raises(ValueError):
        pa.start_view({"session_id": "s", "user_code": ""})
    with pytest.raises(ValueError):
        pa.start_view(None)


# --------------------------------------------------------------------------- handlers


def test_every_handler_refuses_without_the_gateway_auth_check():
    access = FakeAccess()
    request = FakeRequest({"provider_id": "provider-key", "session_id": "sess-1"}, {"api_key": SECRET})
    for _method, _path, handler in pa.ROUTES:
        denied = _run(handler(ClosedAdapter(), request, access))
        assert denied.status == 401
        missing = _run(handler(object(), request, access))
        assert missing.status == 503
    assert access.saved == [] and access.started == []


def test_status_handler_returns_payload():
    response = _run(pa.handle_status(OpenAdapter(), FakeRequest(), FakeAccess()))
    assert response.status == 200
    assert len(_body(response)["providers"]) == 4


def test_device_login_start_poll_and_cancel_round_trip():
    access = FakeAccess()
    adapter = OpenAdapter()
    start = _run(pa.handle_login_start(adapter, FakeRequest({"provider_id": "provider-device"}), access))
    assert start.status == 200
    started = _body(start)
    assert started == {"session_id": "sess-1", "user_code": "ABCD-1234",
                       "verification_url": "https://example.com/device", "expires_in": 600, "poll_interval": 3}

    match = {"provider_id": "provider-device", "session_id": "sess-1"}
    poll = _body(_run(pa.handle_login_poll(adapter, FakeRequest(match), access)))
    assert poll["status"] == "pending" and SECRET not in json.dumps(poll)

    access.sessions["sess-1"]["status"] = "approved"
    assert _body(_run(pa.handle_login_poll(adapter, FakeRequest(match), access)))["status"] == "approved"

    wrong_provider = {"provider_id": "provider-key", "session_id": "sess-1"}
    assert _run(pa.handle_login_poll(adapter, FakeRequest(wrong_provider), access)).status == 404
    assert _body(_run(pa.handle_login_cancel(adapter, FakeRequest(wrong_provider), access))) == {"ok": False}

    assert _body(_run(pa.handle_login_cancel(adapter, FakeRequest(match), access))) == {"ok": True}
    assert _run(pa.handle_login_poll(adapter, FakeRequest(match), access)).status == 404


def test_device_login_is_refused_for_terminal_only_and_unknown_providers():
    access = FakeAccess()
    adapter = OpenAdapter()
    external = _run(pa.handle_login_start(adapter, FakeRequest({"provider_id": "provider-terminal"}), access))
    assert external.status == 400 and _body(external)["error"]["code"] == "device_login_unsupported"
    unknown = _run(pa.handle_login_start(adapter, FakeRequest({"provider_id": "nope"}), access))
    assert unknown.status == 404
    unavailable = _run(pa.handle_login_start(
        adapter, FakeRequest({"provider_id": "provider-device"}), FakeAccess(device=False)))
    assert unavailable.status == 501
    assert access.started == []


def test_device_login_start_maps_upstream_errors_and_redacts_them():
    access = FakeAccess()

    class UpstreamError(Exception):
        status_code = 504
        detail = f"device-auth timed out for {SECRET}"

    async def failing(_provider_id):
        raise UpstreamError()

    access.start_device_login = failing
    response = _run(pa.handle_login_start(OpenAdapter(), FakeRequest({"provider_id": "provider-device"}), access))
    assert response.status == 504
    assert _body(response)["error"]["message"] == "device-auth timed out for [REDACTED]"


def test_set_api_key_writes_only_the_registry_variable():
    access = FakeAccess()
    adapter = OpenAdapter()
    ok = _run(pa.handle_set_api_key(
        adapter, FakeRequest({"provider_id": "provider-key"}, {"api_key": f" {SECRET} ", "key_env": "PATH"}), access))
    assert ok.status == 200 and _body(ok) == {"ok": True, "key_env": "PROVIDER_KEY_API_KEY"}
    assert access.saved == [("PROVIDER_KEY_API_KEY", SECRET)]
    assert SECRET not in json.dumps(_body(ok))


def test_set_api_key_rejects_unsupported_requests():
    access = FakeAccess()
    adapter = OpenAdapter()

    def call(provider_id, payload=None, bad_json=False, acc=access):
        return _run(pa.handle_set_api_key(
            adapter, FakeRequest({"provider_id": provider_id}, payload, bad_json), acc))

    assert call("provider-device", {"api_key": SECRET}).status == 400  # not an API-key provider
    assert call("provider-cloud", {"api_key": SECRET}).status == 400
    assert call("nope", {"api_key": SECRET}).status == 404
    assert call("provider-key", {"api_key": "  "}).status == 400
    assert call("provider-key", ["not", "an", "object"]).status == 400
    assert call("provider-key", bad_json=True).status == 400
    assert call("provider-key", {"api_key": SECRET}, acc=FakeAccess(key_write=False)).status == 501
    assert access.saved == []


def test_set_api_key_failure_never_echoes_the_key():
    access = FakeAccess()
    access.save_error = RuntimeError(f"could not write {SECRET}")
    response = _run(pa.handle_set_api_key(
        OpenAdapter(), FakeRequest({"provider_id": "provider-key"}, {"api_key": SECRET}), access))
    assert response.status == 500
    assert SECRET not in json.dumps(_body(response))


# --------------------------------------------------------------------------- route installation


def test_install_routes_extends_the_route_table_idempotently():
    class FakeAdapter:
        def _http_route_table(self):
            return [("GET", "/health", "health-handler")]

        def _check_auth(self, request):
            return None

    access = FakeAccess()
    assert pa.install_routes(FakeAdapter, access) is True
    assert pa.install_routes(FakeAdapter, access) is True

    routes = FakeAdapter()._http_route_table()
    assert routes[0] == ("GET", "/health", "health-handler")
    added = {(method, path) for method, path, _ in routes[1:]}
    assert added == {(method, path) for method, path, _ in pa.ROUTES}
    assert len(routes) == 1 + len(pa.ROUTES)

    status_handler = next(h for m, p, h in routes if p == "/api/iris/providers/auth")
    assert asyncio.iscoroutinefunction(status_handler)
    assert _run(status_handler(FakeRequest())).status == 200


def test_install_routes_skips_when_the_adapter_layout_changed():
    class NoTable:
        pass

    assert pa.install_routes(NoTable, FakeAccess()) is False
    assert pa.install_routes(None, FakeAccess()) is False


def test_real_access_degrades_when_hermes_is_not_importable():
    access = pa.HermesAccess()
    # Outside a Hermes install none of the helpers import: every capability reports unavailable
    # instead of raising.
    if importlib.util.find_spec("hermes_cli") is None:
        assert access.device_login_available() is False
        assert access.api_key_write_available() is False
        assert access.catalog() == []
        assert access.profile_selector() == ""
        assert access.redactor() is None
