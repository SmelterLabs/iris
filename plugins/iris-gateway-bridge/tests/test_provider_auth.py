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
        assert access.status_reader() == access.status


# --------------------------------------------------------------------------- request-scoped snapshot batching


def _install_fake_hermes(monkeypatch, tmp_path: Path, *, extra_plain_count: int = 60):
    """Install lightweight fake ``hermes_cli`` and ``providers`` modules backed by files under
    ``tmp_path`` so ``HermesAccess.status_reader()`` can be exercised without Hermes installed."""
    import contextvars
    import sys
    import types

    active_dir: contextvars.ContextVar[Path] = contextvars.ContextVar("fake_hermes_dir", default=tmp_path)
    counts = {"config": 0, "snapshot": 0, "pool": 0, "get_auth_status": 0, "opens": 0}

    def _read_text(path: Path) -> str:
        counts["opens"] += 1
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read()

    def _load_dotenv(folder: Path) -> dict[str, str]:
        env_file = folder / ".env"
        if not env_file.exists():
            return {}
        out: dict[str, str] = {}
        for line in _read_text(env_file).splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip()
        return out

    def _load_cfg_file(folder: Path) -> dict:
        cfg_file = folder / "config.json"
        if not cfg_file.exists():
            return {}
        return json.loads(_read_text(cfg_file))

    def _load_auth_file(folder: Path) -> dict:
        auth_file = folder / "auth.json"
        if not auth_file.exists():
            return {"credential_pool": {}}
        try:
            raw = json.loads(_read_text(auth_file))
            return raw if isinstance(raw, dict) else {"credential_pool": {}}
        except Exception:
            return {"credential_pool": {}}

    class BaseProfile:
        def resolve_api_key_secret(self):
            return None

        def seed_pool_credentials(self, **kwargs):
            return []

    class CustomSecretProfile(BaseProfile):
        def resolve_api_key_secret(self):
            return ("owned-token-9999", "profile-owned")

    class CustomPoolProfile(BaseProfile):
        def seed_pool_credentials(self, **kwargs):
            return [{"source": "profile-seed", "access_token": "seeded-token-9999"}]

    profiles_map = {
        "custom-secret": CustomSecretProfile(),
        "custom-seed": CustomPoolProfile(),
    }

    def get_provider_profile(pid: str):
        return profiles_map.get(pid, BaseProfile())

    def has_usable_secret(val) -> bool:
        if not isinstance(val, str):
            return False
        cleaned = val.strip()
        return len(cleaned) >= 4 and cleaned.lower() != "your-api-key-here"

    def prefer_profile_value(name: str, values, fallback):
        val = str(values.get(name) or "").strip()
        return val if val else fallback(name)

    def scoped_env_get(name: str):
        return fake_environ.get(name)

    fake_environ: dict[str, str] = {}

    def current_profile_secret_snapshot():
        counts["snapshot"] += 1
        return SimpleNamespace(values=_load_dotenv(active_dir.get()))

    def load_config():
        counts["config"] += 1
        return _load_cfg_file(active_dir.get())

    def load_env():
        return _load_dotenv(active_dir.get())

    def read_credential_pool(provider_id=None):
        counts["pool"] += 1
        raw = _load_auth_file(active_dir.get()).get("credential_pool")
        pool = raw if isinstance(raw, dict) else {}
        if provider_id is None:
            return dict(pool)
        entries = pool.get(provider_id)
        return list(entries) if isinstance(entries, list) else []

    registry = {
        "card-oauth": SimpleNamespace(id="card-oauth", name="Card OAuth", auth_type="oauth_device_code", api_key_env_vars=()),
        "plain-configured": SimpleNamespace(id="plain-configured", name="Plain Configured", auth_type="api_key", api_key_env_vars=("PLAIN_CONFIGURED_KEY",)),
        "plain-env-fallback": SimpleNamespace(id="plain-env-fallback", name="Plain Env Fallback", auth_type="api_key", api_key_env_vars=("PLAIN_ENV_FALLBACK_KEY",)),
        "plain-alias": SimpleNamespace(id="plain-configured", name="Plain Alias", auth_type="api_key", api_key_env_vars=("PLAIN_CONFIGURED_KEY",)),
        "pointer-prov": SimpleNamespace(id="pointer-prov", name="Pointer Provider", auth_type="api_key", api_key_env_vars=("POINTER_DEFAULT_KEY",)),
        "rotation-prov": SimpleNamespace(id="rotation-prov", name="Rotation Provider", auth_type="api_key", api_key_env_vars=("ROTATION_KEY",)),
        "pool-prov": SimpleNamespace(id="pool-prov", name="Pool Provider", auth_type="api_key", api_key_env_vars=("POOL_PROV_KEY",)),
        "placeholder-prov": SimpleNamespace(id="placeholder-prov", name="Placeholder Provider", auth_type="api_key", api_key_env_vars=("PLACEHOLDER_KEY",)),
        "prefix-prov": SimpleNamespace(id="prefix-prov", name="Prefix Provider", auth_type="api_key", api_key_env_vars=("PREFIX_PROV_KEY",)),
        "bespoke-prov": SimpleNamespace(id="bespoke-prov", name="Bespoke Provider", auth_type="api_key", api_key_env_vars=("BESPOKE_KEY",)),
        "custom-secret": SimpleNamespace(id="custom-secret", name="Custom Secret", auth_type="api_key", api_key_env_vars=("CUSTOM_SECRET_KEY",)),
        "custom-seed": SimpleNamespace(id="custom-seed", name="Custom Seed", auth_type="api_key", api_key_env_vars=("CUSTOM_SEED_KEY",)),
        "actual": SimpleNamespace(id="actual", name="Actual Local", auth_type="api_key", api_key_env_vars=("ACTUAL_KEY",)),
        "oauth-reg-only": SimpleNamespace(id="oauth-reg-only", name="OAuth Reg Only", auth_type="oauth_external", api_key_env_vars=()),
    }
    for idx in range(extra_plain_count):
        pid = f"plain-empty-{idx:02d}"
        registry[pid] = SimpleNamespace(
            id=pid, name=f"Plain Empty {idx}", auth_type="api_key",
            api_key_env_vars=(f"PLAIN_EMPTY_{idx:02d}_KEY",),
        )

    known_prefixes = {"prefix-prov": ("demo-ok-",)}

    def get_auth_status(pid: str):
        counts["get_auth_status"] += 1
        if pid == "bespoke-prov":
            return {"logged_in": True, "source_label": "bespoke-handler"}
        if pid == "actual":
            return {"configured": True, "logged_in": True, "key_source": "local-offline"}
        pconfig = registry.get(pid)
        if not pconfig or pconfig.auth_type != "api_key":
            return {"configured": False, "logged_in": False}
        prof = get_provider_profile(pid)
        owned = prof.resolve_api_key_secret()
        if owned is not None:
            return {"configured": True, "logged_in": True, "key_source": owned[1]}
        try:
            cfg = load_config()
        except Exception:
            cfg = {}
        mcfg = cfg.get("model") if isinstance(cfg, dict) else None
        if isinstance(mcfg, dict) and str(mcfg.get("provider") or "").strip().lower() == pid:
            ptr = str(mcfg.get("key_env") or mcfg.get("api_key_env") or "").strip()
            if ptr:
                vals = current_profile_secret_snapshot().values
                v = prefer_profile_value(ptr, vals, scoped_env_get)
                if has_usable_secret(v):
                    return {"configured": True, "logged_in": True, "key_source": ptr}
        for ev in pconfig.api_key_env_vars:
            vals = current_profile_secret_snapshot().values
            v = prefer_profile_value(ev, vals, scoped_env_get)
            if has_usable_secret(v):
                prefixes = known_prefixes.get(pid)
                if not prefixes or any(v.startswith(p) for p in prefixes):
                    return {"configured": True, "logged_in": True, "key_source": ev}
        seeded = prof.seed_pool_credentials()
        if seeded:
            return {"configured": True, "logged_in": True, "key_source": f"credential_pool:{pid}"}
        for ev in pconfig.api_key_env_vars:
            vals = current_profile_secret_snapshot().values
            v2 = prefer_profile_value(f"{ev}_2", vals, scoped_env_get)
            if has_usable_secret(v2):
                return {"configured": True, "logged_in": True, "key_source": f"credential_pool:{pid}"}
        entries = read_credential_pool(pid)
        if entries:
            return {"configured": True, "logged_in": True, "key_source": f"credential_pool:{pid}"}
        return {"configured": False, "logged_in": False, "key_source": ""}

    hermes_cli_pkg = types.ModuleType("hermes_cli")
    web_routers_pkg = types.ModuleType("hermes_cli.web_routers")
    oauth_mod = types.ModuleType("hermes_cli.web_routers.oauth")
    oauth_mod._build_oauth_catalog = lambda: [
        {"id": "card-oauth", "name": "Card OAuth", "flow": "device_code",
         "cli_command": "hermes auth add card-oauth", "docs_url": "https://example.com/oauth"},
    ]
    oauth_mod._start_device_code_flow = lambda *a, **k: None
    oauth_mod._gc_oauth_sessions = lambda: None
    oauth_mod._resolve_provider_status = lambda pid, _fn: {"logged_in": True, "source_label": "Card Account"}

    auth_mod = types.ModuleType("hermes_cli.auth")
    auth_mod.PROVIDER_REGISTRY = registry
    auth_mod._BESPOKE_STATUS_FUNCTIONS = {"bespoke-prov": "_bespoke"}
    auth_mod._STATUS_BY_AUTH_TYPE = {"api_key": "get_api_key_provider_status"}
    auth_mod.KNOWN_PROVIDER_KEY_PREFIXES = known_prefixes
    auth_mod.has_usable_secret = has_usable_secret
    auth_mod.read_credential_pool = read_credential_pool
    auth_mod.get_auth_status = get_auth_status

    cfg_mod = types.ModuleType("hermes_cli.config")
    cfg_mod.load_config = load_config
    cfg_mod.load_config_readonly = load_config
    cfg_mod.load_env = load_env
    cfg_mod._scoped_environ_get = scoped_env_get

    ss_mod = types.ModuleType("hermes_cli.secret_snapshot")
    ss_mod.current_profile_secret_snapshot = current_profile_secret_snapshot
    ss_mod.prefer_profile_value = prefer_profile_value

    cred_mod = types.ModuleType("hermes_cli.credential_lifecycle")
    cred_mod.save_provider_env_credential = lambda *a, **k: None

    constants_mod = types.ModuleType("hermes_constants")
    constants_mod.profile_cli_selector = lambda: ""

    providers_pkg = types.ModuleType("providers")
    providers_pkg.get_provider_profile = get_provider_profile
    providers_base = types.ModuleType("providers.base")
    providers_base.ProviderProfile = BaseProfile

    hermes_cli_pkg.auth = auth_mod
    hermes_cli_pkg.config = cfg_mod
    hermes_cli_pkg.secret_snapshot = ss_mod
    hermes_cli_pkg.web_routers = web_routers_pkg
    web_routers_pkg.oauth = oauth_mod
    providers_pkg.base = providers_base

    for name, mod in (
        ("hermes_cli", hermes_cli_pkg),
        ("hermes_cli.web_routers", web_routers_pkg),
        ("hermes_cli.web_routers.oauth", oauth_mod),
        ("hermes_cli.auth", auth_mod),
        ("hermes_cli.config", cfg_mod),
        ("hermes_cli.secret_snapshot", ss_mod),
        ("hermes_cli.credential_lifecycle", cred_mod),
        ("hermes_constants", constants_mod),
        ("providers", providers_pkg),
        ("providers.base", providers_base),
    ):
        monkeypatch.setitem(sys.modules, name, mod)

    return SimpleNamespace(
        counts=counts, active_dir=active_dir, fake_environ=fake_environ,
        auth_mod=auth_mod, cfg_mod=cfg_mod, ss_mod=ss_mod, providers_base=providers_base,
    )


