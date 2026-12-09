"""Native Hermes credential-pool listing, priority switching, and cooldown reset for Iris.

Routes (all behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET  /api/iris/credential-pool``                         list providers with pooled credentials
- ``POST /api/iris/credential-pool/{provider_id}/priority``  reorder a credential (0 = active)
- ``POST /api/iris/credential-pool/{provider_id}/reset``     clear cooldown / exhaustion status

Design rules:

- Delegates directly to Hermes's own ``agent.credential_pool`` helpers; imported lazily so an
  upstream rename degrades this feature without affecting the gateway.
- Zero secrets ever leave the host. Credential rows are rebuilt from an explicit allow-list
  (id, label, auth_type, priority, source, active, status, status_text, model_cooldowns).
  API keys, access tokens, refresh tokens, and token previews are never read or serialized.
- Fail closed when the gateway's bearer-token check is unavailable.
"""

from __future__ import annotations

import asyncio
import base64
import functools
import json
import logging
import math
import time
from types import SimpleNamespace
from typing import Any, Callable, Iterable, Optional

logger = logging.getLogger(__name__)

BRIDGE_API_VERSION = 1
ROUTE_PREFIX = "/api/iris/credential-pool"
MAX_PRIORITY = 1000


# --------------------------------------------------------------------------- pure helpers


def _text(value: Any, limit: int = 200) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = value.strip()
    return cleaned[:limit] if cleaned else ""


def _redact(value: Any, redactor: Optional[Callable[[str], str]] = None, limit: int = 300) -> Optional[str]:
    text = _text(value, limit=limit) if isinstance(value, str) else (_text(str(value), limit=limit) if value else "")
    if not text:
        return None
    if redactor is not None:
        try:
            text = _text(str(redactor(text)), limit=limit)
        except Exception:
            return None
    return text or None


def display_source(source: Any) -> str:
    raw = _text(source, limit=120)
    return raw.split(":", 1)[1] if raw.startswith("manual:") else raw


