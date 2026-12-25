"""Profile-scoped ``tool_routes`` configuration sync and scope discovery for Iris.

The ``tool_routes`` list in a profile's ``config.yaml`` routes part of a turn to a temporary
model during matching tool loops (for example, a ``computer_use`` route that switches to a
fast GUI model during multi-step browser/desktop/MCP loops and restores the primary model
afterward). It needs a Hermes build with ``agent.tool_turn_route``, which no released Hermes
version includes yet.

This module exposes safe, profile-scoped access to the ``name: computer_use`` entry and
read-only discovery of available toolsets and MCP servers over both the legacy HTTP API
and native WebSocket ``plugin-rpc-v1``:

- ``GET /api/iris/model/tool-routes`` / ``plugin.iris-gateway-bridge.tool_routes_get``
- ``PUT /api/iris/model/tool-routes`` / ``plugin.iris-gateway-bridge.tool_routes_set``

Rules enforced here:
- Only the ``name: computer_use`` entry is modified on write; any other user-defined
  ``tool_routes`` entries are preserved untouched in order.
- Hermes builds without ``agent.tool_turn_route`` fail open with ``supported: false``.
- Managed or read-only Hermes installs report ``writable: false`` and refuse writes with
  HTTP ``409``.
- Secrets, endpoint URLs, commands, environment variables, and MCP headers are never
  returned to clients.
- Names are read, answered and saved as they are written in the configuration, and a client
  cannot add an environment reference to it (see "environment references" below, which
  ``model_chain.py``, ``delegation_defaults.py`` and ``custom_endpoints.py`` share).
"""

from __future__ import annotations

import asyncio
import functools
import importlib
import json
import logging
import os
import threading
from types import SimpleNamespace
from typing import Any, Iterable, Optional

logger = logging.getLogger(__name__)

API_VERSION = 1
TOOL_ROUTES_ROUTE = "/api/iris/model/tool-routes"
COMPUTER_USE_ROUTE_NAME = "computer_use"
MAX_ID_LENGTH = 200
MAX_SCOPE_ENTRIES = 64
MAX_EXIT_ROUNDS = 50
DEFAULT_MIN_CALLS = 2
DEFAULT_EXIT_AFTER_NON_MATCHING_ROUNDS = 3
BUILTIN_COMPUTER_USE_TOOLSETS: tuple[str, ...] = ("browser", "computer_use")

VALID_EFFORTS: tuple[str, ...] = (
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
)

VALID_MIN_CALLS: tuple[int, ...] = (1, 2)

#: Endpoint/auth keys that belong to a specific provider and must be cleared whenever
#: the ``computer_use`` entry switches to a different provider.
STALE_PROVIDER_KEYS: tuple[str, ...] = ("base_url", "api_mode", "api_key", "key_env")


class ToolRoutesError(Exception):
    def __init__(self, message: str, status: int, code: str) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code


# --------------------------------------------------------------------------- environment references
#
# Hermes's ``load_config`` replaces ``${NAME}`` in every text of its configuration by the
# environment variable of that name, which can be a key. So the modules that let a client read
# and change model settings follow the same three rules:
#
# - They read the settings as written (``stored_config``), never through ``load_config``. What
#   they answer and what they save therefore holds the reference, not its value.
# - A client cannot add a reference (``stored_form``). The host's owner can, and a client may
#   send back the one that a field already holds.
# - The value of a reference is used only to recognise a plain name the client already knows, so
#   that saving the model in use keeps the owner's reference and the settings beside it.


class StoredConfigError(RuntimeError):
    """The profile's configuration cannot be read. Says no more: a parser's message quotes the
    file, and native RPC passes the text of an error on to the client."""

    def __init__(self) -> None:
        super().__init__("The profile's configuration could not be read.")


#: Serializes changes when Hermes has no configuration lock. Reentrant: a write reads back.
_fallback_config_lock = threading.RLock()


def config_lock() -> Any:
    from hermes_cli import config as hermes_config

    return getattr(hermes_config, "_CONFIG_LOCK", _fallback_config_lock)


