"""WS ``plugin-rpc-v1`` handlers for Iris's native gateway connection.

Registers ``plugin.iris_gateway_bridge.*`` methods via ``ctx.register_rpc`` so
Iris can access gateway-wide approvals, fallback model chain editing, credential
pool priority/cooldown/rename/reorder, and auxiliary title generation directly
over the native WebSocket session connection without using port ``:8642``.

Hermes runs each handler inside the requested profile's authority scope and off
the gateway event loop, so these helpers reuse the exact profile-scoped logic of
``approvals.py``, ``model_chain.py``, ``account_pool.py``, and ``session_titles.py``.
"""

from __future__ import annotations

import logging
import uuid
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)


def _active_authority() -> Any:
    try:
        from gateway.run_api import _ACTIVE_RUNNER
        from gateway.session_authorities import active_authority

        if _ACTIVE_RUNNER is None:
            return None
        return active_authority(_ACTIVE_RUNNER)
    except Exception:
        return None


def _collect_approvals_from_authority(authority: Any) -> list[dict[str, Any]]:
    from . import approvals

    if authority is None:
        return []
    sessions = getattr(authority, "sessions", None)
    if not isinstance(sessions, dict):
        return []
    results: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for session_id, live in list(sessions.items()):
        controls = getattr(live, "controls", None)
        snapshot_fn = getattr(controls, "snapshot", None)
        if not callable(snapshot_fn):
            continue
        gen = getattr(live, "generation", None)
        if type(gen) is not int:
            gen = getattr(live, "execution_generation", None)
        if type(gen) is not int:
            gen = None
        try:
            prompts = list(snapshot_fn(session_id, gen) if gen is not None else snapshot_fn(session_id))
        except Exception:
            continue
        for prompt in prompts:
            if not isinstance(prompt, dict):
                continue
            item = approvals._extract_prompt_fields(
                session_id=str(session_id),
                generation=gen,
                prompt=prompt,
                run_id=None,
            )
            if item is None:
                continue
            key = (item["session_id"], item["request_id"])
            if key in seen:
                continue
            seen.add(key)
            results.append(item)
    return results


def rpc_approvals(params: dict[str, Any], *, session_id: Optional[str] = None) -> dict[str, Any]:
    _ = (params, session_id)
    authority = _active_authority()
    return {"approvals": _collect_approvals_from_authority(authority)}


async def rpc_approval_respond(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import approvals

    sid = approvals._str_or_none(params.get("session_id")) or approvals._str_or_none(session_id)
    request_id = approvals._str_or_none(params.get("request_id"))
    choice = approvals._str_or_none(params.get("choice"))
    generation = params.get("execution_generation")
    if not sid or not request_id or choice not in approvals.ALLOWED_CHOICES or type(generation) is not int:
        raise ValueError("Expected session_id, request_id, integer execution_generation, and valid choice.")

    authority = _active_authority()
    if authority is None:
        raise RuntimeError("Session authority is not active on this gateway.")

    from gateway.session_contract import SessionActor, SessionRef

    ref = SessionRef(authority.profile_id, sid)
    actor = SessionActor(
        "api",
        authority.profile_id,
        frozenset({"session:read", "session:approve", "session:respond"}),
        "iris-rpc-approval:" + uuid.uuid4().hex,
    )
    snapshot = await authority.attach(actor, ref, history=False)
    try:
        pending = getattr(snapshot, "prompts", ()) or ()
        if not any(
            isinstance(p, dict) and p.get("prompt_id") == request_id and p.get("kind") == "approval"
            for p in pending
        ):
            raise RuntimeError("Approval is no longer pending.")
        await authority.respond(actor, ref, generation, request_id, {"choice": choice}, kind="approval")
    finally:
        try:
            await authority.detach(actor, snapshot.subscription_id)
        except Exception:
            pass

    return {"ok": True, "session_id": sid, "request_id": request_id, "choice": choice}


def rpc_model_fallback_get(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import model_chain

    _ = (params, session_id)
    access = model_chain.HermesConfigAccess()
    return model_chain._chain_payload(access, access.read_chain())


def rpc_model_fallback_set(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import model_chain

    _ = session_id
    access = model_chain.HermesConfigAccess()
    if not access.can_write():
        raise RuntimeError("Fallback chain editing is not available on this gateway.")
    cleaned = model_chain.parse_requested_chain(params)
    stored = access.write_chain(cleaned)
    return model_chain._chain_payload(access, stored)


def rpc_account_pool_list(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import account_pool

    _ = (params, session_id)
    return account_pool.list_pool_payload()


def rpc_account_pool_priority(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import account_pool

    _ = session_id
    provider = str(params.get("provider") or "").strip()
    credential_id = str(params.get("id") or params.get("credential_id") or "").strip()
    if not provider or not credential_id:
        raise ValueError("Expected 'provider' and 'id'.")
    return account_pool.promote_credential(provider, credential_id)


def rpc_account_pool_reset(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import account_pool

    _ = session_id
    provider = str(params.get("provider") or "").strip()
    if not provider:
        raise ValueError("Expected 'provider'.")
    return account_pool.reset_provider_cooldowns(provider)


def rpc_account_pool_label(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import account_pool

    _ = session_id
    provider = str(params.get("provider") or "").strip()
    credential_id = str(params.get("id") or params.get("credential_id") or "").strip()
    label = str(params.get("label") or "")
    if not provider or not credential_id:
        raise ValueError("Expected 'provider', 'id', and 'label'.")
    return account_pool.rename_credential(provider, credential_id, label)


def rpc_account_pool_order(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import account_pool

    _ = session_id
    provider = str(params.get("provider") or "").strip()
    raw_order = params.get("order")
    if not provider or not isinstance(raw_order, list):
        raise ValueError("Expected 'provider' and list 'order'.")
    order = [str(item).strip() for item in raw_order if isinstance(item, str) and item.strip()]
    return account_pool.reorder_credentials(provider, order)


def rpc_title_capabilities(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import session_titles

    _ = (params, session_id)
    return session_titles.describe_capabilities(session_titles.HermesAccess())


async def rpc_title_generate(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import session_titles

    _ = session_id
    return await session_titles.generate_title(session_titles.HermesAccess(), params)


RPC_METHODS: tuple[tuple[str, Callable[..., Any]], ...] = (
    ("approvals", rpc_approvals),
    ("approval_respond", rpc_approval_respond),
    ("model_fallback_get", rpc_model_fallback_get),
    ("model_fallback_set", rpc_model_fallback_set),
    ("account_pool_list", rpc_account_pool_list),
    ("account_pool_priority", rpc_account_pool_priority),
    ("account_pool_reset", rpc_account_pool_reset),
    ("account_pool_label", rpc_account_pool_label),
    ("account_pool_order", rpc_account_pool_order),
    ("title_capabilities", rpc_title_capabilities),
    ("title_generate", rpc_title_generate),
)


def install_rpc(ctx: Any) -> int:
    """Register WS ``plugin-rpc-v1`` methods when the host Hermes exposes ``ctx.register_rpc``."""
    reg = getattr(ctx, "register_rpc", None)
    if not callable(reg):
        return 0
    count = 0
    for name, handler in RPC_METHODS:
        try:
            reg(name, handler)
            count += 1
        except Exception as exc:
            logger.warning("iris-gateway-bridge: register_rpc(%s) failed: %s", name, exc)
    return count