def _jwt_email(token: Any) -> Optional[str]:
    """Decode only the unverified OIDC payload email claim locally; never returns the token."""
    if not isinstance(token, str) or token.count(".") < 2:
        return None
    part = token.split(".")[1]
    if not part or len(part) > 16384:
        return None
    part += "=" * (-len(part) % 4)
    try:
        claims = json.loads(base64.urlsafe_b64decode(part).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(claims, dict):
        return None
    direct = claims.get("email")
    if isinstance(direct, str) and "@" in direct and direct.strip():
        return _text(direct, limit=160)
    profile = claims.get("https://api.openai.com/profile")
    if isinstance(profile, dict):
        nested = profile.get("email")
        if isinstance(nested, str) and "@" in nested and nested.strip():
            return _text(nested, limit=160)
    return None


def extract_entry_email(entry: Any) -> Optional[str]:
    """Best-effort account email from entry metadata or OAuth JWT claims (never returns secrets)."""
    extra = getattr(entry, "extra", None)
    if isinstance(extra, dict):
        for key in ("email", "account_email", "user_email"):
            val = extra.get(key)
            if isinstance(val, str) and "@" in val and val.strip():
                return _text(val, limit=160)
    for attr in ("access_token", "api_key"):
        found = _jwt_email(getattr(entry, attr, None))
        if found:
            return found
    return None


def active_model_cooldowns(entry: Any, now: Optional[float] = None) -> list[dict[str, Any]]:
    """Active per-model cooldowns sorted soonest-first."""
    current = time.time() if now is None else float(now)
    raw = getattr(entry, "model_cooldowns", None)
    if not isinstance(raw, dict):
        return []
    out: list[dict[str, Any]] = []
    for model, until in raw.items():
        if isinstance(until, bool) or not isinstance(until, (int, float)):
            continue
        if not math.isfinite(until) or until <= current:
            continue
        name = _text(str(model), limit=120)
        if name:
            out.append({
                "model": name,
                "remaining_seconds": max(1, int(math.ceil(float(until) - current))),
            })
    out.sort(key=lambda item: item["remaining_seconds"])
    return out


def sanitize_credential(
    entry: Any,
    *,
    active_id: Optional[str],
    status_text: Optional[str] = None,
    redactor: Optional[Callable[[str], str]] = None,
    now: Optional[float] = None,
) -> Optional[dict[str, Any]]:
    """Rebuild one credential row from an explicit allow-list. No secret fields are ever touched."""
    cid = _text(getattr(entry, "id", None), limit=120)
    if not cid:
        return None
    raw_status = _text(getattr(entry, "last_status", None), limit=40).lower() or "ok"
    if raw_status not in ("ok", "exhausted", "dead"):
        raw_status = "ok"
    raw_priority = getattr(entry, "priority", 0)
    priority = int(raw_priority) if isinstance(raw_priority, int) and not isinstance(raw_priority, bool) else 0
    return {
        "id": cid,
        "label": _redact(getattr(entry, "label", None), redactor, limit=160) or cid,
        "email": extract_entry_email(entry),
        "auth_type": _text(getattr(entry, "auth_type", None), limit=40) or "unknown",
        "priority": max(0, priority),
        "source": display_source(getattr(entry, "source", None)) or None,
        "active": bool(active_id is not None and cid == active_id),
        "status": raw_status,
        "status_text": _redact(status_text, redactor, limit=240),
        "model_cooldowns": active_model_cooldowns(entry, now=now),
    }


def build_provider_pool_row(
    provider_id: str,
    name: str,
    strategy: str,
    entries: Iterable[Any],
    *,
    active_id: Optional[str],
    status_formatter: Optional[Callable[[Any], str]] = None,
    redactor: Optional[Callable[[str], str]] = None,
    now: Optional[float] = None,
) -> Optional[dict[str, Any]]:
    creds: list[dict[str, Any]] = []
    for entry in entries:
        text = ""
        if status_formatter is not None:
            try:
                text = str(status_formatter(entry) or "").strip()
            except Exception:
                text = ""
        row = sanitize_credential(
            entry,
            active_id=active_id,
            status_text=text or None,
            redactor=redactor,
            now=now,
        )
        if row is not None:
            creds.append(row)
    if not creds:
        return None
    creds.sort(key=lambda item: (item["priority"], item["id"]))
    return {
        "id": _text(provider_id, limit=120).lower(),
        "name": _text(name, limit=160) or _text(provider_id, limit=120),
        "strategy": _text(strategy, limit=40) or "fill_first",
        "active_id": active_id,
        "credentials": creds,
    }


# --------------------------------------------------------------------------- Hermes access (lazy)


class HermesPoolAccess:
    """Lazy, failure-tolerant access to Hermes's native credential pool helpers."""

    def redactor(self) -> Optional[Callable[[str], str]]:
        try:
            from agent.redact import redact_sensitive_text

            return lambda text: redact_sensitive_text(text, force=True)
        except Exception:
            return None

    def available(self) -> bool:
        try:
            from agent.credential_pool import load_pool

            return callable(load_pool)
        except Exception:
            return False

    def provider_catalog(self) -> list[tuple[str, str]]:
        """Ordered ``(provider_id, display_name)`` pairs to inspect for pooled credentials."""
        names: dict[str, str] = {}
        try:
            from hermes_cli.auth import canonical_registry_rows

            for pid, cfg in canonical_registry_rows():
                key = str(pid).strip().lower()
                if key:
                    names[key] = str(getattr(cfg, "name", key) or key)
        except Exception:
            try:
                from hermes_cli.auth import PROVIDER_REGISTRY

                for pid, cfg in dict(PROVIDER_REGISTRY).items():
                    key = str(pid).strip().lower()
                    if key:
                        names[key] = str(getattr(cfg, "name", key) or key)
            except Exception:
                pass
        try:
            from hermes_cli import auth as auth_mod

            store = auth_mod._load_auth_store()
            cp = store.get("credential_pool") if isinstance(store, dict) else None
            if isinstance(cp, dict):
                for pid in cp.keys():
                    key = str(pid).strip().lower()
                    if key and key not in names:
                        names[key] = key
        except Exception:
            pass
        try:
            from agent.credential_pool import list_custom_pool_providers

            for pid in list_custom_pool_providers():
                key = str(pid).strip().lower()
                if key and key not in names:
                    names[key] = key
        except Exception:
            pass
        if "openrouter" not in names:
            names["openrouter"] = "OpenRouter"
        return sorted(names.items(), key=lambda item: item[0])

    def load_pool(self, provider_id: str) -> Any:
        from agent.credential_pool import load_pool

        return load_pool(provider_id)

    def strategy(self, provider_id: str) -> str:
        try:
            from agent.credential_pool import get_pool_strategy

            return str(get_pool_strategy(provider_id) or "fill_first")
        except Exception:
            return "fill_first"

    def status_formatter(self) -> Optional[Callable[[Any], str]]:
        try:
            from hermes_cli.auth_commands import _format_exhausted_status

            return _format_exhausted_status if callable(_format_exhausted_status) else None
        except Exception:
            return None

    def is_free_tier_only(self, provider_id: str, entries: list[Any]) -> bool:
        if provider_id != "nous" or not entries:
            return False
        try:
            from hermes_cli.anon_auth import is_guest_state

            return all(is_guest_state(getattr(e, "extra", None)) for e in entries)
        except Exception:
            return False


def _snapshot_provider(access: Any, provider_id: str, name: Optional[str] = None) -> Optional[dict[str, Any]]:
    pool = access.load_pool(provider_id)
    entries = list(pool.entries() or [])
    if not entries or access.is_free_tier_only(provider_id, entries):
        return None
    current = pool.peek()
    active_id = _text(getattr(current, "id", None), limit=120) or None
    display_name = name
    if not display_name:
        catalog = dict(access.provider_catalog())
        display_name = catalog.get(provider_id, provider_id)
    return build_provider_pool_row(
        provider_id,
        display_name,
        access.strategy(provider_id),
        entries,
        active_id=active_id,
        status_formatter=access.status_formatter(),
        redactor=access.redactor(),
    )


def collect_pools(access: Any) -> dict[str, Any]:
    """The ``GET /api/iris/credential-pool`` payload. Blocking: call from a worker thread."""
    available = bool(access.available())
    if not available:
        return {"bridge": {"version": BRIDGE_API_VERSION, "available": False}, "providers": []}
    rows: list[dict[str, Any]] = []
    for pid, name in access.provider_catalog():
        try:
            row = _snapshot_provider(access, pid, name)
        except Exception as exc:
            logger.debug("iris-gateway-bridge: credential pool read skipped for %s: %s", pid, type(exc).__name__)
            continue
        if row is not None:
            rows.append(row)
    # Multi-account pools first (what the user switches between), then alphabetical.
    rows.sort(key=lambda item: (0 if len(item["credentials"]) > 1 else 1, item["id"]))
    return {"bridge": {"version": BRIDGE_API_VERSION, "available": True}, "providers": rows}


def move_credential_priority(access: Any, provider_id: str, credential_id: str, priority: int) -> dict[str, Any]:
    """Move ``credential_id`` to ``priority`` (0 = active under fill_first) and return updated row."""
    pool = access.load_pool(provider_id)
    if not list(pool.entries() or []):
        raise KeyError(f"No pooled credentials found for provider '{provider_id}'.")
    moved = pool.move_entry(credential_id, priority)
    if moved is None:
        raise LookupError(f"No credential '{credential_id}' found for provider '{provider_id}'.")
    row = _snapshot_provider(access, provider_id)
    if row is None:
        raise KeyError(f"No pooled credentials found for provider '{provider_id}'.")
    return {"bridge": {"version": BRIDGE_API_VERSION}, "provider": row}


def reset_provider_pool(access: Any, provider_id: str, credential_id: Optional[str] = None) -> dict[str, Any]:
    """Clear exhaustion / cooldown status for one credential or all credentials of ``provider_id``."""
    pool = access.load_pool(provider_id)
    if not list(pool.entries() or []):
        raise KeyError(f"No pooled credentials found for provider '{provider_id}'.")
    if credential_id:
        cleared = pool.reset_status(credential_id)
        if cleared is None:
            raise LookupError(f"No credential '{credential_id}' found for provider '{provider_id}'.")
    else:
        pool.reset_statuses()
    row = _snapshot_provider(access, provider_id)
    if row is None:
        raise KeyError(f"No pooled credentials found for provider '{provider_id}'.")
    return {"bridge": {"version": BRIDGE_API_VERSION}, "provider": row}


def rename_credential_label(access: Any, provider_id: str, credential_id: str, label: str) -> dict[str, Any]:
    """Update the human label of ``credential_id`` and persist through Hermes's own pool lock."""
    cleaned = _text(label, limit=120)
    if not cleaned:
        raise ValueError("Account label cannot be empty.")
    pool = access.load_pool(provider_id)
    entries = list(pool.entries() or [])
    if not entries:
        raise KeyError(f"No pooled credentials found for provider '{provider_id}'.")
    target = next((e for e in entries if getattr(e, "id", None) == credential_id), None)
    if target is None:
        raise LookupError(f"No credential '{credential_id}' found for provider '{provider_id}'.")
    rename_fn = getattr(pool, "rename_entry", None)
    if callable(rename_fn):
        rename_fn(credential_id, cleaned)
    else:
        adopt_fn = getattr(pool, "_adopt", None)
        lock = getattr(pool, "_lock", None)
        if not callable(adopt_fn):
            raise RuntimeError("Credential pool does not support renaming on this gateway.")
        if lock is not None:
            with lock:
                adopt_fn(target, label=cleaned, persist=True)
        else:
            adopt_fn(target, label=cleaned, persist=True)
    row = _snapshot_provider(access, provider_id)
    if row is None:
        raise KeyError(f"No pooled credentials found for provider '{provider_id}'.")
    return {"bridge": {"version": BRIDGE_API_VERSION}, "provider": row}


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
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    return check(request)


async def handle_list(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        payload = await asyncio.to_thread(collect_pools, access)
    except Exception:
        logger.exception("iris-gateway-bridge: credential pool list failed")
        return _error("Failed to read credential pools.", 500, "credential_pool_list_failed")
    return _json(payload)


async def handle_set_priority(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    if not access.available():
        return _error("Native credential pool is not available on this gateway.", 501, "pool_unavailable")
    provider_id = _text(request.match_info.get("provider_id"), limit=120).lower()
    if not provider_id:
        return _error("Missing provider id.", 400, "invalid_provider_id")
    try:
        body = await request.json()
    except Exception:
        return _error("Request body must be JSON.", 400, "invalid_json")
    if not isinstance(body, dict):
        return _error("Request body must be a JSON object.", 400, "invalid_json")
    credential_id = _text(body.get("credential_id"), limit=120)
    if not credential_id:
        return _error("Missing credential_id.", 400, "invalid_credential_id")
    raw_priority = body.get("priority", 0)
    if isinstance(raw_priority, bool) or not isinstance(raw_priority, int) or raw_priority < 0 or raw_priority > MAX_PRIORITY:
        return _error("priority must be a non-negative integer.", 400, "invalid_priority")
    try:
        payload = await asyncio.to_thread(move_credential_priority, access, provider_id, credential_id, raw_priority)
    except KeyError as exc:
        return _error(str(exc), 404, "unknown_provider")
    except LookupError as exc:
        return _error(str(exc), 404, "unknown_credential")
    except Exception as exc:
        logger.warning("iris-gateway-bridge: priority update failed for %s: %s", provider_id, type(exc).__name__)
        return _error("Failed to update credential priority.", 500, "priority_update_failed")
    return _json(payload)


async def handle_reset(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    if not access.available():
        return _error("Native credential pool is not available on this gateway.", 501, "pool_unavailable")
    provider_id = _text(request.match_info.get("provider_id"), limit=120).lower()
    if not provider_id:
        return _error("Missing provider id.", 400, "invalid_provider_id")
    credential_id: Optional[str] = None
    try:
        body = await request.json()
        if isinstance(body, dict):
            credential_id = _text(body.get("credential_id"), limit=120) or None
    except Exception:
        credential_id = None
    try:
        payload = await asyncio.to_thread(reset_provider_pool, access, provider_id, credential_id)
    except KeyError as exc:
        return _error(str(exc), 404, "unknown_provider")
    except LookupError as exc:
        return _error(str(exc), 404, "unknown_credential")
    except Exception as exc:
        logger.warning("iris-gateway-bridge: cooldown reset failed for %s: %s", provider_id, type(exc).__name__)
        return _error("Failed to reset credential cooldown.", 500, "pool_reset_failed")
    return _json(payload)


async def handle_set_label(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    if not access.available():
        return _error("Native credential pool is not available on this gateway.", 501, "pool_unavailable")
    provider_id = _text(request.match_info.get("provider_id"), limit=120).lower()
    if not provider_id:
        return _error("Missing provider id.", 400, "invalid_provider_id")
    try:
        body = await request.json()
    except Exception:
        return _error("Request body must be JSON.", 400, "invalid_json")
    if not isinstance(body, dict):
        return _error("Request body must be a JSON object.", 400, "invalid_json")
    credential_id = _text(body.get("credential_id"), limit=120)
    if not credential_id:
        return _error("Missing credential_id.", 400, "invalid_credential_id")
    label = _text(body.get("label"), limit=120)
    if not label:
        return _error("Account label cannot be empty.", 400, "invalid_label")
    try:
        payload = await asyncio.to_thread(rename_credential_label, access, provider_id, credential_id, label)
    except ValueError as exc:
        return _error(str(exc), 400, "invalid_label")
    except KeyError as exc:
        return _error(str(exc), 404, "unknown_provider")
    except LookupError as exc:
        return _error(str(exc), 404, "unknown_credential")
    except Exception as exc:
        logger.warning("iris-gateway-bridge: label update failed for %s: %s", provider_id, type(exc).__name__)
        return _error("Failed to rename credential.", 500, "label_update_failed")
    return _json(payload)


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", ROUTE_PREFIX, handle_list),
    ("POST", f"{ROUTE_PREFIX}/{{provider_id}}/priority", handle_set_priority),
    ("POST", f"{ROUTE_PREFIX}/{{provider_id}}/reset", handle_reset),
    ("POST", f"{ROUTE_PREFIX}/{{provider_id}}/label", handle_set_label),
)


def _bind(handler: Callable[..., Any], adapter: Any, access: Any) -> Callable[[Any], Any]:
    async def _route(request: Any) -> Any:
        return await handler(adapter, request, access)

    _route.__name__ = f"iris_{handler.__name__}"
    return _route


def install_routes(adapter_cls: Any, access: Any = None) -> bool:
    """Extend the adapter's route table idempotently. Mirrored under ``/p/<profile>``."""
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; credential pool routes skipped")
        return False
    if getattr(orig, "_iris_credential_pool_patched", False):
        return True
    shared_access = access if access is not None else HermesPoolAccess()

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self, shared_access)))
        return routes

    _wrapped_route_table._iris_credential_pool_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