def test_request_scoped_snapshot_exact_parity_and_open_reduction(monkeypatch, tmp_path):
    env = _install_fake_hermes(monkeypatch, tmp_path, extra_plain_count=60)
    (tmp_path / "config.json").write_text(
        json.dumps({"model": {"provider": "pointer-prov", "key_env": "CUSTOM_PTR_KEY"}}),
        encoding="utf-8",
    )
    (tmp_path / ".env").write_text(
        "\n".join([
            "PLAIN_CONFIGURED_KEY=demo-key-1111",
            "CUSTOM_PTR_KEY=demo-pointer-2222",
            "ROTATION_KEY_2=demo-rotation-3333",
            "PLACEHOLDER_KEY=your-api-key-here",
            "PREFIX_PROV_KEY=wrong-prefix-4444",
        ]) + "\n",
        encoding="utf-8",
    )
    (tmp_path / "auth.json").write_text(
        json.dumps({"credential_pool": {"pool-prov": [{"id": "acc-1", "access_token": "demo-pool-5555"}]}}),
        encoding="utf-8",
    )
    env.fake_environ["PLAIN_ENV_FALLBACK_KEY"] = "demo-env-6666"

    access = pa.HermesAccess()

    # Unbatched reference: calling access.status directly per row (origin/main behaviour).
    env.counts.update({k: 0 for k in env.counts})
    ref_rows = pa.build_provider_rows(
        access.catalog(), access.registry(), access.status,
        device_login_available=access.device_login_available(),
        api_key_write_available=access.api_key_write_available(),
        profile_selector=access.profile_selector(), redactor=access.redactor(),
    )
    unbatched_opens = env.counts["opens"]
    unbatched_status_calls = env.counts["get_auth_status"]

    # Batched request-scoped snapshot path.
    env.counts.update({k: 0 for k in env.counts})
    batched = pa.collect_provider_auth(access)
    batched_opens = env.counts["opens"]
    batched_status_calls = env.counts["get_auth_status"]

    assert batched["providers"] == ref_rows
    assert json.dumps(batched["providers"], sort_keys=True) == json.dumps(ref_rows, sort_keys=True)

    by_id = {row["id"]: row["status"] for row in batched["providers"]}
    assert by_id["card-oauth"]["logged_in"] is True
    assert by_id["plain-configured"] == {"logged_in": True, "source_label": "PLAIN_CONFIGURED_KEY", "expires_at": None, "error": None}
    assert by_id["plain-env-fallback"]["logged_in"] is True
    assert by_id["plain-alias"]["logged_in"] is True
    assert by_id["pointer-prov"] == {"logged_in": True, "source_label": "CUSTOM_PTR_KEY", "expires_at": None, "error": None}
    assert by_id["rotation-prov"]["logged_in"] is True
    assert by_id["pool-prov"]["logged_in"] is True
    assert by_id["placeholder-prov"]["logged_in"] is False
    assert by_id["prefix-prov"]["logged_in"] is False
    assert by_id["bespoke-prov"]["logged_in"] is True
    assert by_id["custom-secret"]["source_label"] == "profile-owned"
    assert by_id["custom-seed"]["logged_in"] is True
    assert by_id["actual"]["source_label"] == "local-offline"
    assert by_id["oauth-reg-only"]["logged_in"] is None
    assert by_id["plain-empty-00"]["logged_in"] is False

    # Count-based win assertion: fails on origin/main (where all 72 rows reload config/.env/auth).
    assert unbatched_status_calls >= 70
    assert batched_status_calls <= 10
    assert unbatched_opens >= 180
    assert batched_opens <= 25
    assert unbatched_opens / max(batched_opens, 1) >= 8.0


