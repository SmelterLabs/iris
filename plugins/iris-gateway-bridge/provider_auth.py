"""Provider sign-in status and sign-in helpers for Iris, served on the gateway's own listener.

Routes (all behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET    /api/iris/providers/auth``                         provider sign-in status (read-only)
- ``POST   /api/iris/providers/{provider_id}/login``          start a device-code sign-in
- ``GET    /api/iris/providers/{provider_id}/login/{sid}``    poll a device-code sign-in
- ``DELETE /api/iris/providers/{provider_id}/login/{sid}``    cancel a device-code sign-in
- ``PUT    /api/iris/providers/{provider_id}/api-key``        store an API key in the Hermes ``.env``

Design rules:

- Nothing here implements a login. Status, device-code flows and key storage are delegated to
  Hermes's own helpers; each is imported lazily and the matching capability is reported as
  unavailable when the import fails, so an upstream rename degrades the feature instead of the
  gateway.
- No secret ever leaves the host. Status rows are rebuilt from an allow-list of fields; tokens,
  keys and token previews are never copied, and free text is passed through Hermes's redactor.
- A key can only be written to the environment variable Hermes's provider registry names for
  that provider. The client never chooses the variable name.
- A request without a usable bearer-token check is refused (fail closed).
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
from types import SimpleNamespace
from typing import Any, Callable, Iterable, Optional

logger = logging.getLogger(__name__)

BRIDGE_API_VERSION = 1
ROUTE_PREFIX = "/api/iris/providers"
MAX_API_KEY_LENGTH = 4096

# Flows whose sign-in can be started over HTTP by Hermes's own device-code helpers.
DEVICE_FLOW = "device_code"


# --------------------------------------------------------------------------- pure helpers


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def redact(value: Any, redactor: Optional[Callable[[str], str]] = None) -> Optional[str]:
    """Trimmed display text with credentials redacted, or None when empty."""
    text = _text(value) if isinstance(value, str) else (str(value).strip() if value else "")
    if not text:
        return None
    if redactor is not None:
        try:
            text = str(redactor(text))
        except Exception:
            return None
    return text[:500]


def sanitize_status(raw: Any, redactor: Optional[Callable[[str], str]] = None) -> dict[str, Any]:
    """Rebuild a Hermes status dict from an allow-list. Token and key fields are never copied."""
    if not isinstance(raw, dict):
        return {"logged_in": None, "source_label": None, "expires_at": None, "error": None}
    if "logged_in" in raw:
        logged_in: Optional[bool] = bool(raw.get("logged_in"))
    elif "configured" in raw:
        logged_in = bool(raw.get("configured"))
    else:
        logged_in = None
    label = (
        raw.get("source_label") or raw.get("key_source") or raw.get("auth_source")
        or raw.get("source") or ""
    )
    expires_at = raw.get("expires_at") or raw.get("access_expires_at")
    if not isinstance(expires_at, (str, int, float)) or isinstance(expires_at, bool):
        expires_at = None
    status: dict[str, Any] = {
        "logged_in": logged_in,
        "source_label": redact(label, redactor),
        "expires_at": expires_at,
        "error": redact(raw.get("error"), redactor),
    }
    if "has_refresh_token" in raw:
        status["has_refresh_token"] = bool(raw.get("has_refresh_token"))
    if raw.get("inherited"):
        status["inherited"] = True
    return status


def scope_cli_command(command: str, profile_selector: str) -> str:
    """Pin a ``hermes ...`` command to the request's profile (``-p <name> ``) when it is not already."""
    cmd = _text(command)
    selector = profile_selector if isinstance(profile_selector, str) else ""
    if not cmd or not selector.strip():
        return cmd
    if not cmd.startswith("hermes ") or cmd.startswith("hermes -p ") or cmd.startswith("hermes --profile "):
        return cmd
    return f"hermes {selector.strip()} {cmd[len('hermes '):]}"


