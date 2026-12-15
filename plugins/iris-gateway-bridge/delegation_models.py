"""First-class Hermes DelegationProvider for per-task ``@model`` routing from Iris.

Registers the ``iris_models`` delegation backend via ``ctx.register_delegation_provider``.
When selected (``delegation.backend: iris_models``), ``delegate_task`` accepts two optional,
prompt-cache-safe task parameters:

- ``target_model``: model identifier requested by the user (e.g. ``claude-opus-5-5`` or
  ``anthropic/claude-opus-5-5``). Validated strictly against the active profile's live
  configured, authenticated providers. Fails closed with :class:`DelegationRouteError`
  if the requested model is unavailable — never silently substitutes another model.
- ``reasoning_effort``: optional reasoning effort override for that worker.
"""

from __future__ import annotations

import logging
from typing import Any, Callable, Mapping, Optional

logger = logging.getLogger(__name__)

try:
    from agent.delegation_provider import DelegationProvider, DelegationRouteError
except Exception:  # pragma: no cover - allows standalone unit tests without Hermes core
    class DelegationRouteError(ValueError):
        pass

    class DelegationProvider:
        name: str = ""

        @property
        def summary(self) -> str:
            return ""

        def is_available(self) -> bool:
            return True

        def task_parameters(self, config: Mapping[str, Any]) -> dict[str, dict[str, Any]]:
            return {}

        def description(self, config: Mapping[str, Any]) -> str:
            return ""

        def route_task(self, task: Mapping[str, Any], config: Mapping[str, Any]) -> dict[str, Any]:
            raise NotImplementedError


BACKEND_NAME = "iris_models"

_TASK_PARAMETERS: dict[str, dict[str, Any]] = {
    "target_model": {
        "type": "string",
        "description": (
            "Optional model identifier for this worker (for example 'claude-opus-5-5' or "
            "'provider/model') when the user explicitly requested a specific model with @model. "
            "Omit to use the default delegation route."
        ),
    },
    "reasoning_effort": {
        "type": "string",
        "description": (
            "Optional reasoning effort override for this worker (for example 'low', 'medium', "
            "'high', 'xhigh', or 'none')."
        ),
    },
}

_DESCRIPTION = (
    "Per-worker model routing (iris_models) is active. When the user names one or more "
    "specific models with @model:... (or asks to run a worker on a specific model), pass "
    "that model identifier in each task's 'target_model' field. Omit 'target_model' for "
    "tasks that should use the default delegation model. Unknown or unconfigured models "
    "are refused rather than silently substituted."
)


def _resolve_picker_context() -> Any:
    """Build the non-blocking disk ConfigContext for Hermes's model catalog API."""
    from hermes_cli import inventory

    loader = getattr(inventory, "load_picker_context", None)
    if callable(loader):
        return loader()

    # Compatibility fallback for older Hermes builds where ConfigContext lived in
    # hermes_cli.model_switch_providers.
    from hermes_cli.config import load_config_readonly
    from hermes_cli.model_switch_providers import ConfigContext

    cfg = load_config_readonly() or {}
    return ConfigContext.from_config(cfg)


def _catalog_api_available() -> bool:
    """Cheap import-only check (no network or disk I/O) that Hermes's catalog API exists."""
    try:
        from hermes_cli import inventory

        if not callable(getattr(inventory, "build_model_options_payload", None)):
            return False
        if callable(getattr(inventory, "load_picker_context", None)):
            return True
        from hermes_cli.model_switch_providers import ConfigContext

        return callable(getattr(ConfigContext, "from_config", None))
    except Exception:
        return False


def _default_catalog_loader() -> list[dict[str, Any]]:
    """Load the active profile's non-blocking model options catalog without network calls."""
    from hermes_cli.inventory import build_model_options_payload

    ctx = _resolve_picker_context()
    payload = build_model_options_payload(
        ctx,
        explicit_only=False,
        include_unconfigured=False,
        refresh=False,
    )
    providers = payload.get("providers")
    return [row for row in providers if isinstance(row, Mapping)] if isinstance(providers, list) else []


def _provider_id(row: Mapping[str, Any]) -> str:
    for key in ("slug", "id", "provider"):
        val = row.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _provider_authenticated(row: Mapping[str, Any]) -> bool:
    for key in ("authenticated", "configured", "available"):
        if key in row:
            return bool(row[key])
    return True


def _provider_models(row: Mapping[str, Any]) -> list[str]:
    raw = row.get("models")
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw:
        if isinstance(item, str) and item.strip():
            out.append(item.strip())
        elif isinstance(item, Mapping):
            mid = item.get("id") or item.get("model")
            if isinstance(mid, str) and mid.strip():
                out.append(mid.strip())
    return out


def _parse_target(raw: str) -> tuple[Optional[str], str]:
    """Split an optional provider prefix from a target model string.

    Accepts ``@model:provider/model``, ``provider/model``, ``provider:model``, or bare ``model``.
    """
    text = raw.strip()
    if text.lower().startswith("@model:"):
        text = text[7:].strip()
    elif text.startswith("@"):
        text = text[1:].strip()
    if not text:
        return None, ""
    return None, text


