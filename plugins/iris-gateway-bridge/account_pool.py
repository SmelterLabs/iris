"""Stock Hermes credential-pool listing, priority switching, and cooldown reset for Iris.

Exposes three authenticated routes on ``APIServerAdapter`` (automatically mirrored
under ``/p/<profile>/...`` by Hermes's profile-prefix middleware):

- ``GET  /api/iris/auth/pool``                         list pooled credentials per provider (redacted)
- ``POST /api/iris/auth/pool/{provider}/priority``     promote one credential to priority 0 (active)
- ``POST /api/iris/auth/pool/{provider}/reset``        clear cooldown / exhaustion status for a provider

Security rules:
- Every route requires the gateway's bearer-token check (fail-closed if missing).
- Responses rebuild entries strictly from an allow-list of display fields; tokens, keys,
  and raw error payloads are never returned.
"""

from __future__ import annotations

import asyncio
import base64
import functools
import json
import logging
import threading
import time
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)
_POOL_WRITE_LOCK = threading.Lock()

BRIDGE_API_VERSION = 1
ROUTE_PREFIX = "/api/iris/auth/pool"

PROVIDER_NAMES: dict[str, str] = {
    "claude-subscription-directsdk-experimental": "Claude Subscription",
    "claude-subscription": "Claude Subscription",
    "anthropic": "Anthropic",
    "openai-codex": "ChatGPT / Codex",
    "openai": "OpenAI",
    "antigravity-subscription-directsdk": "Antigravity",
    "google": "Google Gemini",
    "gemini": "Google Gemini",
    "xai-oauth": "xAI Grok",
    "xai": "xAI",
    "deepseek": "DeepSeek",
    "minimax": "MiniMax",
    "nous": "Nous Portal",
    "zai": "Z.AI / GLM",
}


def _json(data: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(data, status=status)
    except Exception:
        return {"status": status, "body": json.dumps(data)}


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "code": code}}, status=status)


def _denied(adapter: Any, request: Any) -> Any:
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway authentication check is unavailable.", 503, "auth_unavailable")
    err = check(request)
    if err is not None:
        return err
    return None


def _provider_display_name(provider_id: str) -> str:
    if provider_id in PROVIDER_NAMES:
        return PROVIDER_NAMES[provider_id]
    return provider_id.replace("-", " ").replace("_", " ").title()


