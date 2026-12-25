"""Sub-agent default model and reasoning effort for a Hermes profile.

Hermes natively reads ``delegation.provider``, ``delegation.model``, and
``delegation.reasoning_effort`` from each profile's ``config.yaml`` when spawning
sub-agents. This module exposes those defaults over both the legacy HTTP API and
native WebSocket ``plugin-rpc-v1``:

- ``GET /api/iris/delegation/defaults`` returns ``provider``, ``model``,
  ``reasoning_effort``, and whether the profile's configuration is writable.
- ``PUT /api/iris/delegation/defaults`` updates those three keys while preserving
  every other key under ``delegation`` (such as ``backend``, ``backends``,
  ``fallback_providers``, and ``max_concurrent_children``).

Whenever ``delegation.provider`` changes or is cleared back to inherit, any stale
``delegation.base_url``, ``delegation.api_mode``, and ``delegation.api_key`` keys
are removed so spawned sub-agents never 404 against a previous provider's endpoint.
Secrets and endpoint URLs are never returned to clients. Provider and model are read,
answered and saved as written in the configuration, and a client cannot add an environment
reference to it (see "environment references" in ``tool_routes.py``).

Like every route of this plugin, HTTP routes are registered through
``_http_route_table`` so the gateway mounts them under ``/p/<profile>`` as well and
runs its own bearer-token check first.
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import os
from types import SimpleNamespace
from typing import Any, Optional

from .tool_routes import (
    answer_as_sent,
    config_in_use,
    config_lock,
    expand,
    replace_setting,
    stored_config,
    stored_form,
)

logger = logging.getLogger(__name__)

API_VERSION = 1
DEFAULTS_ROUTE = "/api/iris/delegation/defaults"
MAX_ID_LENGTH = 200

VALID_EFFORTS: tuple[str, ...] = (
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
)

#: Endpoint/auth keys under ``delegation`` that belong to a specific provider and
#: must be cleared whenever ``delegation.provider`` changes or is cleared.
STALE_PROVIDER_KEYS: tuple[str, ...] = ("base_url", "api_mode", "api_key")


class DelegationDefaultsError(Exception):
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


def _clean_effort(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    text = value.strip().lower()
    return text if text in VALID_EFFORTS else None


def _is_custom_endpoint(delegation: Any) -> bool:
    """True when ``delegation`` targets a custom endpoint (model or base_url with no provider)."""
    if not isinstance(delegation, dict):
        return False
    if _clean_id(delegation.get("provider")) is not None:
        return False
    return (
        _clean_id(delegation.get("model")) is not None
        or _clean_id(delegation.get("base_url")) is not None
    )


def public_defaults(delegation: Any) -> dict[str, Any]:
    """Client-safe projection of a profile's ``delegation`` section (no secrets/URLs)."""
    if not isinstance(delegation, dict):
        return {
            "provider": None,
            "model": None,
            "reasoning_effort": None,
            "custom_endpoint": False,
        }
    provider = _clean_id(delegation.get("provider"))
    model = _clean_id(delegation.get("model"))
    custom_endpoint = _is_custom_endpoint(delegation)
    if not provider or not model:
        provider, model = None, None
    effort = _clean_effort(expand(delegation.get("reasoning_effort")))
    return {
        "provider": provider,
        "model": model,
        "reasoning_effort": effort,
        "custom_endpoint": custom_endpoint,
    }


def _parse_optional_id(raw: Any, field: str) -> Optional[str]:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise DelegationDefaultsError(
            f"'{field}' must be a string or null.",
            400,
            "invalid_model",
        )
    text = raw.strip()
    if not text:
        return None
    if len(text) > MAX_ID_LENGTH or any(ord(ch) < 32 for ch in text):
        raise DelegationDefaultsError(
            f"'{field}' is not a valid identifier.",
            400,
            "invalid_model",
        )
    return text