def build_provider_rows(
    catalog: Iterable[dict[str, Any]],
    registry: Iterable[dict[str, Any]],
    status_for: Callable[[dict[str, Any]], Any],
    *,
    device_login_available: bool,
    api_key_write_available: bool,
    profile_selector: str = "",
    redactor: Optional[Callable[[str], str]] = None,
) -> list[dict[str, Any]]:
    """Merge account cards (``catalog``) and registry providers (``registry``) into wire rows.

    ``catalog`` rows: ``id, name, flow, cli_command, docs_url`` plus anything ``status_for`` needs.
    ``registry`` rows: ``id, name, auth_type, key_env``. ``status_for(row)`` returns a raw Hermes
    status dict; an exception becomes an ``error`` on that row only.
    """
    registry_by_id = {str(r.get("id") or "").strip().lower(): r for r in registry if r.get("id")}
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()

    def _status(source_row: dict[str, Any]) -> dict[str, Any]:
        try:
            return sanitize_status(status_for(source_row), redactor)
        except Exception as exc:  # one provider's probe must not hide the others
            return {"logged_in": None, "source_label": None, "expires_at": None,
                    "error": redact(f"status unavailable: {type(exc).__name__}", redactor)}

    def _emit(pid: str, name: str, flow: str, cli_command: str, docs_url: str,
              source_row: dict[str, Any], account_card: bool) -> None:
        reg = registry_by_id.get(pid) or {}
        auth_type = _text(reg.get("auth_type"))
        key_env = _text(reg.get("key_env")) if auth_type == "api_key" else ""
        rows.append({
            "id": pid,
            "name": name or pid,
            "auth_type": auth_type or None,
            "flow": flow,
            "account_card": account_card,
            "key_env": key_env or None,
            "cli_command": scope_cli_command(cli_command, profile_selector) or None,
            "docs_url": _text(docs_url) or None,
            "can_device_login": bool(device_login_available and flow == DEVICE_FLOW),
            "can_set_api_key": bool(api_key_write_available and key_env),
            "status": _status(source_row),
        })

    for card in catalog:
        pid = str(card.get("id") or "").strip().lower()
        if not pid or pid in seen:
            continue
        seen.add(pid)
        _emit(pid, _text(card.get("name")), _text(card.get("flow")) or "external",
              _text(card.get("cli_command")), _text(card.get("docs_url")), card, True)

    for pid, reg in registry_by_id.items():
        if pid in seen:
            continue
        seen.add(pid)
        auth_type = _text(reg.get("auth_type")) or "api_key"
        if auth_type == "api_key":
            flow, command = "api_key", f"hermes auth add {pid} --type api-key"
        elif auth_type.startswith("oauth"):
            flow, command = "external", f"hermes auth add {pid} --type oauth"
        else:
            flow, command = "external", "hermes model"
        _emit(pid, _text(reg.get("name")), flow, command, "", reg, False)

    return rows


def session_view(sess: Any, redactor: Optional[Callable[[str], str]] = None) -> dict[str, Any]:
    """Client-safe view of a Hermes sign-in session (status only; no device secrets)."""
    if not isinstance(sess, dict):
        return {"status": "expired", "error_message": "Sign-in session not found or expired."}
    status = "cancelled" if sess.get("cancelled") else _text(sess.get("status")) or "pending"
    return {
        "status": status,
        "error_message": redact(sess.get("error_message"), redactor),
        "account_email": redact(sess.get("account_email"), redactor),
    }


def start_view(body: Any) -> dict[str, Any]:
    """The display fields of a started device-code flow. Raises ValueError when they are missing."""
    if not isinstance(body, dict):
        raise ValueError("device-code start returned no data")
    session_id, user_code = _text(body.get("session_id")), _text(body.get("user_code"))
    url = _text(body.get("verification_url"))
    if not (session_id and user_code and url):
        raise ValueError("device-code start returned incomplete data")
    return {
        "session_id": session_id,
        "user_code": user_code,
        "verification_url": url,
        "expires_in": int(body.get("expires_in") or 900),
        "poll_interval": max(1, int(body.get("poll_interval") or 5)),
    }


def validate_api_key(value: Any) -> str:
    """Trimmed key, or ValueError with a message that never echoes the value."""
    if not isinstance(value, str):
        raise ValueError("API key must be a string.")
    key = value.strip()
    if not key:
        raise ValueError("API key cannot be empty.")
    if len(key) > MAX_API_KEY_LENGTH:
        raise ValueError("API key is too long.")
    if any(ch.isspace() or ord(ch) < 32 for ch in key):
        raise ValueError("API key cannot contain whitespace or control characters.")
    return key


