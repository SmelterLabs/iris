"""Whether this gateway's Hermes has an update on ``stable`` and ``main``.

Hermes's web server answers ``/api/hermes/update/check`` only for whichever single channel the
gateway is configured to track; the HTTP API does not expose an update route at all. This
read-only module queries Hermes's own passive ``check_for_updates`` for both ``stable`` and
``main`` using separate per-install, per-channel cache files under
``<HERMES_HOME>/source-checks/`` so neither channel clobbers the other's 24-hour cache or
Hermes's default cache file. It honours ``updates.check: false`` and feeds both
``GET /api/iris/hermes-update`` (HTTP API hosts) and WS
``plugin.iris-gateway-bridge.hermes_update`` (native hosts).
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import hashlib
import inspect
import json
import logging
import os
import re
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Optional

logger = logging.getLogger(__name__)

HERMES_UPDATE_API_VERSION = 1
ROUTE = "/api/iris/hermes-update"
CHANNELS: tuple[str, str] = ("stable", "main")

_SLUG_RE = re.compile(r"[^A-Za-z0-9._-]+")
_UNKNOWN_REASONS = frozenset(
    {
        "disabled",
        "error",
        "failed",
        "network_error",
        "offline",
        "private_branch",
        "timeout",
        "unavailable",
        "unsupported",
        "untracked_branch",
    }
)


def _nonempty_str(value: Any) -> Optional[str]:
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned:
            return cleaned
    return None


def _sanitize_slug(value: Any) -> Optional[str]:
    text = _nonempty_str(value)
    if not text:
        return None
    cleaned = _SLUG_RE.sub("-", text).strip("._-")
    if not cleaned:
        return None
    return cleaned[:48]


def _hermes_home() -> Path:
    for mod_name in ("hermes_constants", "hermes_cli.config"):
        try:
            mod = __import__(mod_name, fromlist=["get_hermes_home"])
            getter = getattr(mod, "get_hermes_home", None)
            if callable(getter):
                home = getter()
                if home:
                    return Path(home)
        except Exception:
            pass
    env_home = os.environ.get("HERMES_HOME", "").strip()
    if env_home:
        return Path(env_home)
    return Path.home() / ".hermes"


def _install_id(source_check_mod: Any, hermes_home: Path) -> str:
    for attr in ("get_install_id", "_install_id", "install_id", "INSTALL_ID"):
        candidate = getattr(source_check_mod, attr, None)
        try:
            raw = candidate() if callable(candidate) else candidate
        except Exception:
            raw = None
        slug = _sanitize_slug(raw)
        if slug:
            return slug

    mod_file = getattr(source_check_mod, "__file__", None)
    if isinstance(mod_file, str) and mod_file.strip():
        try:
            seed = str(Path(mod_file).resolve().parent)
        except OSError:
            seed = mod_file
    else:
        try:
            seed = str(hermes_home.resolve())
        except OSError:
            seed = str(hermes_home)
    return hashlib.sha256(seed.encode("utf-8")).hexdigest()[:12]


def _channel_cache_path(hermes_home: Path, install_id: str, channel: str) -> Path:
    safe_channel = _sanitize_slug(channel) or "channel"
    cache_dir = hermes_home / "source-checks"
    if hermes_home.is_dir():
        with contextlib.suppress(OSError):
            cache_dir.mkdir(parents=True, exist_ok=True)
    return cache_dir / f"iris-{install_id}-{safe_channel}.json"


def _read_hermes_config(config_mod: Any) -> dict[str, Any]:
    for loader_name in ("load_config_readonly", "load_config"):
        loader = getattr(config_mod, loader_name, None)
        if callable(loader):
            try:
                cfg = loader()
                if isinstance(cfg, dict):
                    return cfg
            except Exception:
                pass
    return {}


def _updates_disabled(cfg: dict[str, Any]) -> bool:
    updates = cfg.get("updates")
    return isinstance(updates, dict) and updates.get("check") is False


def _resolve_active_channel(
    cfg: dict[str, Any],
    source_check_mod: Any,
    config_mod: Any,
    raw_statuses: dict[str, dict[str, Any]],
) -> Optional[str]:
    updates = cfg.get("updates")
    if isinstance(updates, dict):
        configured = _nonempty_str(updates.get("channel"))
        if configured:
            return configured.lower()

    for mod in (source_check_mod, config_mod):
        for attr in ("get_update_channel", "get_configured_channel", "active_channel"):
            candidate = getattr(mod, attr, None)
            try:
                raw = candidate() if callable(candidate) else candidate
            except Exception:
                raw = None
            channel = _nonempty_str(raw)
            if channel:
                return channel.lower()

    for status in raw_statuses.values():
        for key in ("activeChannel", "active_channel", "configuredChannel", "configured_channel"):
            channel = _nonempty_str(status.get(key))
            if channel:
                return channel.lower()
    return None


def _resolve_current_version(raw_statuses: dict[str, dict[str, Any]]) -> Optional[str]:
    for status in raw_statuses.values():
        for key in ("currentVersion", "current_version", "installedVersion", "installed_version"):
            version = _nonempty_str(status.get(key))
            if version:
                return version

    for mod_name, attr in (
        ("hermes_constants", "VERSION"),
        ("hermes_cli", "__version__"),
        ("hermes_agent", "__version__"),
    ):
        try:
            mod = __import__(mod_name, fromlist=[attr])
            version = _nonempty_str(getattr(mod, attr, None))
            if version:
                return version
        except Exception:
            pass
    return None


def _supports_param(fn: Any, name: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return True
    for param in sig.parameters.values():
        if param.kind is inspect.Parameter.VAR_KEYWORD or param.name == name:
            return True
    return False


def _call_check(check_fn: Any, *, channel: Optional[str], cache_path: Optional[Path]) -> dict[str, Any]:
    kwargs: dict[str, Any] = {"passive": True}
    if channel is not None and _supports_param(check_fn, "channel"):
        kwargs["channel"] = channel
    if cache_path is not None and _supports_param(check_fn, "cache_path"):
        kwargs["cache_path"] = cache_path
    result = check_fn(**kwargs)
    return result if isinstance(result, dict) else {}


def _unknown_channel() -> dict[str, Any]:
    return {"state": "unknown", "behind": None, "version": None}


def _normalize_channel(status: Optional[dict[str, Any]]) -> dict[str, Any]:
    if not isinstance(status, dict):
        return _unknown_channel()
    version = _nonempty_str(status.get("sourceVersion")) or _nonempty_str(status.get("source_version"))
    rollback_to = _nonempty_str(status.get("rollback_to"))
    if bool(status.get("rollback")) or rollback_to is not None:
        return {"state": "ahead", "behind": 0, "version": rollback_to or version}

    behind = status.get("behind")
    if isinstance(behind, bool):
        behind = None
    if behind == -1:
        return {"state": "behind", "behind": None, "version": version}
    if isinstance(behind, int) and behind > 0:
        return {"state": "behind", "behind": behind, "version": version}
    if behind == 0:
        has_error = (
            bool(_nonempty_str(status.get("error")))
            or status.get("error") is True
            or status.get("ok") is False
        )
        reason = (_nonempty_str(status.get("reason")) or "").lower()
        if has_error or reason in _UNKNOWN_REASONS:
            return _unknown_channel()
        return {"state": "current", "behind": 0, "version": version}
    return _unknown_channel()


def _select_primary_channel(
    active_channel: Optional[str],
    channels: dict[str, dict[str, Any]],
) -> str:
    if active_channel in CHANNELS:
        return active_channel
    for name in CHANNELS:
        if channels[name]["state"] == "behind":
            return name
    for name in CHANNELS:
        if channels[name]["state"] in ("current", "ahead"):
            return name
    return "stable"


def read_update() -> dict[str, Any]:
    from hermes_cli import config as config_mod
    from hermes_cli import source_check as source_check_mod

    check_for_updates = getattr(source_check_mod, "check_for_updates", None)
    if not callable(check_for_updates):
        raise ImportError("hermes_cli.source_check.check_for_updates is unavailable")

    recommended_cmd_fn = getattr(config_mod, "recommended_update_command", None)
    update_command = _nonempty_str(recommended_cmd_fn()) if callable(recommended_cmd_fn) else None
    cfg = _read_hermes_config(config_mod)

    raw_statuses: dict[str, dict[str, Any]] = {}
    channels: dict[str, dict[str, Any]] = {name: _unknown_channel() for name in CHANNELS}

    if not _updates_disabled(cfg):
        hermes_home = _hermes_home()
        install_id = _install_id(source_check_mod, hermes_home)

        if _supports_param(check_for_updates, "channel"):
            errors: list[Exception] = []
            for channel in CHANNELS:
                cache_path = _channel_cache_path(hermes_home, install_id, channel)
                try:
                    status = _call_check(check_for_updates, channel=channel, cache_path=cache_path)
                    raw_statuses[channel] = status
                    channels[channel] = _normalize_channel(status)
                except ImportError:
                    raise
                except Exception as exc:
                    errors.append(exc)
                    logger.warning(
                        "iris-gateway-bridge: Hermes update check failed for %s: %s", channel, exc
                    )
            if not raw_statuses and errors:
                raise errors[0]
        else:
            status = _call_check(check_for_updates, channel=None, cache_path=None)
            inferred = (
                _nonempty_str(status.get("channel"))
                or _nonempty_str(status.get("branch"))
                or ""
            ).lower()
            if inferred in ("main", "master"):
                target = "main"
            elif inferred in ("stable", "release"):
                target = "stable"
            elif bool(status.get("rollback")) or _nonempty_str(status.get("sourceVersion")):
                target = "stable"
            else:
                target = "main"
            raw_statuses[target] = status
            channels[target] = _normalize_channel(status)

    active_channel = _resolve_active_channel(cfg, source_check_mod, config_mod, raw_statuses)
    current_version = _resolve_current_version(raw_statuses)
    primary = _select_primary_channel(active_channel, channels)
    primary_norm = channels[primary]
    primary_raw = raw_statuses.get(primary) or {}

    primary_rollback = bool(primary_raw.get("rollback")) or bool(_nonempty_str(primary_raw.get("rollback_to")))
    primary_source_ver = _nonempty_str(primary_raw.get("sourceVersion")) or _nonempty_str(
        primary_raw.get("source_version")
    )
    rollback_to = (
        (_nonempty_str(primary_raw.get("rollback_to")) or primary_source_ver)
        if primary_rollback
        else None
    )
    raw_behind = primary_raw.get("behind")
    if isinstance(raw_behind, bool):
        raw_behind = None
    top_behind = raw_behind if isinstance(raw_behind, int) else None
    if primary_norm["state"] == "unknown":
        top_behind = None
    elif primary_norm["state"] == "ahead":
        top_behind = 0

    return {
        "current_version": current_version,
        "active_channel": active_channel,
        "channels": channels,
        "update_available": primary_norm["state"] == "behind",
        "behind": top_behind,
        "source_version": primary_source_ver if primary_norm["state"] != "unknown" else None,
        "rollback_to": rollback_to,
        "update_command": update_command,
    }


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web
    except ImportError:
        return SimpleNamespace(status=status, text=json.dumps(payload))
    return web.json_response(payload, status=status, headers={"Cache-Control": "no-store"})


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status)


async def handle_update(adapter: Any, request: Any) -> Any:
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    if (denied := check(request)) is not None:
        return denied
    try:
        result = await asyncio.to_thread(read_update)
        return _json({"bridge": {"version": HERMES_UPDATE_API_VERSION}, **result})
    except ImportError:
        return _error("This Hermes has no update check.", 404, "update_check_unavailable")
    except Exception as exc:
        logger.warning("iris-gateway-bridge: Hermes update check failed: %s", exc)
        return _error("The Hermes update check failed.", 502, "update_check_failed")


def install_routes(adapter_cls: Any) -> bool:
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        return False
    if getattr(orig, "_iris_hermes_update_route_patched", False):
        return True

    @functools.wraps(orig)
    def wrapped(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        if not any(len(row) >= 2 and (row[0], row[1]) == ("GET", ROUTE) for row in routes):
            async def route(request: Any, __adapter: Any = self) -> Any:
                return await handle_update(__adapter, request)

            route.__name__ = "iris_handle_hermes_update"
            routes.append(("GET", ROUTE, route))
        return routes

    wrapped._iris_hermes_update_route_patched = True
    adapter_cls._http_route_table = wrapped
    return True