def _parse_config_file(path: Any) -> Any:
    if not path.exists():
        return {}
    # Current Hermes ships its own YAML module instead of PyYAML; use whichever one the
    # running gateway reads its own configuration with.
    try:
        import hermes_yaml as yaml
    except ImportError:
        import yaml

    with path.open(encoding="utf-8-sig") as stream:
        data = yaml.safe_load(stream)
    return {} if data is None else data


def stored_config() -> dict[str, Any]:
    """The profile's own settings as written: no expanded references, no merged defaults.

    Hermes's reader comes first, because the settings need not be in a local file, and saving
    what a missing file seems to say would erase them. Change the returned object in place and
    pass it to ``save_config``, which recognises by its type a configuration that was empty."""
    try:
        from hermes_cli import config as hermes_config

        read = getattr(hermes_config, "read_user_config_raw", None)
        config = read() if callable(read) else _parse_config_file(hermes_config.get_config_path())
    except (Exception, SystemExit):  # Hermes reports an unreachable settings store as SystemExit
        raise StoredConfigError() from None
    if not isinstance(config, dict):
        raise StoredConfigError()
    return config


def config_in_use(config: dict[str, Any]) -> dict[str, Any]:
    """``config`` as Hermes runs with it, references still unexpanded: what an administrator
    pins wins, and a user configuration that Hermes was told to ignore does not count."""
    from hermes_cli import config as hermes_config

    ignored = getattr(hermes_config, "user_config_ignored", None)
    if callable(ignored) and ignored():
        config = {}
    try:
        from hermes_cli.managed_scope import apply_managed_overlay

        return apply_managed_overlay(config, expand=False)
    except (ImportError, TypeError):  # no pinned settings, or no way to read them unexpanded
        return config


def replace_setting(config: dict[str, Any], updated: dict[str, Any], key: str) -> None:
    """Take one top-level setting over from ``updated`` and leave all others as they are."""
    if key in updated:
        config[key] = updated[key]
    else:
        config.pop(key, None)


def has_reference(value: Any) -> bool:
    return isinstance(value, str) and "${" in value


def expand(value: Any) -> Any:
    """What Hermes makes of ``value``. Never answer or store the result for a name."""
    if not has_reference(value):
        return value
    try:
        from hermes_cli.config import _expand_env_vars

        return _expand_env_vars(value)
    except Exception:
        return value


def stored_form(value: str, held: Iterable[Any]) -> Optional[str]:
    """What to store for ``value`` in a field that now holds the texts in ``held``.

    ``None`` when ``value`` would add a reference. A plain name that a reference in ``held``
    stands for stays that reference."""
    texts = [text.strip() for text in held if isinstance(text, str)]
    if value in texts:
        return value
    if has_reference(value):
        return None
    return next((text for text in texts if has_reference(text) and expand(text).strip() == value), value)


def answer_as_sent(stored: Any, sent: Any) -> Any:
    """``stored`` with the client's own words where a kept reference stands for exactly them, so
    that the client can check that its change was saved. Every other reference stays as written."""
    if isinstance(stored, dict) and isinstance(sent, dict):
        return {key: answer_as_sent(value, sent.get(key)) for key, value in stored.items()}
    if isinstance(stored, list) and isinstance(sent, list) and len(stored) == len(sent):
        return [answer_as_sent(value, other) for value, other in zip(stored, sent)]
    if has_reference(stored) and isinstance(sent, str) and expand(stored).strip() == sent:
        return sent
    return stored


# --------------------------------------------------------------------------- pure helpers


def _clean_id(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > MAX_ID_LENGTH or any(ord(ch) < 32 for ch in text):
        return None
    return text


def _clean_effort(value: Any) -> Optional[str]:
    if value is False:
        return "none"
    if not isinstance(value, str):
        return None
    text = value.strip().lower()
    return text if text in VALID_EFFORTS else None


def _coerce_bool(raw: Any, default: bool = True) -> bool:
    if raw is None:
        return default
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, str):
        lowered = raw.strip().lower()
        if lowered in {"true", "1", "yes", "on"}:
            return True
        if lowered in {"false", "0", "no", "off"}:
            return False
    return bool(raw)