# --------------------------------------------------------------------------- Hermes access (lazy)


class HermesAccess:
    """Lazy, failure-tolerant access to the Hermes helpers this module delegates to.

    Tests substitute a fake with the same methods; the real one imports on first use.
    """

    def redactor(self) -> Optional[Callable[[str], str]]:
        try:
            from agent.redact import redact_sensitive_text

            return lambda text: redact_sensitive_text(text, force=True)
        except Exception:
            return None

    def _oauth_module(self) -> Any:
        from hermes_cli.web_routers import oauth as oauth_routes

        return oauth_routes

    def device_login_available(self) -> bool:
        try:
            mod = self._oauth_module()
            return all(callable(getattr(mod, name, None)) for name in (
                "_build_oauth_catalog", "_start_device_code_flow", "_gc_oauth_sessions"))
        except Exception:
            return False

    def api_key_write_available(self) -> bool:
        try:
            from hermes_cli.credential_lifecycle import save_provider_env_credential

            return callable(save_provider_env_credential)
        except Exception:
            return False

    def profile_selector(self) -> str:
        try:
            from hermes_constants import profile_cli_selector

            return str(profile_cli_selector() or "")
        except Exception:
            return ""

    def catalog(self) -> list[dict[str, Any]]:
        """Hermes's account cards (sign-in flow, command, docs link). Empty when unavailable."""
        try:
            mod = self._oauth_module()
            rows = []
            for card in mod._build_oauth_catalog():
                row = dict(card)
                command = row.get("cli_command") or ""
                with_cli = getattr(mod, "_external_process_cli_command", None)
                if callable(with_cli):
                    try:
                        command = with_cli(row["id"], command)
                    except Exception:
                        pass
                row["cli_command"] = command
                rows.append(row)
            return rows
        except Exception as exc:
            logger.debug("iris-gateway-bridge: account catalog unavailable: %s", exc)
            return []

    def registry(self) -> list[dict[str, Any]]:
        from hermes_cli.auth import PROVIDER_REGISTRY

        rows = []
        for pid, cfg in dict(PROVIDER_REGISTRY).items():
            env_vars = tuple(getattr(cfg, "api_key_env_vars", ()) or ())
            rows.append({
                "id": str(pid), "name": str(getattr(cfg, "name", pid)),
                "auth_type": str(getattr(cfg, "auth_type", "") or ""),
                "key_env": str(env_vars[0]) if env_vars else "",
            })
        return rows

    def status(self, row: dict[str, Any]) -> Any:
        """Raw Hermes status for a catalog card or a registry row (read-only by Hermes contract)."""
        if "flow" in row:  # account card: the same refresh-free status the Hermes dashboard shows
            mod = self._oauth_module()
            return mod._resolve_provider_status(row["id"], row.get("status_fn"))
        auth_type = row.get("auth_type") or ""
        if auth_type.startswith("oauth"):
            # No refresh-free reader outside the account cards: report unknown rather than probe.
            return {}
        from hermes_cli import auth as hauth

        return hauth.get_auth_status(row["id"])

    def status_reader(self) -> Callable[[dict[str, Any]], Any]:
        """Request-scoped status reader that snapshots profile config, secrets, and credential
        pools once instead of reloading ``config.yaml``, ``.env``, and ``auth.json`` on every
        plain ``api_key`` registry row. Never caches across requests; falls back to
        ``self.status`` whenever Hermes's helpers differ or are unavailable."""
        if type(self).status is not HermesAccess.status or "status" in self.__dict__:
            return self.status
        try:
            from hermes_cli import auth as hauth, config as hcfg, secret_snapshot as hss
            from providers import get_provider_profile
            from providers.base import ProviderProfile

            bespoke = getattr(hauth, "_BESPOKE_STATUS_FUNCTIONS", None)
            by_auth_type = getattr(hauth, "_STATUS_BY_AUTH_TYPE", None)
            has_usable = getattr(hauth, "has_usable_secret", None)
            prefer_value = getattr(hss, "prefer_profile_value", None)
            snapshot_fn = getattr(hss, "current_profile_secret_snapshot", None)
            scoped_env_get = getattr(hcfg, "_scoped_environ_get", None)
            read_pool_fn = getattr(hauth, "read_credential_pool", None)
            default_resolve_secret = getattr(ProviderProfile, "resolve_api_key_secret", None)
            default_seed_pool = getattr(ProviderProfile, "seed_pool_credentials", None)
            if not (
                isinstance(bespoke, dict)
                and isinstance(by_auth_type, dict)
                and by_auth_type.get("api_key") == "get_api_key_provider_status"
                and callable(has_usable)
                and callable(prefer_value)
                and callable(snapshot_fn)
                and callable(scoped_env_get)
                and callable(read_pool_fn)
                and default_resolve_secret is not None
                and default_seed_pool is not None
            ):
                return self.status

            load_cfg = getattr(hcfg, "load_config_readonly", None) or hcfg.load_config
            try:
                cfg = load_cfg() or {}
            except Exception:
                cfg = {}
            model_cfg = cfg.get("model") if isinstance(cfg, dict) else None
            model_key_env = (
                str(model_cfg.get("key_env") or model_cfg.get("api_key_env") or "").strip()
                if isinstance(model_cfg, dict)
                else ""
            )
            model_pointer_provider = (
                str(model_cfg.get("provider") or "").strip().lower()
                if model_key_env and isinstance(model_cfg, dict)
                else ""
            )

            load_env = getattr(hcfg, "load_env", None)
            if callable(load_env):
                try:
                    load_env()
                except Exception:
                    pass
            secret_values = snapshot_fn().values

            pool_map = read_pool_fn()
            if not isinstance(pool_map, dict):
                return self.status
            pooled_providers = frozenset(
                str(k).strip().lower()
                for k, v in pool_map.items()
                if v
            )

            raw_prefixes = getattr(hauth, "KNOWN_PROVIDER_KEY_PREFIXES", None)
            known_prefixes = frozenset(
                str(k).strip().lower()
                for k, v in (raw_prefixes.items() if isinstance(raw_prefixes, dict) else ())
                if v
            )
            registry_objs = {
                str(pid).strip().lower(): pconfig
                for pid, pconfig in dict(hauth.PROVIDER_REGISTRY).items()
            }
            bespoke_ids = frozenset(str(k).strip().lower() for k in bespoke)
            singleton_ids = {
                "actual", "anthropic", "nous", "qwen-oauth",
                "minimax-oauth", "openai-codex", "xai-oauth",
            }
            try:
                from agent.credential_pool import _TOKENS_SINGLETON_PROVIDERS

                singleton_ids.update(str(k).strip().lower() for k in _TOKENS_SINGLETON_PROVIDERS)
            except Exception:
                pass
        except Exception:
            return self.status

        def _status(row: dict[str, Any]) -> Any:
            if "flow" in row:
                return self.status(row)
            auth_type = row.get("auth_type") or ""
            if auth_type.startswith("oauth"):
                return {}
            pid = str(row.get("id") or "").strip().lower()
            pconfig = registry_objs.get(pid)
            pcid = str(getattr(pconfig, "id", "") or "").strip().lower() if pconfig is not None else ""
            if (
                auth_type != "api_key"
                or not pid
                or pconfig is None
                or getattr(pconfig, "auth_type", None) != "api_key"
                or pid in bespoke_ids
                or pcid in bespoke_ids
                or pid == model_pointer_provider
                or pcid == model_pointer_provider
            ):
                return self.status(row)
            profile = get_provider_profile(pid)
            if profile is not None and type(profile).resolve_api_key_secret is not default_resolve_secret:
                return self.status(row)

            env_vars = tuple(getattr(pconfig, "api_key_env_vars", ()) or ())
            for env_var in env_vars:
                raw_val = prefer_value(env_var, secret_values, scoped_env_get)
                cleaned = raw_val.strip() if isinstance(raw_val, str) else ""
                if not cleaned:
                    continue
                if has_usable(cleaned) and pid not in known_prefixes and pcid not in known_prefixes:
                    return {"configured": True, "logged_in": True, "key_source": env_var}
                return self.status(row)

            if (
                pid in singleton_ids
                or pcid in singleton_ids
                or pid in pooled_providers
                or pcid in pooled_providers
                or pid.startswith("custom:")
            ):
                return self.status(row)
            if profile is not None and type(profile).seed_pool_credentials is not default_seed_pool:
                return self.status(row)
            for env_var in env_vars:
                numbered = prefer_value(f"{env_var}_2", secret_values, scoped_env_get)
                if isinstance(numbered, str) and numbered.strip():
                    return self.status(row)
            return {"configured": False, "logged_in": False}

        return _status

    async def start_device_login(self, provider_id: str) -> Any:
        mod = self._oauth_module()
        mod._gc_oauth_sessions()
        # profile=None is the request's own scope: the gateway's /p/<profile> middleware has
        # already bound that profile's home and credentials for this task.
        return await mod._start_device_code_flow(provider_id, profile=None)

    def get_session(self, session_id: str) -> Optional[dict[str, Any]]:
        mod = self._oauth_module()
        with mod._oauth_sessions_lock:
            return mod._oauth_sessions.get(session_id)

    def cancel_session(self, session_id: str) -> bool:
        mod = self._oauth_module()
        with mod._oauth_sessions_lock:
            sess = mod._oauth_sessions.get(session_id)
            if sess is None:
                return False
            # Marked before removal so a poller still holding the dict stops instead of saving.
            sess["cancelled"] = True
            mod._oauth_sessions.pop(session_id, None)
        return True

    def save_api_key(self, env_var: str, value: str) -> None:
        from hermes_cli.credential_lifecycle import save_provider_env_credential

        save_provider_env_credential(env_var, value)


