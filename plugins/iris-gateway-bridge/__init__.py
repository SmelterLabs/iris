"""Optional Hermes gateway plugin exposing session project/git metadata over :8642.

Applies clean, idempotent wrappers to ``gateway.platforms.api_server`` at plugin load time:
- Includes ``cwd``, ``git_branch``, ``git_repo_root``, ``billing_provider``, and
  ``last_activity_at`` in session rows and ``_session_response`` payloads.
- Fails open with a warning if upstream renames internal helpers.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)

EXTRA_SESSION_FIELDS: tuple[str, ...] = (
    "cwd",
    "git_branch",
    "git_repo_root",
    "billing_provider",
    "last_activity_at",
)


def enrich_session_row(row: dict[str, Any], session: Any) -> dict[str, Any]:
    """Attach project/git metadata from a persistence session object to a row dict."""
    enriched = dict(row)
    for field in EXTRA_SESSION_FIELDS:
        if field not in enriched and hasattr(session, field):
            enriched[field] = getattr(session, field)
    return enriched


def enrich_session_response(payload: dict[str, Any], session: dict[str, Any]) -> dict[str, Any]:
    """Attach project/git metadata from a session dict to the client-safe response."""
    enriched = dict(payload)
    for field in EXTRA_SESSION_FIELDS:
        if field not in enriched and field in session:
            enriched[field] = session.get(field)
    return enriched


def apply_api_server_patches(api_server_module: Any) -> bool:
    """Wrap ``_session_row`` and ``APIServerAdapter._session_response`` idempotently."""
    orig_row = getattr(api_server_module, "_session_row", None)
    adapter_cls = getattr(api_server_module, "APIServerAdapter", None)
    if not callable(orig_row) or adapter_cls is None:
        logger.warning("iris-gateway-bridge: api_server layout changed upstream; skipping patch")
        return False

    orig_resp_descriptor = adapter_cls.__dict__.get("_session_response")
    if not isinstance(orig_resp_descriptor, staticmethod):
        logger.warning("iris-gateway-bridge: _session_response layout changed upstream; skipping patch")
        return False

    if not getattr(orig_row, "_iris_bridge_patched", False):
        def _wrapped_session_row(session: Any, entry: Any = None) -> dict[str, Any]:
            base = orig_row(session, entry=entry)
            return enrich_session_row(base, session)

        _wrapped_session_row._iris_bridge_patched = True  # type: ignore[attr-defined]
        api_server_module._session_row = _wrapped_session_row

    inner_resp = orig_resp_descriptor.__func__
    if not getattr(inner_resp, "_iris_bridge_patched", False):
        def _wrapped_session_response(session: dict[str, Any]) -> dict[str, Any]:
            base = inner_resp(session)
            return enrich_session_response(base, session)

        _wrapped_session_response._iris_bridge_patched = True  # type: ignore[attr-defined]
        adapter_cls._session_response = staticmethod(_wrapped_session_response)

    return True


def register(ctx: Any) -> None:  # noqa: ARG001 - Hermes plugin hook signature
    try:
        from gateway.platforms import api_server
    except Exception as exc:
        logger.warning("iris-gateway-bridge: unable to import gateway.platforms.api_server: %s", exc)
        return
    try:
        apply_api_server_patches(api_server)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: patch failed: %s", exc)
