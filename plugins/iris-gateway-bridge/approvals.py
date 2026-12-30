"""Gateway-wide pending approval listing and resolution for Iris.

Exposes two authenticated routes on ``APIServerAdapter`` (automatically mirrored
under ``/p/<profile>/...`` by Hermes's profile-prefix middleware):

- ``GET  /api/iris/approvals``          list live pending tool approvals across all sessions on the profile
- ``POST /api/iris/approvals/respond``  resolve a pending approval for any session on the profile

This lets Iris act as a single approval center for runs started by any caller
(Iris itself, external task boards, cron jobs, peer agents, or CLI sessions)
without forking Hermes core.
"""

from __future__ import annotations

import asyncio
import functools
import importlib.util
import json
import logging
from pathlib import Path
import uuid
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

ROUTE_PREFIX = "/api/iris/approvals"
ALLOWED_CHOICES = frozenset({"once", "session", "always", "deny"})


def _load_bridge_info() -> Any:
    try:
        from . import bridge_info

        return bridge_info
    except ImportError:
        path = Path(__file__).resolve().parent / "bridge_info.py"
        spec = importlib.util.spec_from_file_location("_iris_bridge_info_standalone", path)
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod


_BRIDGE_INFO = _load_bridge_info()


def _bridge_meta() -> dict[str, Any]:
    if _BRIDGE_INFO is not None:
        return _BRIDGE_INFO.bridge_meta(1)
    return {"version": 1}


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


def _active_authority(adapter: Any) -> Any:
    runner = getattr(adapter, "gateway_runner", None)
    if runner is None or getattr(runner, "session_authority", None) is None:
        return None
    try:
        from gateway.session_authorities import active_authority

        return active_authority(runner)
    except Exception:
        return getattr(runner, "session_authority", None)


def _str_or_none(val: Any) -> Optional[str]:
    if isinstance(val, str):
        s = val.strip()
        return s or None
    return None