def _clean_string_list(raw: Any) -> list[str]:
    if not isinstance(raw, (list, tuple)):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        cleaned = _clean_id(item)
        if cleaned is None or cleaned in seen:
            continue
        seen.add(cleaned)
        out.append(cleaned)
        if len(out) >= MAX_SCOPE_ENTRIES:
            break
    return out


def _coerce_positive_int(raw: Any, default: int, *, minimum: int) -> int:
    if raw is None or isinstance(raw, bool):
        return default
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return max(minimum, value)


def public_computer_use(routes: Any) -> Optional[dict[str, Any]]:
    """Client-safe projection of the ``name: computer_use`` entry, or ``None`` if absent.

    Drops all passthrough endpoint/credential keys (``base_url``, ``api_key``,
    ``key_env``, ``api_mode``, ``extra_body``, etc.).
    """
    if not isinstance(routes, list):
        return None
    entry: Optional[dict[str, Any]] = None
    for item in routes:
        if isinstance(item, dict) and str(item.get("name") or "").strip() == COMPUTER_USE_ROUTE_NAME:
            entry = item
            break
    if entry is None:
        return None

    provider = _clean_id(entry.get("provider"))
    model = _clean_id(entry.get("model"))
    if not provider or not model:
        provider, model = None, None

    return {
        "name": COMPUTER_USE_ROUTE_NAME,
        # On/off, effort and counts are not names: Hermes's value of a reference is the setting.
        "enabled": _coerce_bool(expand(entry.get("enabled")), default=True),
        "provider": provider,
        "model": model,
        "reasoning_effort": _clean_effort(expand(entry.get("reasoning_effort"))),
        "toolsets": _clean_string_list(entry.get("toolsets")),
        "mcp_servers": _clean_string_list(entry.get("mcp_servers")),
        "tools": _clean_string_list(entry.get("tools")),
        "exit_tools": _clean_string_list(entry.get("exit_tools")),
        "min_calls": _coerce_positive_int(expand(entry.get("min_calls")), DEFAULT_MIN_CALLS, minimum=1),
        "exit_after_non_matching_rounds": _coerce_positive_int(
            expand(entry.get("exit_after_non_matching_rounds")),
            DEFAULT_EXIT_AFTER_NON_MATCHING_ROUNDS,
            minimum=0,
        ),
    }


def public_scopes(raw: Any) -> dict[str, list[dict[str, Any]]]:
    """Client-safe projection of available toolsets and MCP servers (names + enabled only)."""
    if not isinstance(raw, dict):
        return {"toolsets": [], "mcp_servers": []}

    def _clean_scope_entries(items: Any) -> list[dict[str, Any]]:
        if not isinstance(items, (list, tuple)):
            return []
        by_name: dict[str, bool] = {}
        for item in items:
            if isinstance(item, dict):
                name = _clean_id(item.get("name"))
                if name is None:
                    continue
                enabled = _coerce_bool(item.get("enabled"), default=True)
                by_name.setdefault(name, enabled)
            elif isinstance(item, str):
                name = _clean_id(item)
                if name is not None:
                    by_name.setdefault(name, True)
        return [{"name": name, "enabled": by_name[name]} for name in sorted(by_name)]

    return {
        "toolsets": _clean_scope_entries(raw.get("toolsets")),
        "mcp_servers": _clean_scope_entries(raw.get("mcp_servers")),
    }


def _parse_optional_id(raw: Any, field: str) -> Optional[str]:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ToolRoutesError(f"'{field}' must be a string or null.", 400, "invalid_model")
    text = raw.strip()
    if not text:
        return None
    if len(text) > MAX_ID_LENGTH or any(ord(ch) < 32 for ch in text):
        raise ToolRoutesError(f"'{field}' is not a valid identifier.", 400, "invalid_model")
    return text