def test_request_scoped_snapshot_has_zero_cross_request_staleness(monkeypatch, tmp_path):
    _install_fake_hermes(monkeypatch, tmp_path, extra_plain_count=10)
    (tmp_path / "config.json").write_text(json.dumps({"model": {}}), encoding="utf-8")
    (tmp_path / ".env").write_text("", encoding="utf-8")
    (tmp_path / "auth.json").write_text(json.dumps({"credential_pool": {}}), encoding="utf-8")

    access = pa.HermesAccess()
    first = pa.collect_provider_auth(access)
    assert pa.find_row(first["providers"], "plain-configured")["status"]["logged_in"] is False
    assert pa.find_row(first["providers"], "pointer-prov")["status"]["logged_in"] is False

    # Mutate .env and config between two back-to-back requests on the SAME HermesAccess instance.
    (tmp_path / ".env").write_text("PLAIN_CONFIGURED_KEY=fresh-secret-1111\nPTR_NEW_KEY=fresh-ptr-2222\n", encoding="utf-8")
    (tmp_path / "config.json").write_text(
        json.dumps({"model": {"provider": "pointer-prov", "key_env": "PTR_NEW_KEY"}}),
        encoding="utf-8",
    )
    second = pa.collect_provider_auth(access)
    assert pa.find_row(second["providers"], "plain-configured")["status"]["logged_in"] is True
    assert pa.find_row(second["providers"], "pointer-prov")["status"]["source_label"] == "PTR_NEW_KEY"

    # Remove the keys again; the third request must immediately reflect sign-out.
    (tmp_path / ".env").write_text("", encoding="utf-8")
    third = pa.collect_provider_auth(access)
    assert pa.find_row(third["providers"], "plain-configured")["status"]["logged_in"] is False
    assert pa.find_row(third["providers"], "pointer-prov")["status"]["logged_in"] is False