def _extract_prompt_fields(
    session_id: str,
    generation: Optional[int],
    prompt: dict[str, Any],
    run_id: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    if prompt.get("kind") != "approval":
        return None
    request_id = _str_or_none(prompt.get("prompt_id")) or _str_or_none(prompt.get("request_id"))
    if not request_id:
        return None
    payload = prompt.get("payload") if isinstance(prompt.get("payload"), dict) else {}
    raw_gen = prompt.get("execution_generation", prompt.get("generation", generation))
    eff_gen = raw_gen if type(raw_gen) is int else None
    raw_choices = prompt.get("choices") or payload.get("choices")
    choices = (
        [str(c) for c in raw_choices if isinstance(c, str) and c.strip()]
        if isinstance(raw_choices, list)
        else []
    )
    if not choices:
        choices = ["once", "session", "deny"]
    raw_timeout = prompt.get("timeout_s", payload.get("timeout_s"))
    timeout_s = (
        raw_timeout
        if isinstance(raw_timeout, (int, float)) and not isinstance(raw_timeout, bool) and raw_timeout > 0
        else None
    )

    return {
        "session_id": session_id,
        "run_id": run_id,
        "request_id": request_id,
        "execution_generation": eff_gen,
        "tool": _str_or_none(prompt.get("tool")) or _str_or_none(payload.get("tool")) or _str_or_none(payload.get("tool_name")),
        "command": _str_or_none(prompt.get("command")) or _str_or_none(payload.get("command")),
        "description": (
            _str_or_none(prompt.get("description"))
            or _str_or_none(payload.get("description"))
            or _str_or_none(payload.get("message"))
        ),
        "reason": (
            _str_or_none(prompt.get("reason"))
            or _str_or_none(payload.get("reason"))
            or _str_or_none(payload.get("category"))
        ),
        "choices": choices,
        "timeout_s": timeout_s,
    }


def collect_pending_approvals(adapter: Any) -> list[dict[str, Any]]:
    """Return every live pending approval across the active profile's session authority."""
    authority = _active_authority(adapter)
    if authority is None:
        return []
    sessions = getattr(authority, "sessions", None)
    if not isinstance(sessions, dict):
        return []

    # Map session_id -> active run_id when known from the API server's run status table.
    run_id_by_session: dict[str, str] = {}
    run_statuses = getattr(adapter, "_run_statuses", None)
    if isinstance(run_statuses, dict):
        for rid, st in run_statuses.items():
            if isinstance(st, dict) and st.get("status") in ("running", "waiting_for_approval", "queued"):
                sid = st.get("session_id")
                if isinstance(sid, str) and sid:
                    run_id_by_session[sid] = str(rid)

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
        except TypeError:
            try:
                prompts = list(snapshot_fn(session_id, gen))
            except Exception:
                continue
        except Exception:
            continue

        for prompt in prompts:
            if not isinstance(prompt, dict):
                continue
            item = _extract_prompt_fields(
                session_id=str(session_id),
                generation=gen,
                prompt=prompt,
                run_id=run_id_by_session.get(str(session_id)),
            )
            if item is None:
                continue
            key = (item["session_id"], item["request_id"])
            if key in seen:
                continue
            seen.add(key)
            results.append(item)

    return results


async def handle_list_approvals(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    bridge = await asyncio.to_thread(_bridge_meta)
    return _json({"bridge": bridge, "approvals": collect_pending_approvals(adapter)})


async def handle_respond_approval(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    try:
        body = await request.json()
    except Exception:
        return _error("Invalid JSON body.", 400, "invalid_json")
    if not isinstance(body, dict):
        return _error("Expected JSON object.", 400, "invalid_params")

    session_id = _str_or_none(body.get("session_id"))
    request_id = _str_or_none(body.get("request_id"))
    choice = _str_or_none(body.get("choice"))
    generation = body.get("execution_generation")
    if not session_id or not request_id or choice not in ALLOWED_CHOICES or type(generation) is not int:
        return _error(
            "Expected session_id, request_id, integer execution_generation, and valid choice.",
            400,
            "invalid_params",
        )

    authority = _active_authority(adapter)
    if authority is None:
        return _error("Session authority is not active on this gateway.", 503, "authority_unavailable")

    try:
        from gateway.session_contract import SessionActor, SessionRef
    except Exception as exc:
        return _error(f"Session authority contract unavailable: {exc}", 503, "authority_unavailable")

    ref = SessionRef(authority.profile_id, session_id)
    actor = SessionActor(
        "api",
        authority.profile_id,
        frozenset({"session:read", "session:approve", "session:respond"}),
        "iris-approval:" + uuid.uuid4().hex,
    )
    try:
        snapshot = await authority.attach(actor, ref, history=False)
    except Exception as exc:
        return _error(str(exc), 409, "attach_failed")

    try:
        pending = getattr(snapshot, "prompts", ()) or ()
        if not any(
            isinstance(p, dict) and p.get("prompt_id") == request_id and p.get("kind") == "approval"
            for p in pending
        ):
            return _error("Approval is no longer pending.", 409, "approval_not_pending")
        await authority.respond(actor, ref, generation, request_id, {"choice": choice}, kind="approval")
    except Exception as exc:
        return _error(str(exc), 409, "approval_respond_failed")
    finally:
        try:
            await authority.detach(actor, snapshot.subscription_id)
        except Exception:
            pass

    return _json(
        {
            "ok": True,
            "session_id": session_id,
            "request_id": request_id,
            "choice": choice,
        }
    )


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (
    ("GET", ROUTE_PREFIX, handle_list_approvals),
    ("POST", f"{ROUTE_PREFIX}/respond", handle_respond_approval),
)


def _bind(handler: Callable[..., Any], adapter: Any) -> Callable[[Any], Any]:
    async def _route(request: Any) -> Any:
        return await handler(adapter, request)

    _route.__name__ = f"iris_{handler.__name__}"
    return _route


def install_routes(adapter_cls: Any) -> bool:
    """Extend the adapter's route table idempotently with Iris approval routes."""
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; approval routes skipped")
        return False
    if getattr(orig, "_iris_approvals_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self)))
        return routes

    _wrapped_route_table._iris_approvals_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