def _match_target(
    target: str,
    providers: list[Mapping[str, Any]],
) -> tuple[Optional[dict[str, str]], Optional[str]]:
    """Resolve ``target`` against ``providers``.

    Returns ``({provider, model}, None)`` on success, or ``(None, error_message)`` on failure.
    """
    _, cleaned = _parse_target(target)
    if not cleaned:
        return None, "target_model cannot be empty."

    needle = cleaned.lower()
    exact_authenticated: list[tuple[str, str]] = []
    exact_unauthenticated: list[tuple[str, str]] = []
    sample_available: list[str] = []

    for row in providers:
        prov = _provider_id(row)
        if not prov:
            continue
        prov_lower = prov.lower()
        auth = _provider_authenticated(row)
        models = _provider_models(row)
        for model in models:
            model_lower = model.lower()
            if auth and len(sample_available) < 8:
                sample_available.append(f"{prov}/{model}")
            qualified_slash = f"{prov_lower}/{model_lower}"
            qualified_colon = f"{prov_lower}:{model_lower}"
            matched = (
                needle == qualified_slash
                or needle == qualified_colon
                or needle == model_lower
            )
            # Also handle models whose own ID already includes a slash (e.g. 'anthropic/claude-opus-5-5')
            # when the user typed the bare leaf after '/'.
            if not matched and "/" in model_lower and "/" not in needle and ":" not in needle:
                if model_lower.rsplit("/", 1)[-1] == needle:
                    matched = True
            if matched:
                pair = (prov, model)
                if auth:
                    if pair not in exact_authenticated:
                        exact_authenticated.append(pair)
                else:
                    if pair not in exact_unauthenticated:
                        exact_unauthenticated.append(pair)

    if len(exact_authenticated) == 1:
        prov, model = exact_authenticated[0]
        return {"provider": prov, "model": model}, None

    if len(exact_authenticated) > 1:
        # Prefer an exact provider/model match if one exists; otherwise pick the first only if
        # all matches refer to the same provider, else ask the caller to qualify with provider/.
        distinct_providers = {p for p, _ in exact_authenticated}
        if len(distinct_providers) == 1:
            prov, model = exact_authenticated[0]
            return {"provider": prov, "model": model}, None
        choices = ", ".join(f"{p}/{m}" for p, m in exact_authenticated[:6])
        return None, (
            f"target_model {cleaned!r} matches multiple configured providers ({choices}). "
            f"Specify 'provider/model' to pick one."
        )

    if exact_unauthenticated:
        prov, model = exact_unauthenticated[0]
        return None, (
            f"target_model {cleaned!r} ({prov}/{model}) belongs to provider '{prov}', which is "
            f"not signed in or configured for this profile."
        )

    hint = f" Available models include: {', '.join(sample_available)}." if sample_available else ""
    return None, (
        f"target_model {cleaned!r} is not available on any configured provider for this profile.{hint}"
    )


class IrisModelsDelegationProvider(DelegationProvider):
    """Routes individual ``delegate_task`` workers to any configured profile model."""

    name = BACKEND_NAME

    def __init__(
        self,
        catalog_loader: Optional[Callable[[], list[Mapping[str, Any]]]] = None,
    ) -> None:
        self._catalog_loader = catalog_loader or _default_catalog_loader

    @property
    def summary(self) -> str:
        return (
            "Per-task @model routing from Iris: validates each worker's target_model against "
            "this profile's live configured providers and fails closed on unknown models."
        )

    def is_available(self) -> bool:
        if self._catalog_loader is _default_catalog_loader:
            return _catalog_api_available()
        return True

    def task_parameters(self, config: Mapping[str, Any]) -> dict[str, dict[str, Any]]:
        _ = config
        return {k: dict(v) for k, v in _TASK_PARAMETERS.items()}

    def description(self, config: Mapping[str, Any]) -> str:
        _ = config
        return _DESCRIPTION

    def route_task(self, task: Mapping[str, Any], config: Mapping[str, Any]) -> dict[str, Any]:
        raw_target = task.get("target_model")
        raw_effort = task.get("reasoning_effort")
        effort = raw_effort.strip() if isinstance(raw_effort, str) and raw_effort.strip() else None

        if raw_target is None or (isinstance(raw_target, str) and not raw_target.strip()):
            base = dict(config) if isinstance(config, Mapping) else {}
            base.pop("service_tier", None)
            if effort is not None:
                base["reasoning_effort"] = effort
            return base

        if not isinstance(raw_target, str):
            raise DelegationRouteError("target_model must be a string.")

        try:
            providers = list(self._catalog_loader())
        except Exception as exc:
            logger.warning("iris_models: failed to load configured model catalog: %s", exc)
            raise DelegationRouteError(
                f"Could not verify target_model {raw_target!r} against configured providers: {exc}"
            ) from exc

        resolved, err = _match_target(raw_target, providers)
        if err or resolved is None:
            raise DelegationRouteError(err or f"target_model {raw_target!r} is unavailable.")

        route: dict[str, Any] = {
            "provider": resolved["provider"],
            "model": resolved["model"],
            "label": resolved["model"],
        }
        if effort is not None:
            route["reasoning_effort"] = effort
        return route


def install_delegation_provider(ctx: Any) -> bool:
    """Register ``iris_models`` on ``ctx`` when the host Hermes supports delegation providers."""
    registrar = getattr(ctx, "register_delegation_provider", None)
    if not callable(registrar):
        return False
    registrar(IrisModelsDelegationProvider())
    return True