def parse_requested_defaults(body: Any) -> dict[str, Optional[str]]:
    """Validate a write payload for delegation defaults.

    Accepts all four combinations:
    - both ``provider`` and ``model`` empty/null (inherit parent agent model), or
      both non-empty valid IDs;
    - ``reasoning_effort`` empty/null (inherit parent effort), or a valid Hermes
      effort level.
    """
    if not isinstance(body, dict):
        raise DelegationDefaultsError(
            "Send delegation defaults as a JSON object.",
            400,
            "invalid_payload",
        )

    provider = _parse_optional_id(body.get("provider"), "provider")
    model = _parse_optional_id(body.get("model"), "model")
    if bool(provider) != bool(model):
        raise DelegationDefaultsError(
            "Specify both 'provider' and 'model', or leave both empty to inherit the parent agent model.",
            400,
            "incomplete_model",
        )

    raw_effort = body.get("reasoning_effort")
    effort: Optional[str]
    if raw_effort is None:
        effort = None
    elif isinstance(raw_effort, str):
        trimmed = raw_effort.strip().lower()
        if not trimmed:
            effort = None
        elif trimmed in VALID_EFFORTS:
            effort = trimmed
        else:
            allowed = ", ".join(VALID_EFFORTS)
            raise DelegationDefaultsError(
                f"Invalid 'reasoning_effort'. Expected one of: {allowed}.",
                400,
                "invalid_reasoning_effort",
            )
    else:
        raise DelegationDefaultsError(
            "'reasoning_effort' must be a string or null.",
            400,
            "invalid_reasoning_effort",
        )

    return {
        "provider": provider,
        "model": model,
        "reasoning_effort": effort,
    }


def apply_delegation_defaults(
    config: dict[str, Any],
    requested: dict[str, Optional[str]],
) -> dict[str, Any]:
    """Return a copy of ``config`` with updated ``delegation`` default keys.

    Preserves every unrelated ``delegation`` key and clears stale provider-specific
    endpoint keys (``base_url``, ``api_mode``, ``api_key``) whenever
    ``delegation.provider`` changes or is cleared back to inherit. Refuses a provider or
    model that would add an environment reference.
    """
    updated = dict(config) if isinstance(config, dict) else {}
    existing_delegation = updated.get("delegation")
    delegation = dict(existing_delegation) if isinstance(existing_delegation, dict) else {}

    old_provider = _clean_id(expand(delegation.get("provider")))
    kept: dict[str, Optional[str]] = {}
    for field in ("provider", "model"):
        name = requested[field]
        kept[field] = None if name is None else stored_form(name, [delegation.get(field)])
        if name is not None and kept[field] is None:
            raise DelegationDefaultsError(
                f"'{field}' cannot hold a new environment reference.",
                400,
                "invalid_model",
            )
    new_provider = kept["provider"]
    new_model = kept["model"]
    new_effort = requested["reasoning_effort"]

    if new_provider is not None and new_model is not None:
        # Clear stale provider-specific endpoint keys only when replacing a different
        # previously-configured provider (never drop a custom endpoint unless explicitly
        # switching away from a previous provider or overriding with a named provider).
        if old_provider is not None and old_provider.lower() != expand(new_provider).strip().lower():
            for stale_key in STALE_PROVIDER_KEYS:
                delegation.pop(stale_key, None)
        elif old_provider is None and _is_custom_endpoint(delegation):
            for stale_key in STALE_PROVIDER_KEYS:
                delegation.pop(stale_key, None)
        delegation["provider"] = new_provider
        delegation["model"] = new_model
    else:
        if old_provider is not None:
            for stale_key in STALE_PROVIDER_KEYS:
                delegation.pop(stale_key, None)
            delegation.pop("provider", None)
            delegation.pop("model", None)
        else:
            # No provider was configured (e.g. a custom-endpoint setup with model/base_url/api_key):
            # leave existing model and endpoint keys intact.
            delegation.pop("provider", None)

    if new_effort is not None:
        delegation["reasoning_effort"] = new_effort
    else:
        delegation.pop("reasoning_effort", None)

    if delegation:
        updated["delegation"] = delegation
    else:
        updated.pop("delegation", None)
    return updated


# --------------------------------------------------------------------------- Hermes access


def _is_managed_readonly(hermes_config: Any) -> bool:
    """Detect managed-install / read-only configuration guards exposed by Hermes."""
    env_flag = os.environ.get("HERMES_MANAGED_CONFIG", "").strip().lower()
    if env_flag in ("1", "true", "yes", "readonly", "read-only"):
        return True
    for attr in (
        "is_managed",
        "user_config_ignored",
        "is_managed_config",
        "is_config_read_only",
        "is_managed_install",
    ):
        fn = getattr(hermes_config, attr, None)
        if callable(fn):
            try:
                if fn():
                    return True
            except Exception:
                pass
    can_write_fn = getattr(hermes_config, "is_config_writable", None)
    if callable(can_write_fn):
        try:
            if not can_write_fn():
                return True
        except Exception:
            pass
    return False


class HermesConfigAccess:
    """Profile-scoped access to Hermes configuration, imported only when used."""

    def read_delegation(self) -> dict[str, Any]:
        delegation = config_in_use(stored_config()).get("delegation")
        return dict(delegation) if isinstance(delegation, dict) else {}

    def write_delegation(self, requested: dict[str, Optional[str]]) -> dict[str, Any]:
        from hermes_cli.config import save_config

        with config_lock():
            config = stored_config()
            updated = apply_delegation_defaults(config_in_use(config), requested)
            replace_setting(config, updated, "delegation")
            save_config(config)
            return self.read_delegation()

    def can_write(self) -> bool:
        try:
            from hermes_cli import config as hermes_config
        except Exception:
            return False
        if not (
            callable(getattr(hermes_config, "load_config", None))
            and callable(getattr(hermes_config, "save_config", None))
        ):
            return False
        return not _is_managed_readonly(hermes_config)