def _parse_scope_list(raw: Any, field: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ToolRoutesError(f"'{field}' must be a list of strings.", 400, f"invalid_{field}")
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            raise ToolRoutesError(
                f"Every entry in '{field}' must be a string.", 400, f"invalid_{field}"
            )
        text = item.strip()
        if not text:
            continue
        if len(text) > MAX_ID_LENGTH or any(ord(ch) < 32 for ch in text):
            raise ToolRoutesError(
                f"'{field}' contains an invalid identifier.", 400, f"invalid_{field}"
            )
        if text not in seen:
            seen.add(text)
            out.append(text)
    if len(out) > MAX_SCOPE_ENTRIES:
        raise ToolRoutesError(
            f"'{field}' holds at most {MAX_SCOPE_ENTRIES} entries.",
            400,
            f"invalid_{field}",
        )
    return out


def parse_requested_computer_use(body: Any) -> Optional[dict[str, Any]]:
    """Validate a write payload for the ``computer_use`` tool route.

    Expects ``{"computer_use": {...} | null}``. Returns ``None`` when the route should be
    removed from ``config.yaml``'s ``tool_routes`` list, or a normalized entry dict.
    """
    if not isinstance(body, dict) or COMPUTER_USE_ROUTE_NAME not in body:
        raise ToolRoutesError(
            "Send the computer-use route under 'computer_use' (object or null).",
            400,
            "invalid_payload",
        )

    raw = body[COMPUTER_USE_ROUTE_NAME]
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ToolRoutesError(
            "'computer_use' must be a JSON object or null.",
            400,
            "invalid_computer_use",
        )

    raw_enabled = raw.get("enabled", True)
    if not isinstance(raw_enabled, bool):
        raise ToolRoutesError("'enabled' must be a boolean.", 400, "invalid_enabled")
    enabled = raw_enabled

    provider = _parse_optional_id(raw.get("provider"), "provider")
    model = _parse_optional_id(raw.get("model"), "model")
    if bool(provider) != bool(model):
        raise ToolRoutesError(
            "Specify both 'provider' and 'model', or leave both empty.",
            400,
            "incomplete_model",
        )
    if enabled and (provider is None or model is None):
        raise ToolRoutesError(
            "An enabled computer-use route requires both 'provider' and 'model'.",
            400,
            "missing_model",
        )

    raw_effort = raw.get("reasoning_effort")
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
            raise ToolRoutesError(
                f"Invalid 'reasoning_effort'. Expected one of: {allowed}.",
                400,
                "invalid_reasoning_effort",
            )
    else:
        raise ToolRoutesError(
            "'reasoning_effort' must be a string or null.",
            400,
            "invalid_reasoning_effort",
        )

    has_toolsets = "toolsets" in raw and raw["toolsets"] is not None
    has_include_builtin = "include_builtin_tools" in raw and raw["include_builtin_tools"] is not None
    toolsets: Optional[list[str]]
    include_builtin_tools: Optional[bool]
    if has_toolsets:
        toolsets = _parse_scope_list(raw.get("toolsets"), "toolsets")
        include_builtin_tools = None
    elif has_include_builtin:
        raw_inc = raw["include_builtin_tools"]
        if not isinstance(raw_inc, bool):
            raise ToolRoutesError(
                "'include_builtin_tools' must be a boolean.",
                400,
                "invalid_include_builtin_tools",
            )
        toolsets = None
        include_builtin_tools = raw_inc
    else:
        toolsets = None
        include_builtin_tools = None

    mcp_servers = _parse_scope_list(raw.get("mcp_servers"), "mcp_servers")
    tools = _parse_scope_list(raw.get("tools"), "tools")
    exit_tools = _parse_scope_list(raw.get("exit_tools"), "exit_tools")

    raw_min_calls = raw.get("min_calls", DEFAULT_MIN_CALLS)
    if raw_min_calls is None:
        min_calls = DEFAULT_MIN_CALLS
    elif isinstance(raw_min_calls, bool) or not isinstance(raw_min_calls, int):
        raise ToolRoutesError(
            "'min_calls' must be 1 or 2.", 400, "invalid_min_calls"
        )
    elif raw_min_calls not in VALID_MIN_CALLS:
        raise ToolRoutesError(
            "'min_calls' must be 1 or 2.", 400, "invalid_min_calls"
        )
    else:
        min_calls = raw_min_calls

    exit_after: Optional[int]
    if "exit_after_non_matching_rounds" not in raw or raw["exit_after_non_matching_rounds"] is None:
        exit_after = None
    else:
        raw_exit_rounds = raw["exit_after_non_matching_rounds"]
        if isinstance(raw_exit_rounds, bool) or not isinstance(raw_exit_rounds, int):
            raise ToolRoutesError(
                f"'exit_after_non_matching_rounds' must be an integer between 0 and {MAX_EXIT_ROUNDS}.",
                400,
                "invalid_exit_after_non_matching_rounds",
            )
        if raw_exit_rounds < 0 or raw_exit_rounds > MAX_EXIT_ROUNDS:
            raise ToolRoutesError(
                f"'exit_after_non_matching_rounds' must be between 0 and {MAX_EXIT_ROUNDS}.",
                400,
                "invalid_exit_after_non_matching_rounds",
            )
        exit_after = raw_exit_rounds

    if not enabled and provider is None and model is None:
        return None

    return {
        "name": COMPUTER_USE_ROUTE_NAME,
        "enabled": enabled,
        "provider": provider,
        "model": model,
        "reasoning_effort": effort,
        "toolsets": toolsets,
        "include_builtin_tools": include_builtin_tools,
        "mcp_servers": mcp_servers,
        "tools": tools,
        "exit_tools": exit_tools,
        "min_calls": min_calls,
        "exit_after_non_matching_rounds": exit_after,
    }


def _names_to_store(requested: dict[str, Any], existing: dict[str, Any]) -> dict[str, Any]:
    """``requested`` with the owner's references kept; refuses one that its field does not hold."""

    def _keep(name: str, field: str, code: str) -> str:
        held = existing.get(field)
        kept = stored_form(name, held if isinstance(held, (list, tuple)) else [held])
        if kept is None:
            raise ToolRoutesError(f"'{field}' cannot hold a new environment reference.", 400, code)
        return kept

    settled = dict(requested)
    for field in ("provider", "model"):
        if settled.get(field) is not None:
            settled[field] = _keep(settled[field], field, "invalid_model")
    for field in ("toolsets", "mcp_servers", "tools", "exit_tools"):
        if settled.get(field) is not None:
            settled[field] = [_keep(name, field, f"invalid_{field}") for name in settled[field]]
    return settled


def apply_computer_use_route(
    config: dict[str, Any],
    requested: Optional[dict[str, Any]],
) -> dict[str, Any]:
    """Return a copy of ``config`` updating ONLY the ``name: computer_use`` route entry.

    Preserves every other user-defined entry in ``tool_routes`` untouched and in order.
    Clears stale provider-specific endpoint/auth keys if ``computer_use`` switches to a
    different provider.
    """
    updated = dict(config) if isinstance(config, dict) else {}
    raw_routes = updated.get("tool_routes")
    existing_routes = list(raw_routes) if isinstance(raw_routes, list) else []

    existing_idx: Optional[int] = None
    existing_entry: Optional[dict[str, Any]] = None
    for idx, item in enumerate(existing_routes):
        if isinstance(item, dict) and str(item.get("name") or "").strip() == COMPUTER_USE_ROUTE_NAME:
            existing_idx = idx
            existing_entry = dict(item)
            break

    if requested is None:
        remaining = [
            item
            for item in existing_routes
            if not (
                isinstance(item, dict)
                and str(item.get("name") or "").strip() == COMPUTER_USE_ROUTE_NAME
            )
        ]
        if remaining:
            updated["tool_routes"] = remaining
        else:
            updated.pop("tool_routes", None)
        return updated

    requested = _names_to_store(requested, existing_entry or {})
    merged = dict(existing_entry) if existing_entry is not None else {}
    old_provider = _clean_id(expand(merged.get("provider")))
    new_provider = requested["provider"]
    if (
        old_provider is not None
        and new_provider is not None
        and old_provider.lower() != expand(new_provider).strip().lower()
    ):
        for stale_key in STALE_PROVIDER_KEYS:
            merged.pop(stale_key, None)

    merged["name"] = COMPUTER_USE_ROUTE_NAME
    merged["enabled"] = bool(requested["enabled"])
    merged["provider"] = new_provider
    merged["model"] = requested["model"]
    if requested["reasoning_effort"] is not None:
        merged["reasoning_effort"] = requested["reasoning_effort"]
    else:
        merged.pop("reasoning_effort", None)

    req_toolsets = requested.get("toolsets")
    req_include_builtin = requested.get("include_builtin_tools")
    if req_toolsets is not None:
        merged["toolsets"] = list(req_toolsets)
    elif req_include_builtin is not None:
        existing_toolsets = (
            _clean_string_list(existing_entry.get("toolsets"))
            if existing_entry is not None
            else []
        )
        if req_include_builtin:
            if any(expand(ts) in BUILTIN_COMPUTER_USE_TOOLSETS for ts in existing_toolsets):
                merged["toolsets"] = existing_toolsets
            else:
                extras = [ts for ts in existing_toolsets if ts not in BUILTIN_COMPUTER_USE_TOOLSETS]
                merged["toolsets"] = list(BUILTIN_COMPUTER_USE_TOOLSETS) + extras
        else:
            merged["toolsets"] = [
                ts for ts in existing_toolsets if expand(ts) not in BUILTIN_COMPUTER_USE_TOOLSETS
            ]
    elif existing_entry is None or "toolsets" not in existing_entry:
        merged["toolsets"] = []

    merged["mcp_servers"] = list(requested["mcp_servers"])
    merged["tools"] = list(requested["tools"])
    merged["exit_tools"] = list(requested["exit_tools"])
    merged["min_calls"] = int(requested["min_calls"])

    req_exit_after = requested.get("exit_after_non_matching_rounds")
    if req_exit_after is not None:
        merged["exit_after_non_matching_rounds"] = int(req_exit_after)
    elif existing_entry is None or "exit_after_non_matching_rounds" not in existing_entry:
        merged["exit_after_non_matching_rounds"] = DEFAULT_EXIT_AFTER_NON_MATCHING_ROUNDS

    next_routes: list[Any] = []
    replaced = False
    for idx, item in enumerate(existing_routes):
        if isinstance(item, dict) and str(item.get("name") or "").strip() == COMPUTER_USE_ROUTE_NAME:
            if not replaced and idx == existing_idx:
                next_routes.append(merged)
                replaced = True
            continue
        next_routes.append(item)
    if not replaced:
        next_routes.append(merged)

    updated["tool_routes"] = next_routes
    return updated


# --------------------------------------------------------------------------- Hermes probes & access


def has_tool_routes_support() -> bool:
    """Return True when the running Hermes core provides ``agent.tool_turn_route``."""
    try:
        mod = importlib.import_module("agent.tool_turn_route")
    except Exception:
        return False
    return callable(getattr(mod, "after_tool_round", None)) and callable(
        getattr(mod, "parse_tool_routes", None)
    )


def discover_available_scopes(config: Optional[dict[str, Any]] = None) -> dict[str, list[dict[str, Any]]]:
    """Read-only discovery of available toolsets and MCP servers (names and enabled flags only).

    Uses Hermes's ``hermes_cli.inventory.list_tool_route_scopes()`` when available and
    degrades cleanly to safe read-only config inspection (never reading or returning
    credentials, URLs, commands, environment variables, or headers).
    """
    try:
        inventory = importlib.import_module("hermes_cli.inventory")
        helper = getattr(inventory, "list_tool_route_scopes", None)
        if callable(helper):
            raw = helper(config) if config is not None else helper()
            return public_scopes(raw)
    except Exception:
        logger.debug("iris-gateway-bridge: list_tool_route_scopes unavailable; falling back", exc_info=True)

    cfg: dict[str, Any]
    if isinstance(config, dict):
        cfg = config
    else:
        try:
            hermes_config = importlib.import_module("hermes_cli.config")
            reader = getattr(hermes_config, "load_config_readonly", None) or getattr(
                hermes_config, "load_config", None
            )
            loaded = reader() if callable(reader) else {}
            cfg = loaded if isinstance(loaded, dict) else {}
        except Exception:
            cfg = {}

    toolsets_out: list[dict[str, Any]] = []
    disabled_toolsets: set[str] = set()
    agent_cfg = cfg.get("agent")
    if isinstance(agent_cfg, dict) and isinstance(agent_cfg.get("disabled_toolsets"), (list, tuple)):
        disabled_toolsets.update(
            s for item in agent_cfg["disabled_toolsets"] if (s := _clean_id(item)) is not None
        )
    if isinstance(cfg.get("disabled_toolsets"), (list, tuple)):
        disabled_toolsets.update(
            s for item in cfg["disabled_toolsets"] if (s := _clean_id(item)) is not None
        )
    try:
        ts_mod = importlib.import_module("tools.toolsets")
        get_all = getattr(ts_mod, "get_all_toolsets", None)
        default_off = set(getattr(ts_mod, "_DEFAULT_OFF_TOOLSETS", ()) or ())
        names: set[str] = set()
        if callable(get_all):
            for name in get_all():
                cleaned = _clean_id(name)
                if cleaned and not cleaned.startswith("hermes-") and not cleaned.startswith("mcp-"):
                    names.add(cleaned)
        if not names:
            raw_ts = getattr(ts_mod, "TOOLSETS", None)
            if isinstance(raw_ts, dict):
                for name in raw_ts:
                    cleaned = _clean_id(name)
                    if cleaned and not cleaned.startswith("hermes-") and not cleaned.startswith("mcp-"):
                        names.add(cleaned)
        explicitly_enabled: set[str] = set()
        platform_ts = cfg.get("platform_toolsets")
        if isinstance(platform_ts, dict):
            for entries in platform_ts.values():
                if isinstance(entries, (list, tuple)):
                    explicitly_enabled.update(
                        s for item in entries if (s := _clean_id(item)) is not None
                    )
        toolsets_out = [
            {
                "name": name,
                "enabled": (name not in disabled_toolsets)
                and (name not in default_off or name in explicitly_enabled),
            }
            for name in sorted(names)
        ]
    except Exception:
        toolsets_out = []

    mcp_out: list[dict[str, Any]] = []
    raw_servers = cfg.get("mcp_servers")
    if isinstance(raw_servers, dict):
        for raw_name in sorted(raw_servers, key=lambda item: str(item)):
            cleaned = _clean_id(raw_name)
            if cleaned is None:
                continue
            server_cfg = raw_servers.get(raw_name)
            enabled = True
            if isinstance(server_cfg, dict):
                if "enabled" in server_cfg and server_cfg["enabled"] is not None:
                    enabled = bool(server_cfg["enabled"])
                elif "disabled" in server_cfg and server_cfg["disabled"] is not None:
                    enabled = not bool(server_cfg["disabled"])
            mcp_out.append({"name": cleaned, "enabled": enabled})

    return public_scopes({"toolsets": toolsets_out, "mcp_servers": mcp_out})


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
    """Profile-scoped access to Hermes ``tool_routes`` configuration and scope discovery."""

    def read_routes(self) -> list[Any]:
        routes = config_in_use(stored_config()).get("tool_routes")
        return list(routes) if isinstance(routes, list) else []

    def write_computer_use(self, requested: Optional[dict[str, Any]]) -> list[Any]:
        from hermes_cli.config import save_config

        with config_lock():
            config = stored_config()
            updated = apply_computer_use_route(config_in_use(config), requested)
            replace_setting(config, updated, "tool_routes")
            save_config(config)
            return self.read_routes()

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

    def is_supported(self) -> bool:
        return has_tool_routes_support()

    def discover_scopes(self) -> dict[str, list[dict[str, Any]]]:
        return discover_available_scopes()


def _tool_routes_payload(access: Any, routes: Any) -> dict[str, Any]:
    scopes = access.discover_scopes() if callable(getattr(access, "discover_scopes", None)) else {}
    return {
        "api_version": API_VERSION,
        "supported": bool(access.is_supported()),
        "writable": bool(access.can_write()),
        "computer_use": public_computer_use(routes),
        "available_scopes": public_scopes(scopes),
    }


def read_tool_routes(access: Any = None) -> dict[str, Any]:
    """Read the profile's ``computer_use`` tool route, core support flag, and available scopes."""
    cfg_access = access if access is not None else HermesConfigAccess()
    return _tool_routes_payload(cfg_access, cfg_access.read_routes())


def write_tool_routes(payload: Any, access: Any = None) -> dict[str, Any]:
    """Validate and update ONLY the ``name: computer_use`` entry in ``tool_routes``."""
    cfg_access = access if access is not None else HermesConfigAccess()
    requested = parse_requested_computer_use(payload)
    if not cfg_access.can_write():
        raise ToolRoutesError(
            "Tool routes cannot be saved. The host's configuration is managed or read-only.",
            409,
            "tool_routes_write_readonly",
        )
    try:
        stored = cfg_access.write_computer_use(requested)
    except ToolRoutesError:
        raise
    except Exception as exc:
        logger.warning(
            "iris-gateway-bridge: tool routes could not be saved: %s",
            type(exc).__name__,
        )
        raise ToolRoutesError(
            "Tool routes could not be saved. The host's configuration may be managed or read-only.",
            409,
            "tool_routes_write_failed",
        ) from exc
    result = _tool_routes_payload(cfg_access, stored)
    return {**result, "computer_use": answer_as_sent(result["computer_use"], requested)}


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


async def handle_get_tool_routes(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        payload = await asyncio.to_thread(read_tool_routes, access)
    except Exception as exc:
        logger.warning(
            "iris-gateway-bridge: tool routes could not be read: %s",
            type(exc).__name__,
        )
        return _error("Tool routes could not be read.", 500, "tool_routes_read_failed")
    return _json(payload)


async def handle_put_tool_routes(adapter: Any, request: Any, access: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return _error("The request body is not JSON.", 400, "invalid_json")
    try:
        payload = await asyncio.to_thread(write_tool_routes, body, access)
    except ToolRoutesError as exc:
        return _error(exc.message, exc.status, exc.code)
    return _json(payload)


# --------------------------------------------------------------------------- installation


def install_routes(adapter_cls: Any, access: Any = None) -> bool:
    """Register GET/PUT ``/api/iris/model/tool-routes`` through ``_http_route_table``."""
    if adapter_cls is None:
        return False
    table = adapter_cls.__dict__.get("_http_route_table")
    if not callable(table):
        logger.warning(
            "iris-gateway-bridge: route table layout changed upstream; tool routes skipped"
        )
        return False
    if getattr(table, "_iris_tool_routes_patched", False):
        return True
    config = access if access is not None else HermesConfigAccess()

    @functools.wraps(table)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(table(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}

        async def _get_routes(request: Any, __adapter: Any = self) -> Any:
            return await handle_get_tool_routes(__adapter, request, config)

        async def _put_routes(request: Any, __adapter: Any = self) -> Any:
            return await handle_put_tool_routes(__adapter, request, config)

        _get_routes.__name__ = "iris_handle_get_tool_routes"
        _put_routes.__name__ = "iris_handle_put_tool_routes"
        for method, path, handler in (
            ("GET", TOOL_ROUTES_ROUTE, _get_routes),
            ("PUT", TOOL_ROUTES_ROUTE, _put_routes),
        ):
            if (method, path) not in taken:
                routes.append((method, path, handler))
        return routes

    _wrapped_route_table._iris_tool_routes_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