def collect_provider_auth(access: Any) -> dict[str, Any]:
    """The ``GET /api/iris/providers/auth`` payload. Blocking: call from a worker thread."""
    device = bool(access.device_login_available())
    key_write = bool(access.api_key_write_available())
    redactor = access.redactor()
    catalog = access.catalog()
    registry = access.registry()
    reader = getattr(access, "status_reader", None)
    status_for = reader() if callable(reader) else access.status
    rows = build_provider_rows(
        catalog, registry, status_for,
        device_login_available=device, api_key_write_available=key_write,
        profile_selector=access.profile_selector(), redactor=redactor,
    )
    return {
        "bridge": {"version": BRIDGE_API_VERSION, "device_login": device, "api_key_write": key_write},
        "providers": rows,
    }


def find_row(rows: Iterable[dict[str, Any]], provider_id: str) -> Optional[dict[str, Any]]:
    wanted = _text(provider_id).lower()
    return next((r for r in rows if r.get("id") == wanted), None)


# --------------------------------------------------------------------------- HTTP handlers


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status)
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(status=status, text=json.dumps(payload), body=json.dumps(payload).encode())


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status)


def _upstream_error(exc: Exception, redactor: Optional[Callable[[str], str]]) -> Any:
    """Map an exception from a Hermes helper (often a FastAPI ``HTTPException``) to a JSON error."""
    status = getattr(exc, "status_code", None)
    status = status if isinstance(status, int) and 400 <= status < 600 else 502
    detail = getattr(exc, "detail", None) or str(exc) or type(exc).__name__
    return _error(redact(str(detail), redactor) or "Sign-in request failed.", status, "provider_auth_failed")