def _jwt_email_hint(token: Any) -> Optional[str]:
    """Extract only the non-secret email claim from an OAuth JWT payload, if present."""
    if not isinstance(token, str) or token.count(".") < 2:
        return None
    try:
        payload_b64 = token.split(".")[1]
        payload_b64 += "=" * (-len(payload_b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(payload_b64.encode("ascii")).decode("utf-8"))
        if not isinstance(payload, dict):
            return None
        profile = payload.get("https://api.openai.com/profile")
        email = (
            (profile.get("email") if isinstance(profile, dict) else None)
            or payload.get("email")
        )
        if isinstance(email, str) and "@" in email and len(email.strip()) <= 160:
            return email.strip()
    except Exception:
        return None
    return None


def _sanitize_entry(raw: Any, index: int) -> Optional[dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    entry_id = str(raw.get("id") or "").strip()
    if not entry_id:
        return None
    raw_label = str(raw.get("label") or raw.get("email") or raw.get("account_email") or entry_id).strip()
    if raw_label.lower() in ("device_code", "oauth", "default", entry_id.lower()):
        hint = _jwt_email_hint(raw.get("access_token"))
        label = hint or raw_label
    else:
        label = raw_label
    auth_type = str(raw.get("auth_type") or raw.get("kind") or "other").strip().lower()
    raw_prio = raw.get("priority")
    priority = raw_prio if isinstance(raw_prio, int) and not isinstance(raw_prio, bool) else index

    last_status = str(raw.get("last_status") or "").strip().lower()
    error_code = raw.get("last_error_code")
    error_reason = str(raw.get("last_error_reason") or "").strip()

    status = "ready"
    status_detail: Optional[str] = None
    if last_status in ("rate_limited", "cooldown", "throttled"):
        status = "cooldown"
        status_detail = error_reason or "Rate limited"
    elif last_status in ("exhausted", "quota_exceeded", "out_of_quota"):
        status = "exhausted"
        status_detail = error_reason or "Quota exhausted"
    elif last_status and last_status not in ("ok", "ready", "none", "healthy"):
        status = "error"
        code_suffix = f" ({error_code})" if error_code else ""
        status_detail = f"{last_status.replace('_', ' ')}{code_suffix}"

    req_count = raw.get("request_count")
    request_count = req_count if isinstance(req_count, int) and not isinstance(req_count, bool) else 0

    return {
        "id": entry_id,
        "label": label[:160],
        "auth_type": auth_type,
        "priority": priority,
        "active": priority == 0,
        "status": status,
        "status_detail": status_detail[:120] if status_detail else None,
        "request_count": request_count,
    }


def _sorted_sanitized_entries(raw_entries: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_entries, list):
        return []
    cleaned = [item for idx, raw in enumerate(raw_entries) if (item := _sanitize_entry(raw, idx)) is not None]
    cleaned.sort(key=lambda e: (e["priority"], e["label"].lower()))
    for idx, item in enumerate(cleaned):
        item["active"] = idx == 0
    return cleaned


def _load_hermes_auth() -> tuple[Any, Any]:
    from hermes_cli import auth as hermes_auth

    read_fn = getattr(hermes_auth, "read_credential_pool", None)
    write_fn = getattr(hermes_auth, "write_credential_pool", None)
    if not callable(read_fn) or not callable(write_fn):
        raise RuntimeError("Hermes credential pool helpers are not available in this version.")
    return read_fn, write_fn


def list_pool_payload(read_pool: Optional[Callable[..., Any]] = None) -> dict[str, Any]:
    if read_pool is None:
        read_pool, _ = _load_hermes_auth()
    raw_pool = read_pool()
    if not isinstance(raw_pool, dict):
        raw_pool = {}
    providers: list[dict[str, Any]] = []
    for provider_id, raw_entries in raw_pool.items():
        if not isinstance(provider_id, str) or not provider_id.strip():
            continue
        accounts = _sorted_sanitized_entries(raw_entries)
        if not accounts:
            continue
        providers.append(
            {
                "provider": provider_id,
                "name": _provider_display_name(provider_id),
                "accounts": accounts,
            }
        )
    # Multi-account providers first, then alphabetical.
    providers.sort(key=lambda p: (0 if len(p["accounts"]) > 1 else 1, p["name"].lower()))
    return {
        "bridge_api_version": BRIDGE_API_VERSION,
        "providers": providers,
    }


def promote_credential(
    provider_id: str,
    credential_id: str,
    read_pool: Optional[Callable[..., Any]] = None,
    write_pool: Optional[Callable[..., Any]] = None,
) -> dict[str, Any]:
    if read_pool is None or write_pool is None:
        r_fn, w_fn = _load_hermes_auth()
        read_pool = read_pool or r_fn
        write_pool = write_pool or w_fn

    with _POOL_WRITE_LOCK:
        raw_entries = read_pool(provider_id)
        if not isinstance(raw_entries, list) or not raw_entries:
            raise KeyError(f"No credential pool found for provider '{provider_id}'.")

        entries = [dict(e) for e in raw_entries if isinstance(e, dict)]
        if not any(str(e.get("id") or "").strip() == credential_id for e in entries):
            raise KeyError(f"Credential '{credential_id}' not found in provider '{provider_id}'.")

        ordered = sorted(
            enumerate(entries),
            key=lambda pair: (
                0 if str(pair[1].get("id") or "").strip() == credential_id else 1,
                pair[1].get("priority") if isinstance(pair[1].get("priority"), int) else 999,
                pair[0],
            ),
        )
        updated: list[dict[str, Any]] = []
        for new_prio, (_, entry) in enumerate(ordered):
            entry["priority"] = new_prio
            updated.append(entry)

        persisted = write_pool(provider_id, updated)
    return {
        "bridge_api_version": BRIDGE_API_VERSION,
        "provider": provider_id,
        "name": _provider_display_name(provider_id),
        "accounts": _sorted_sanitized_entries(persisted),
    }


def reset_provider_cooldowns(
    provider_id: str,
    read_pool: Optional[Callable[..., Any]] = None,
    write_pool: Optional[Callable[..., Any]] = None,
) -> dict[str, Any]:
    if read_pool is None or write_pool is None:
        r_fn, w_fn = _load_hermes_auth()
        read_pool = read_pool or r_fn
        write_pool = write_pool or w_fn

    with _POOL_WRITE_LOCK:
        raw_entries = read_pool(provider_id)
        if not isinstance(raw_entries, list) or not raw_entries:
            raise KeyError(f"No credential pool found for provider '{provider_id}'.")

        now = time.time()
        cleared_ids: list[str] = []
        updated: list[dict[str, Any]] = []
        for raw in raw_entries:
            if not isinstance(raw, dict):
                continue
            entry = dict(raw)
            cid = str(entry.get("id") or "").strip()
            if cid:
                cleared_ids.append(cid)
            for field in (
                "last_status",
                "last_status_at",
                "last_error_code",
                "last_error_reason",
                "last_error_message",
                "last_error_reset_at",
                "cooldown_until",
            ):
                if field in entry:
                    entry[field] = None
            entry["status_cleared_at"] = now
            updated.append(entry)

        persisted = write_pool(provider_id, updated, status_cleared_ids=cleared_ids)
    return {
        "bridge_api_version": BRIDGE_API_VERSION,
        "provider": provider_id,
        "name": _provider_display_name(provider_id),
        "accounts": _sorted_sanitized_entries(persisted),
    }


def rename_credential(
    provider_id: str,
    credential_id: str,
    new_label: str,
    read_pool: Optional[Callable[..., Any]] = None,
    write_pool: Optional[Callable[..., Any]] = None,
) -> dict[str, Any]:
    cleaned = new_label.strip()
    if not cleaned:
        raise ValueError("Account label cannot be empty.")
    if len(cleaned) > 120:
        cleaned = cleaned[:120]
    if read_pool is None or write_pool is None:
        r_fn, w_fn = _load_hermes_auth()
        read_pool = read_pool or r_fn
        write_pool = write_pool or w_fn

    with _POOL_WRITE_LOCK:
        raw_entries = read_pool(provider_id)
        if not isinstance(raw_entries, list) or not raw_entries:
            raise KeyError(f"No credential pool found for provider '{provider_id}'.")

        found = False
        updated: list[dict[str, Any]] = []
        for raw in raw_entries:
            if not isinstance(raw, dict):
                continue
            entry = dict(raw)
            if str(entry.get("id") or "").strip() == credential_id:
                entry["label"] = cleaned
                found = True
            updated.append(entry)
        if not found:
            raise KeyError(f"Credential '{credential_id}' not found in provider '{provider_id}'.")

        persisted = write_pool(provider_id, updated)
    return {
        "bridge_api_version": BRIDGE_API_VERSION,
        "provider": provider_id,
        "name": _provider_display_name(provider_id),
        "accounts": _sorted_sanitized_entries(persisted),
    }


def reorder_credentials(
    provider_id: str,
    ordered_ids: list[str],
    read_pool: Optional[Callable[..., Any]] = None,
    write_pool: Optional[Callable[..., Any]] = None,
) -> dict[str, Any]:
    if not ordered_ids:
        raise ValueError("Order list cannot be empty.")
    if read_pool is None or write_pool is None:
        r_fn, w_fn = _load_hermes_auth()
        read_pool = read_pool or r_fn
        write_pool = write_pool or w_fn

    with _POOL_WRITE_LOCK:
        raw_entries = read_pool(provider_id)
        if not isinstance(raw_entries, list) or not raw_entries:
            raise KeyError(f"No credential pool found for provider '{provider_id}'.")

        entries = [dict(e) for e in raw_entries if isinstance(e, dict)]
        rank = {cid.strip(): idx for idx, cid in enumerate(ordered_ids) if isinstance(cid, str) and cid.strip()}
        ordered = sorted(
            enumerate(entries),
            key=lambda pair: (
                rank.get(str(pair[1].get("id") or "").strip(), len(rank) + pair[0]),
                pair[0],
            ),
        )
        updated: list[dict[str, Any]] = []
        for new_prio, (_, entry) in enumerate(ordered):
            entry["priority"] = new_prio
            updated.append(entry)

        persisted = write_pool(provider_id, updated)
    return {
        "bridge_api_version": BRIDGE_API_VERSION,
        "provider": provider_id,
        "name": _provider_display_name(provider_id),
        "accounts": _sorted_sanitized_entries(persisted),
    }


async def handle_list_pool(adapter: Any, request: Any) -> Any:
    denied = _denied(adapter, request)
    if denied is not None:
        return denied
    try:
        return _json(await asyncio.to_thread(list_pool_payload))
    except Exception as exc:
        return _error(f"Could not read credential pool: {exc}", 501, "pool_unavailable")


async def handle_set_priority(adapter: Any, request: Any) -> Any:
    denied = _denied(adapter, request)
    if denied is not None:
        return denied
    provider_id = (request.match_info.get("provider") or "").strip()
    if not provider_id:
        return _error("Missing provider id.", 400, "invalid_provider")
    try:
        body = await request.json()
    except Exception:
        return _error("Invalid JSON body.", 400, "invalid_json")
    cred_id = str(body.get("id") or "").strip() if isinstance(body, dict) else ""
    if not cred_id:
        return _error("Missing credential id.", 400, "invalid_credential_id")
    try:
        return _json(await asyncio.to_thread(promote_credential, provider_id, cred_id))
    except KeyError as exc:
        return _error(str(exc), 404, "not_found")
    except Exception as exc:
        return _error(f"Failed to update credential priority: {exc}", 500, "pool_write_failed")


async def handle_reset_cooldowns(adapter: Any, request: Any) -> Any:
    denied = _denied(adapter, request)
    if denied is not None:
        return denied
    provider_id = (request.match_info.get("provider") or "").strip()
    if not provider_id:
        return _error("Missing provider id.", 400, "invalid_provider")
    try:
        return _json(await asyncio.to_thread(reset_provider_cooldowns, provider_id))
    except KeyError as exc:
        return _error(str(exc), 404, "not_found")
    except Exception as exc:
        return _error(f"Failed to reset cooldowns: {exc}", 500, "pool_reset_failed")


async def handle_rename_credential(adapter: Any, request: Any) -> Any:
    denied = _denied(adapter, request)
    if denied is not None:
        return denied
    provider_id = (request.match_info.get("provider") or "").strip()
    if not provider_id:
        return _error("Missing provider id.", 400, "invalid_provider")
    try:
        body = await request.json()
    except Exception:
        return _error("Invalid JSON body.", 400, "invalid_json")
    cred_id = str(body.get("id") or "").strip() if isinstance(body, dict) else ""
    label = str(body.get("label") or "").strip() if isinstance(body, dict) else ""
    if not cred_id:
        return _error("Missing credential id.", 400, "invalid_credential_id")
    if not label:
        return _error("Account name cannot be empty.", 400, "invalid_label")
    try:
        return _json(await asyncio.to_thread(rename_credential, provider_id, cred_id, label))
    except ValueError as exc:
        return _error(str(exc), 400, "invalid_label")
    except KeyError as exc:
        return _error(str(exc), 404, "not_found")
    except Exception as exc:
        return _error(f"Failed to rename credential: {exc}", 500, "pool_write_failed")


async def handle_reorder_credentials(adapter: Any, request: Any) -> Any:
    denied = _denied(adapter, request)
    if denied is not None:
        return denied
    provider_id = (request.match_info.get("provider") or "").strip()
    if not provider_id:
        return _error("Missing provider id.", 400, "invalid_provider")
    try:
        body = await request.json()
    except Exception:
        return _error("Invalid JSON body.", 400, "invalid_json")
    order = body.get("order") if isinstance(body, dict) else None
    if not isinstance(order, list) or not all(isinstance(x, str) for x in order):
        return _error("Missing or invalid order list.", 400, "invalid_order")
    try:
        return _json(await asyncio.to_thread(reorder_credentials, provider_id, order))
    except ValueError as exc:
        return _error(str(exc), 400, "invalid_order")
    except KeyError as exc:
        return _error(str(exc), 404, "not_found")
    except Exception as exc:
        return _error(f"Failed to reorder credentials: {exc}", 500, "pool_write_failed")


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", ROUTE_PREFIX, handle_list_pool),
    ("POST", f"{ROUTE_PREFIX}/{{provider}}/priority", handle_set_priority),
    ("POST", f"{ROUTE_PREFIX}/{{provider}}/reset", handle_reset_cooldowns),
    ("POST", f"{ROUTE_PREFIX}/{{provider}}/label", handle_rename_credential),
    ("POST", f"{ROUTE_PREFIX}/{{provider}}/order", handle_reorder_credentials),
)


def _bind(handler: Callable[..., Any], adapter: Any) -> Callable[[Any], Any]:
    async def _route(request: Any) -> Any:
        return await handler(adapter, request)

    _route.__name__ = f"iris_{handler.__name__}"
    return _route


def install_routes(adapter_cls: Any) -> bool:
    """Extend the adapter's route table idempotently with Iris account-pool routes."""
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; account pool routes skipped")
        return False
    if getattr(orig, "_iris_account_pool_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self)))
        return routes

    _wrapped_route_table._iris_account_pool_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