def test_request_scoped_snapshot_is_thread_safe_across_profiles(monkeypatch, tmp_path):
    env = _install_fake_hermes(monkeypatch, tmp_path, extra_plain_count=20)
    dirs = []
    for idx in range(4):
        pdir = tmp_path / f"profile-{idx}"
        pdir.mkdir()
        (pdir / "config.json").write_text(json.dumps({"model": {}}), encoding="utf-8")
        (pdir / ".env").write_text(f"PLAIN_EMPTY_{idx:02d}_KEY=profile-secret-{idx:04d}\n", encoding="utf-8")
        (pdir / "auth.json").write_text(json.dumps({"credential_pool": {}}), encoding="utf-8")
        dirs.append(pdir)

    access = pa.HermesAccess()
    errors: list[Exception] = []

    def worker(idx: int):
        token = env.active_dir.set(dirs[idx])
        try:
            for _ in range(4):
                rows = pa.collect_provider_auth(access)["providers"]
                for other in range(4):
                    expected = (other == idx)
                    got = pa.find_row(rows, f"plain-empty-{other:02d}")["status"]["logged_in"]
                    assert got is expected
        except Exception as exc:
            errors.append(exc)
        finally:
            env.active_dir.reset(token)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []


def test_request_scoped_snapshot_handles_missing_and_corrupt_files(monkeypatch, tmp_path):
    _install_fake_hermes(monkeypatch, tmp_path, extra_plain_count=15)
    access = pa.HermesAccess()

    # Missing config/.env/auth files
    missing_ref = pa.build_provider_rows(
        access.catalog(), access.registry(), access.status,
        device_login_available=True, api_key_write_available=True,
    )
    assert pa.collect_provider_auth(access)["providers"] == missing_ref

    # Corrupt config.json + corrupt auth.json + malformed .env
    (tmp_path / "config.json").write_text("{broken json", encoding="utf-8")
    (tmp_path / "auth.json").write_text("{broken json", encoding="utf-8")
    (tmp_path / ".env").write_text("MALFORMED_LINE_WITHOUT_EQUALS\nPLAIN_CONFIGURED_KEY=demo-key-9999\n", encoding="utf-8")
    corrupt_ref = pa.build_provider_rows(
        access.catalog(), access.registry(), access.status,
        device_login_available=True, api_key_write_available=True,
    )
    corrupt_got = pa.collect_provider_auth(access)["providers"]
    assert corrupt_got == corrupt_ref
    assert pa.find_row(corrupt_got, "plain-configured")["status"]["logged_in"] is True


def test_status_reader_falls_back_gracefully_on_overrides_or_layout_drift(monkeypatch, tmp_path):
    env = _install_fake_hermes(monkeypatch, tmp_path, extra_plain_count=5)

    # Subclass overriding status() keeps its override.
    class CustomAccess(pa.HermesAccess):
        def status(self, row):
            return {"logged_in": True, "source_label": "custom-override"}

    sub = CustomAccess()
    assert sub.status_reader() == sub.status

    # Instance-level status override keeps its override.
    inst = pa.HermesAccess()
    inst.status = lambda row: {"logged_in": False}  # type: ignore[method-assign]
    assert inst.status_reader() == inst.status

    # Upstream rename / schema drift falls back to self.status cleanly.
    plain = pa.HermesAccess()
    monkeypatch.setitem(env.auth_mod._STATUS_BY_AUTH_TYPE, "api_key", "renamed_upstream_helper")
    assert plain.status_reader() == plain.status

    monkeypatch.setitem(env.auth_mod._STATUS_BY_AUTH_TYPE, "api_key", "get_api_key_provider_status")
    monkeypatch.setattr(env.auth_mod, "read_credential_pool", lambda *a, **k: "unexpected-non-dict")
    assert plain.status_reader() == plain.status