def _denied(adapter: Any, request: Any) -> Any:
    """The gateway's own bearer check; refuse when it is missing rather than serve unauthenticated."""
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    return check(request)


async def handle_status(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        payload = await asyncio.to_thread(collect_provider_auth, access)
    except Exception:
        logger.exception("iris-gateway-bridge: provider auth status failed")
        return _error("Failed to read provider sign-in status.", 500, "provider_auth_status_failed")
    return _json(payload)


async def handle_login_start(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    provider_id = _text(request.match_info.get("provider_id")).lower()
    redactor = access.redactor()
    if not access.device_login_available():
        return _error("Device-code sign-in is not available on this gateway.", 501, "device_login_unavailable")
    catalog = await asyncio.to_thread(access.catalog)
    card = next((c for c in catalog if str(c.get("id") or "").lower() == provider_id), None)
    if card is None:
        return _error(f"Unknown provider {provider_id}.", 404, "unknown_provider")
    if card.get("flow") != DEVICE_FLOW:
        # Hermes marks some sign-ins as terminal-only on purpose; that decision is not overridden here.
        return _error(
            f"{provider_id} cannot be signed in over HTTP; run its sign-in command on the gateway host.",
            400, "device_login_unsupported")
    try:
        body = start_view(await access.start_device_login(provider_id))
    except Exception as exc:
        logger.warning("iris-gateway-bridge: device login start failed for %s: %s", provider_id, type(exc).__name__)
        return _upstream_error(exc, redactor)
    return _json(body)


def _owned_session(access: Any, request: Any) -> tuple[Optional[dict[str, Any]], str]:
    provider_id = _text(request.match_info.get("provider_id")).lower()
    session_id = _text(request.match_info.get("session_id"))
    try:
        sess = access.get_session(session_id)
    except Exception:
        sess = None
    if not isinstance(sess, dict) or str(sess.get("provider") or "").lower() != provider_id:
        return None, session_id
    return sess, session_id


async def handle_login_poll(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    sess, _ = _owned_session(access, request)
    if sess is None:
        return _error("Sign-in session not found or expired.", 404, "login_session_not_found")
    return _json(session_view(sess, access.redactor()))


async def handle_login_cancel(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    sess, session_id = _owned_session(access, request)
    if sess is None:
        return _json({"ok": False})
    try:
        return _json({"ok": bool(access.cancel_session(session_id))})
    except Exception as exc:
        return _upstream_error(exc, access.redactor())


async def handle_set_api_key(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    provider_id = _text(request.match_info.get("provider_id")).lower()
    if not access.api_key_write_available():
        return _error("Storing API keys is not available on this gateway.", 501, "api_key_write_unavailable")
    try:
        payload = await request.json()
    except Exception:
        return _error("Request body must be JSON.", 400, "invalid_json")
    try:
        key = validate_api_key(payload.get("api_key") if isinstance(payload, dict) else None)
    except ValueError as exc:
        return _error(str(exc), 400, "invalid_api_key")
    try:
        registry = await asyncio.to_thread(access.registry)
    except Exception:
        return _error("Provider registry unavailable.", 500, "registry_unavailable")
    reg = next((r for r in registry if str(r.get("id") or "").lower() == provider_id), None)
    if reg is None:
        return _error(f"Unknown provider {provider_id}.", 404, "unknown_provider")
    env_var = _text(reg.get("key_env"))
    if reg.get("auth_type") != "api_key" or not env_var:
        return _error(f"{provider_id} does not sign in with an API key.", 400, "api_key_unsupported")
    try:
        await asyncio.to_thread(access.save_api_key, env_var, key)
    except Exception as exc:
        # The exception text is not forwarded: a save failure could quote the value.
        logger.warning("iris-gateway-bridge: storing %s failed: %s", env_var, type(exc).__name__)
        return _error(f"Hermes could not store {env_var}.", 500, "api_key_save_failed")
    return _json({"ok": True, "key_env": env_var})


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", f"{ROUTE_PREFIX}/auth", handle_status),
    ("POST", f"{ROUTE_PREFIX}/{{provider_id}}/login", handle_login_start),
    ("GET", f"{ROUTE_PREFIX}/{{provider_id}}/login/{{session_id}}", handle_login_poll),
    ("DELETE", f"{ROUTE_PREFIX}/{{provider_id}}/login/{{session_id}}", handle_login_cancel),
    ("PUT", f"{ROUTE_PREFIX}/{{provider_id}}/api-key", handle_set_api_key),
)


def _bind(handler: Callable[..., Any], adapter: Any, access: Any) -> Callable[[Any], Any]:
    async def _route(request: Any) -> Any:
        return await handler(adapter, request, access)

    _route.__name__ = f"iris_{handler.__name__}"
    return _route


def install_routes(adapter_cls: Any, access: Any = None) -> bool:
    """Extend the adapter's route table idempotently. The gateway registers each row natively and
    under ``/p/<profile>``, so the profile prefix middleware scopes these handlers like its own."""
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; provider auth routes skipped")
        return False
    if getattr(orig, "_iris_provider_auth_patched", False):
        return True
    shared_access = access if access is not None else HermesAccess()

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self, shared_access)))
        return routes

    _wrapped_route_table._iris_provider_auth_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