def _defaults_payload(access: Any, delegation: Any) -> dict[str, Any]:
    pub = public_defaults(delegation)
    return {
        "api_version": API_VERSION,
        "provider": pub["provider"],
        "model": pub["model"],
        "reasoning_effort": pub["reasoning_effort"],
        "writable": bool(access.can_write()),
        "custom_endpoint": bool(pub["custom_endpoint"]),
    }


def read_delegation_defaults(access: Any = None) -> dict[str, Any]:
    """Read the profile's sub-agent default model and reasoning effort."""
    cfg_access = access if access is not None else HermesConfigAccess()
    return _defaults_payload(cfg_access, cfg_access.read_delegation())


def write_delegation_defaults(payload: Any, access: Any = None) -> dict[str, Any]:
    """Validate and store the profile's sub-agent default model and reasoning effort."""
    cfg_access = access if access is not None else HermesConfigAccess()
    requested = parse_requested_defaults(payload)
    if not cfg_access.can_write():
        raise DelegationDefaultsError(
            "Sub-agent defaults cannot be saved. The host's configuration is managed or read-only.",
            409,
            "delegation_write_readonly",
        )
    try:
        stored = cfg_access.write_delegation(requested)
    except DelegationDefaultsError:
        raise
    except Exception as exc:
        logger.warning(
            "iris-gateway-bridge: delegation defaults could not be saved: %s",
            type(exc).__name__,
        )
        raise DelegationDefaultsError(
            "Sub-agent defaults could not be saved. The host's configuration may be managed or read-only.",
            409,
            "delegation_write_failed",
        ) from exc
    return answer_as_sent(_defaults_payload(cfg_access, stored), requested)


# --------------------------------------------------------------------------- HTTP handlers


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status)
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(
            status=status,
            text=json.dumps(payload),
            body=json.dumps(payload).encode(),
        )


def _error(message: str, status: int, code: str) -> Any:
    return _json(
        {"error": {"message": message, "type": "iris_bridge_error", "code": code}},
        status,
    )


def _denied(adapter: Any, request: Any) -> Any:
    """The gateway's own bearer check; refuse when it is missing rather than serve unauthenticated."""
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    return check(request)


async def handle_get_defaults(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        payload = await asyncio.to_thread(read_delegation_defaults, access)
    except Exception as exc:
        logger.warning(
            "iris-gateway-bridge: delegation defaults could not be read: %s",
            type(exc).__name__,
        )
        return _error("Sub-agent defaults could not be read.", 500, "delegation_read_failed")
    return _json(payload)


async def handle_put_defaults(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return _error("The request body is not JSON.", 400, "invalid_json")
    try:
        payload = await asyncio.to_thread(write_delegation_defaults, body, access)
    except DelegationDefaultsError as exc:
        return _error(exc.message, exc.status, exc.code)
    return _json(payload)


# --------------------------------------------------------------------------- installation


def install_routes(adapter_cls: Any, access: Any = None) -> bool:
    """Register GET/PUT ``/api/iris/delegation/defaults`` through ``_http_route_table``."""
    if adapter_cls is None:
        return False
    table = adapter_cls.__dict__.get("_http_route_table")
    if not callable(table):
        logger.warning(
            "iris-gateway-bridge: route table layout changed upstream; delegation defaults routes skipped"
        )
        return False
    if getattr(table, "_iris_delegation_defaults_patched", False):
        return True
    config = access if access is not None else HermesConfigAccess()

    @functools.wraps(table)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(table(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}

        async def _get_defaults(request: Any, __adapter: Any = self) -> Any:
            return await handle_get_defaults(__adapter, request, config)

        async def _put_defaults(request: Any, __adapter: Any = self) -> Any:
            return await handle_put_defaults(__adapter, request, config)

        _get_defaults.__name__ = "iris_handle_get_delegation_defaults"
        _put_defaults.__name__ = "iris_handle_put_delegation_defaults"
        for method, path, handler in (
            ("GET", DEFAULTS_ROUTE, _get_defaults),
            ("PUT", DEFAULTS_ROUTE, _put_defaults),
        ):
            if (method, path) not in taken:
                routes.append((method, path, handler))
        return routes

    _wrapped_route_table._iris_delegation_defaults_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
