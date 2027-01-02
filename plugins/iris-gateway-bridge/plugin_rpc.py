"""WS ``plugin-rpc-v1`` handlers for Iris's native gateway connection.

Registers ``plugin.iris-gateway-bridge.*`` methods via ``ctx.register_rpc`` so
Iris can access gateway-wide approvals, fallback model chain editing, credential
pool priority/cooldown/rename/reorder, auxiliary title generation, and background
process inspection and control directly over the native WebSocket session
connection without using port ``:8642``.

Hermes runs each handler inside the requested profile's authority scope and off
the gateway event loop, so these helpers reuse the exact profile-scoped logic of
``approvals.py``, ``model_chain.py``, ``account_pool.py``, and ``session_titles.py``.
"""

from __future__ import annotations

import contextlib
import contextvars
import json
import logging
import os
import sqlite3
import uuid
from pathlib import Path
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
    from . import bridge_info

    _ = (params, session_id)
    authority = _active_authority()
    return {
        "bridge": bridge_info.bridge_meta(1),
        "approvals": _collect_approvals_from_authority(authority),
    }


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


def rpc_delegation_defaults_get(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import delegation_defaults

    _ = (params, session_id)
    return delegation_defaults.read_delegation_defaults()


def rpc_delegation_defaults_set(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import delegation_defaults

    _ = session_id
    return delegation_defaults.write_delegation_defaults(params)


def rpc_tool_routes_get(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import tool_routes

    _ = (params, session_id)
    return tool_routes.read_tool_routes()


def rpc_tool_routes_set(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import tool_routes

    _ = session_id
    return tool_routes.write_tool_routes(params)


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
    return await session_titles.generate_title_limited(session_titles.HermesAccess(), params)


def _parse_model_config(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
        except (ValueError, TypeError):
            return {}
    return {}


def _subagent_status(ended_at: Any, end_reason: Any) -> str:
    reason = str(end_reason or "").strip().lower()
    if reason in ("interrupted", "cancelled", "canceled", "stopped"):
        return "interrupted"
    if reason in ("error", "failed", "timeout", "timed_out"):
        return "failed"
    if ended_at is not None or reason:
        return "completed"
    return "running"


def _list_stored_subagents(db_path: Path, session_id: str) -> list[dict[str, Any]]:
    if not session_id or not db_path.is_file():
        return []
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        try:
            # Collect compression lineage of the parent conversation (backward walk, capped at 200).
            lineage: set[str] = {session_id}
            lineage_subagents: set[str] = set()
            cur = session_id
            for _ in range(200):
                row = conn.execute(
                    "SELECT id, parent_session_id, source, model_config, end_reason FROM sessions WHERE id = ?",
                    (cur,),
                ).fetchone()
                if row is None:
                    break
                if row["source"] == "subagent":
                    lineage_subagents.add(row["id"])
                if not row["parent_session_id"]:
                    break
                parent_id = row["parent_session_id"]
                if parent_id in lineage:
                    break
                parent_row = conn.execute(
                    "SELECT end_reason, source FROM sessions WHERE id = ?",
                    (parent_id,),
                ).fetchone()
                cfg = _parse_model_config(row["model_config"])
                markers = (cfg.get("_branched_from"), cfg.get("_delegate_from"), cfg.get("_reset_from"))
                if (
                    parent_row is None
                    or row["source"] == "tool"
                    or parent_id in markers
                    or parent_row["end_reason"] != "compression"
                ):
                    break
                lineage.add(parent_id)
                if parent_row["source"] == "subagent":
                    lineage_subagents.add(parent_id)
                cur = parent_id

            cols = (
                "id, parent_session_id, model, model_config, title, started_at, ended_at, "
                "end_reason, message_count, tool_call_count, input_tokens, output_tokens"
            )
            join_cols = (
                "s.id, s.parent_session_id, s.model, s.model_config, s.title, s.started_at, s.ended_at, "
                "s.end_reason, s.message_count, s.tool_call_count, s.input_tokens, s.output_tokens"
            )

            # Use the indexed recursive CTE only when a non-partial index leads with
            # parent_session_id; otherwise fall back to a single scan so older unindexed
            # databases do not run N+1 full table scans.
            has_parent_index = False
            idx_rows = conn.execute("PRAGMA index_list('sessions')").fetchall()
            for idx_row in sorted(idx_rows, key=lambda r: r["name"] != "idx_sessions_parent"):
                if idx_row["partial"]:
                    continue
                qname = str(idx_row["name"]).replace("'", "''")
                first_col = conn.execute(f"PRAGMA index_info('{qname}')").fetchone()
                if first_col is not None and first_col["name"] == "parent_session_id":
                    has_parent_index = True
                    break

            if has_parent_index:
                lineage_tuple = tuple(lineage)
                placeholders = ",".join("?" for _ in lineage_tuple)
                # Unary +source prevents SQLite from choosing idx_sessions_source_id instead of
                # idx_sessions_parent; UNION deduplicates rows so any parent_session_id cycle
                # terminates on the first revisit.
                rows = conn.execute(
                    f"WITH RECURSIVE sub({cols}) AS ("
                    f"SELECT {cols} FROM sessions "
                    f"WHERE parent_session_id IN ({placeholders}) AND +source = 'subagent' "
                    f"UNION "
                    f"SELECT {join_cols} FROM sessions s "
                    f"JOIN sub ON s.parent_session_id = sub.id "
                    f"WHERE +s.source = 'subagent'"
                    f") SELECT * FROM sub ORDER BY started_at ASC, id ASC",
                    lineage_tuple,
                ).fetchall()
                if lineage_subagents:
                    seen_ids = {r["id"] for r in rows}
                    missing_ls = tuple(sid for sid in lineage_subagents if sid not in seen_ids)
                    if missing_ls:
                        ls_ph = ",".join("?" for _ in missing_ls)
                        extra = conn.execute(
                            f"SELECT {cols} FROM sessions "
                            f"WHERE id IN ({ls_ph}) AND +source = 'subagent'",
                            missing_ls,
                        ).fetchall()
                        if extra:
                            rows = sorted(
                                rows + extra,
                                key=lambda r: (
                                    r["started_at"] is not None,
                                    r["started_at"] if r["started_at"] is not None else 0,
                                    r["id"],
                                ),
                            )
            else:
                rows = conn.execute(
                    f"SELECT {cols} FROM sessions "
                    "WHERE source = 'subagent' ORDER BY started_at ASC, id ASC"
                ).fetchall()
        except sqlite3.OperationalError:
            return []
        if not rows:
            return []

        by_id = {r["id"]: r for r in rows}
        cfg_by_id = {r["id"]: _parse_model_config(r["model_config"]) for r in rows}
        if lineage_subagents and has_parent_index:
            missing_pids = tuple(
                {
                    by_id[sid]["parent_session_id"]
                    for sid in lineage_subagents
                    if sid in by_id
                    and by_id[sid]["parent_session_id"]
                    and by_id[sid]["parent_session_id"] not in by_id
                }
            )
            if missing_pids:
                mp_ph = ",".join("?" for _ in missing_pids)
                for prow in conn.execute(
                    f"SELECT {cols} FROM sessions WHERE id IN ({mp_ph}) AND +source = 'subagent'",
                    missing_pids,
                ).fetchall():
                    by_id[prow["id"]] = prow
                    cfg_by_id[prow["id"]] = _parse_model_config(prow["model_config"])

        def is_compression_child(row: sqlite3.Row) -> bool:
            pid = row["parent_session_id"]
            if not pid:
                return False
            parent = by_id.get(pid)
            if parent is None:
                return False
            cfg = cfg_by_id[row["id"]]
            markers = (cfg.get("_branched_from"), cfg.get("_delegate_from"), cfg.get("_reset_from"))
            return pid not in markers and parent["end_reason"] == "compression"

        verdicts: dict[str, tuple[bool, int]] = {}

        def ancestry(sid: str) -> tuple[bool, int]:
            if sid in verdicts:
                return verdicts[sid]
            path: list[str] = []
            seen: set[str] = set()
            cur_id = sid
            depth = 0
            owned = False
            while cur_id and cur_id not in seen:
                if cur_id in lineage:
                    owned = True
                    break
                if cur_id in verdicts:
                    owned, base_depth = verdicts[cur_id]
                    depth += base_depth
                    break
                row = by_id.get(cur_id)
                if row is None:
                    break
                seen.add(cur_id)
                path.append(cur_id)
                pid = row["parent_session_id"]
                if not pid:
                    break
                cfg = cfg_by_id[cur_id]
                if cfg.get("_delegate_from") == pid:
                    depth += 1
                    cur_id = pid
                elif is_compression_child(row):
                    cur_id = pid
                else:
                    break
            for idx, node in enumerate(path):
                verdicts[node] = (owned, max(0, depth - 1 - idx) if owned else 0)
            return verdicts.get(sid, (owned, max(0, depth - 1)))

        # Group compression segments of the same logical subagent_id.
        grouped: dict[str, dict[str, Any]] = {}
        order: list[str] = []
        for row in rows:
            sid = row["id"]
            owned, depth = ancestry(sid)
            if not owned:
                continue
            cfg = cfg_by_id[sid]
            sub_id = str(cfg.get("_subagent_id") or sid)
            parent_row = by_id.get(row["parent_session_id"]) if row["parent_session_id"] else None
            parent_sub_id = (
                str(cfg_by_id[parent_row["id"]].get("_subagent_id") or parent_row["id"])
                if parent_row is not None
                else None
            )
            if parent_sub_id == sub_id:
                parent_sub_id = None
            goal = str(row["title"] or "").strip()
            if not goal:
                first_msg = conn.execute(
                    "SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id ASC LIMIT 1",
                    (sid,),
                ).fetchone()
                if first_msg and isinstance(first_msg["content"], str):
                    goal = " ".join(first_msg["content"].split())[:240]
            provider = cfg.get("provider") if isinstance(cfg.get("provider"), str) else None
            existing = grouped.get(sub_id)
            if existing is None:
                order.append(sub_id)
                grouped[sub_id] = {
                    "subagent_id": sub_id,
                    "parent_id": parent_sub_id,
                    "child_session_id": sid,
                    "depth": depth,
                    "goal": goal,
                    "model": row["model"],
                    "provider": provider,
                    "started_at": row["started_at"],
                    "ended_at": row["ended_at"],
                    "status": _subagent_status(row["ended_at"], row["end_reason"]),
                    "tool_count": int(row["tool_call_count"] or 0),
                    "input_tokens": int(row["input_tokens"] or 0),
                    "output_tokens": int(row["output_tokens"] or 0),
                    "accepting_steer": False,
                }
            else:
                existing["child_session_id"] = sid
                existing["ended_at"] = row["ended_at"]
                existing["status"] = _subagent_status(row["ended_at"], row["end_reason"])
                if not existing["goal"] and goal:
                    existing["goal"] = goal
                if row["model"]:
                    existing["model"] = row["model"]
                if provider:
                    existing["provider"] = provider
                existing["tool_count"] += int(row["tool_call_count"] or 0)
                existing["input_tokens"] += int(row["input_tokens"] or 0)
                existing["output_tokens"] += int(row["output_tokens"] or 0)
        return [grouped[key] for key in order]
    finally:
        conn.close()


def rpc_subagents_list(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    sid = str(params.get("session_id") or session_id or "").strip()
    if not sid:
        raise ValueError("Expected 'session_id'.")
    hermes_home = Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes"))
    return {
        "session_id": sid,
        "subagents": _list_stored_subagents(hermes_home / "state.db", sid),
    }


def _nonempty_str(value: Any) -> Optional[str]:
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned:
            return cleaned
    return None


def _profile_state_db(authority: Any) -> Path:
    profile_id = getattr(authority, "profile_id", None)
    if isinstance(profile_id, (str, Path)) and str(profile_id).strip():
        candidate = Path(profile_id)
        if candidate.is_dir():
            return candidate / "state.db"
    hermes_home = Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes"))
    return hermes_home / "state.db"


def _stored_session_info(authority: Any, sid: str) -> Optional[dict[str, Any]]:
    """Return minimal metadata if ``sid`` exists in this profile's session store, else None."""
    persistence = getattr(authority, "persistence", None)
    sessions_repo = getattr(persistence, "sessions", None)
    get_session = getattr(sessions_repo, "get", None)
    if callable(get_session):
        try:
            row = get_session(sid)
            if row is not None:
                if isinstance(row, dict):
                    return {"id": sid, "source": row.get("source"), "session_key": row.get("session_key")}
                return {
                    "id": sid,
                    "source": getattr(row, "source", None),
                    "session_key": getattr(row, "session_key", None),
                }
        except Exception:
            pass
    db_path = _profile_state_db(authority)
    if not db_path.is_file():
        return None
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        try:
            row = conn.execute("SELECT id, source FROM sessions WHERE id = ?", (sid,)).fetchone()
        except sqlite3.OperationalError:
            return None
        if row is None:
            return None
        return {"id": str(row["id"]), "source": row["source"], "session_key": None}
    finally:
        conn.close()


def _make_session_ref(profile_id: Any, sid: str) -> Any:
    try:
        from gateway.session_contract import SessionRef

        return SessionRef(profile_id, sid)
    except Exception:
        class _FallbackRef:
            def __init__(self, pid: Any, session_id: str) -> None:
                self.profile_id = pid
                self.session_id = session_id

        return _FallbackRef(profile_id, sid)


def _resolve_physical_sid(authority: Any, ref: Any, sid: str, *, is_live: bool) -> str:
    if not is_live:
        return sid
    try:
        from gateway.session_ancillary import physical_target

        target = physical_target(authority, ref)
        if isinstance(target, str) and target.strip():
            return target.strip()
    except Exception:
        pass
    return sid


def _build_continue_route_vars(
    sid: str,
    physical_sid: str,
    live: Any,
    stored: Optional[dict[str, Any]],
    parent_agent: Any = None,
) -> dict[str, Any]:
    """Build ``set_session_vars`` kwargs matching Hermes's own completion routing."""
    source = getattr(live, "source", None) if live is not None else None
    route_key = str(
        (getattr(live, "route", None) if live is not None else None)
        or (stored.get("session_key") if isinstance(stored, dict) else None)
        or getattr(parent_agent, "gateway_session_key", None)
        or ""
    ).strip()

    parsed: dict[str, str] = {}
    if route_key:
        try:
            from gateway.session import parse_session_key

            parsed = parse_session_key(route_key) or {}
        except Exception:
            parsed = {}

    raw_platform = getattr(source, "platform", None) if source is not None else None
    if raw_platform is not None:
        platform_val = str(getattr(raw_platform, "value", raw_platform) or "").strip()
    else:
        platform_val = str(
            parsed.get("platform")
            or (stored.get("source") if isinstance(stored, dict) else None)
            or ""
        ).strip()

    is_api = platform_val == "api_server"
    chat_id = str(
        (getattr(source, "chat_id", None) if source is not None else None)
        or parsed.get("chat_id")
        or sid
    ).strip()
    route_vars: dict[str, Any] = {
        "platform": platform_val,
        "chat_id": chat_id,
        "chat_type": str((getattr(source, "chat_type", None) if source is not None else None) or parsed.get("chat_type") or ""),
        "thread_id": str((getattr(source, "thread_id", None) if source is not None else None) or parsed.get("thread_id") or ""),
        "user_id": str((getattr(source, "user_id", None) if source is not None else None) or ""),
        "user_name": str((getattr(source, "user_name", None) if source is not None else None) or ""),
        "scope_id": str((getattr(source, "scope_id", None) if source is not None else None) or parsed.get("scope_id") or ""),
        "session_key": route_key,
        "session_id": physical_sid,
        "ui_session_id": sid,
        "async_delivery": not is_api,
        "cron_session": "",
    }
    if is_api:
        route_vars["session_history_delivery"] = "1"
    return route_vars


def _attach_live_subagent_relay(parent_agent: Any, live: Any, sid: str) -> None:
    """Forward ``subagent.*`` progress from a stand-in parent to a live viewer's event stream."""
    stream = getattr(live, "event_stream", None) if live is not None else None
    publish = getattr(stream, "publish", None)
    if not callable(publish):
        return
    show_reasoning = bool(getattr(live, "show_reasoning", False))

    def _relay(name: Optional[str], preview: Any = None, **kwargs: Any) -> None:
        event_type = kwargs.pop("event_type", None)
        if not isinstance(event_type, str) or not event_type.startswith("subagent."):
            return
        if event_type == "subagent.text":
            return
        try:
            from tui_gateway.tool_progress import _subagent_payload

            payload = _subagent_payload(event_type, name, preview, kwargs, show_reasoning=show_reasoning)
        except Exception:
            payload = {k: v for k, v in kwargs.items() if v is not None}
            if name:
                payload["tool_name"] = name
            if preview is not None:
                payload["text"] = str(preview)
        with contextlib.suppress(Exception):
            publish(sid, payload, event_type=event_type, execution={})

    parent_agent.tool_progress_callback = _relay


def _lookup_subagent_resume_hints(db: Any, sub_id: str) -> dict[str, Any]:
    """Read optional ``toolsets`` / ``sender_id`` hints for building a stand-in parent."""
    coord = getattr(db, "coordination", None)
    getter = getattr(coord, "get_subagent", None)
    if callable(getter):
        try:
            got = getter(subagent_id=sub_id)
            doc = getattr(got, "document", None) if got is not None else None
            if isinstance(doc, dict):
                return dict(doc)
        except Exception:
            pass
    try:
        from agent.subagents import registry

        with registry._active_subagents_lock:
            rec = registry._recent_subagents.get(sub_id)
            if isinstance(rec, dict):
                resume = rec.get("resume")
                if isinstance(resume, dict):
                    return dict(resume)
    except Exception:
        pass
    return {}


def _resolve_stand_in_source(runner: Any, live: Any, sid: str, route_vars: dict[str, Any]) -> Any:
    if live is not None and getattr(live, "source", None) is not None:
        return live.source
    route_key = route_vars.get("session_key") or ""
    if route_key:
        builder = getattr(runner, "_build_process_event_source", None)
        if callable(builder):
            try:
                src = builder({"session_key": route_key})
                if src is not None:
                    return src
            except Exception:
                pass
    try:
        from gateway.config import Platform
        from gateway.session import SessionSource

        platform = Platform.API_SERVER if route_vars.get("platform") == "api_server" else Platform.LOCAL
        return SessionSource(platform=platform, chat_id=route_vars.get("chat_id") or sid)
    except Exception:
        return None


def _normalize_continue_result(raw: Any, sub_id: str, text: str) -> dict[str, Any]:
    if isinstance(raw, dict):
        data = raw
    elif isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError):
            return {
                "status": "rejected",
                "subagent_id": sub_id,
                "text": text,
                "reason": raw.strip() or "Sub-agent could not be continued.",
            }
        if not isinstance(parsed, dict):
            return {
                "status": "rejected",
                "subagent_id": sub_id,
                "text": text,
                "reason": "Unexpected response from Hermes continuation.",
            }
        data = parsed
    else:
        return {
            "status": "rejected",
            "subagent_id": sub_id,
            "text": text,
            "reason": "Unexpected response from Hermes continuation.",
        }

    status = str(data.get("status") or "").strip().lower()
    if status == "dispatched":
        out: dict[str, Any] = {
            "status": "dispatched",
            "subagent_id": sub_id,
            "text": text,
        }
        delegation_id = _nonempty_str(data.get("delegation_id"))
        if delegation_id:
            out["delegation_id"] = delegation_id
        return out

    reason = (
        _nonempty_str(data.get("error"))
        or _nonempty_str(data.get("reason"))
        or _nonempty_str(data.get("note"))
        or "Sub-agent could not be continued."
    )
    return {
        "status": "rejected",
        "subagent_id": sub_id,
        "text": text,
        "reason": reason,
    }


class _SessionRoutingError(RuntimeError):
    """Raised when parent session routing cannot be bound before continuing a sub-agent."""


def _bind_continue_session_vars(route_vars: dict[str, Any]) -> None:
    """Reset and bind Hermes session context vars for continuation routing.

    Tolerates an absent ``gateway.session_context`` module via ``ImportError``,
    but fails closed on any runtime/signature error so a continuation is never
    dispatched with blank routing.
    """
    try:
        from gateway.session_context import reset_session_vars, set_session_vars
    except ImportError:
        return

    try:
        reset_session_vars()
        set_session_vars(**route_vars)
    except Exception as exc:
        raise _SessionRoutingError(f"Could not bind parent session routing: {exc}") from exc


def _invoke_continue_in_context(
    continue_fn: Callable[..., Any],
    sub_id: str,
    text: str,
    parent_agent: Any,
    route_vars: dict[str, Any],
) -> Any:
    """Bind session routing in the current (freshly copied) context and dispatch ``continue_subagent``."""
    _bind_continue_session_vars(route_vars)

    approval_token = None
    reset_key = None
    session_key = str(route_vars.get("session_key") or "")
    if session_key:
        try:
            from approval.context import reset_current_session_key, set_current_session_key

            approval_token = set_current_session_key(session_key)
            reset_key = reset_current_session_key
        except Exception:
            approval_token = None
            reset_key = None
    try:
        return continue_fn(sub_id, text, parent_agent, background=True)
    finally:
        if approval_token is not None and callable(reset_key):
            with contextlib.suppress(Exception):
                reset_key(approval_token)


def rpc_subagent_continue(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    sid = _nonempty_str(params.get("session_id")) or _nonempty_str(session_id)
    sub_id = _nonempty_str(params.get("subagent_id"))
    text = _nonempty_str(params.get("text"))
    if not sid or not sub_id or not text:
        raise ValueError("Expected non-empty 'session_id', 'subagent_id', and 'text'.")

    try:
        from agent.subagents.continuation import continue_subagent
    except (ImportError, ModuleNotFoundError):
        return {
            "status": "unsupported",
            "subagent_id": sub_id,
            "text": text,
            "reason": "This Hermes version does not support continuing finished sub-agents.",
        }
    if not callable(continue_subagent):
        return {
            "status": "unsupported",
            "subagent_id": sub_id,
            "text": text,
            "reason": "This Hermes version does not support continuing finished sub-agents.",
        }

    authority = _active_authority()
    if authority is None:
        return {
            "status": "rejected",
            "subagent_id": sub_id,
            "text": text,
            "reason": "Session authority is not active on this gateway.",
        }

    sessions = getattr(authority, "sessions", None)
    live = sessions.get(sid) if isinstance(sessions, dict) else None
    stored: Optional[dict[str, Any]] = None
    if live is None:
        stored = _stored_session_info(authority, sid)
        if stored is None:
            return {
                "status": "rejected",
                "subagent_id": sub_id,
                "text": text,
                "reason": f"Session '{sid}' was not found in this profile.",
            }

    ref = _make_session_ref(getattr(authority, "profile_id", ""), sid)
    if live is not None:
        try:
            from gateway.session_managed_worker import managed_policy

            if managed_policy(authority, ref) is not None:
                return {
                    "status": "rejected",
                    "subagent_id": sub_id,
                    "text": text,
                    "reason": "Continuing sub-agents is unavailable in managed worker sessions.",
                }
        except (ImportError, ModuleNotFoundError):
            pass

    physical_sid = _resolve_physical_sid(authority, ref, sid, is_live=live is not None)

    parent_agent = None
    if live is not None:
        agent_fn = getattr(authority, "agent", None)
        if callable(agent_fn):
            try:
                parent_agent = agent_fn(ref)
            except KeyError:
                parent_agent = None

    if parent_agent is not None:
        route_vars = _build_continue_route_vars(sid, physical_sid, live, stored, parent_agent)
        try:
            raw = contextvars.copy_context().run(
                _invoke_continue_in_context, continue_subagent, sub_id, text, parent_agent, route_vars
            )
        except _SessionRoutingError as exc:
            logger.warning("iris-gateway-bridge: subagent_continue routing failed for %s: %s", sub_id, exc)
            return {
                "status": "rejected",
                "subagent_id": sub_id,
                "text": text,
                "reason": str(exc),
            }
        return _normalize_continue_result(raw, sub_id, text)

    # Parent session is stored in this profile but has no resident agent in memory:
    # construct a stand-in parent using Hermes's own continuation/auto-resume helpers.
    runner = getattr(authority, "runner", None)
    if runner is None:
        return {
            "status": "rejected",
            "subagent_id": sub_id,
            "text": text,
            "reason": "Parent session is not loaded and this gateway cannot construct a stand-in parent.",
        }

    route_vars = _build_continue_route_vars(sid, physical_sid, live, stored)

    def _run_with_stand_in() -> Any:
        _bind_continue_session_vars(route_vars)

        route_key = str(route_vars.get("session_key") or "")
        if route_key:
            with contextlib.suppress(Exception):
                from gateway.session_local_recovery import restore_completion_route

                restore_completion_route(runner, route_key)

        source = _resolve_stand_in_source(runner, live, sid, route_vars)
        policy = None
        policy_ctx: Any = contextlib.nullcontext()
        try:
            from gateway.session_policy import policy_for_source, policy_scope

            if source is not None:
                policy = policy_for_source(runner, source)
                if policy is not None:
                    policy_ctx = policy_scope(policy, authority=authority)
        except Exception:
            policy = None
            policy_ctx = contextlib.nullcontext()

        db_ctx: Any = contextlib.nullcontext(getattr(authority, "persistence", None))
        try:
            from persistence_assembly import open_persistence, profile_scope

            db_ctx = open_persistence(profile_scope())
        except Exception:
            pass

        from gateway.run_auto_resume import _stand_in_parent

        with db_ctx as db, policy_ctx:
            hints = _lookup_subagent_resume_hints(db, sub_id)
            stand_in = _stand_in_parent(runner, db, hints, source, route_vars, policy)
            _attach_live_subagent_relay(stand_in, live, sid)
            try:
                approval_token = None
                reset_key = None
                if route_key:
                    try:
                        from approval.context import reset_current_session_key, set_current_session_key

                        approval_token = set_current_session_key(route_key)
                        reset_key = reset_current_session_key
                    except Exception:
                        approval_token = None
                        reset_key = None
                try:
                    return continue_subagent(sub_id, text, stand_in, background=True)
                finally:
                    if approval_token is not None and callable(reset_key):
                        with contextlib.suppress(Exception):
                            reset_key(approval_token)
            finally:
                release = getattr(stand_in, "release_clients", None)
                if callable(release):
                    with contextlib.suppress(Exception):
                        release()

    try:
        raw = contextvars.copy_context().run(_run_with_stand_in)
    except _SessionRoutingError as exc:
        logger.warning("iris-gateway-bridge: subagent_continue routing failed for %s: %s", sub_id, exc)
        return {
            "status": "rejected",
            "subagent_id": sub_id,
            "text": text,
            "reason": str(exc),
        }
    except Exception as exc:
        logger.warning("iris-gateway-bridge: subagent_continue stand-in failed for %s: %s", sub_id, exc)
        return {
            "status": "rejected",
            "subagent_id": sub_id,
            "text": text,
            "reason": f"Could not prepare parent session to continue sub-agent: {exc}",
        }
    return _normalize_continue_result(raw, sub_id, text)


def _live_session_ids() -> list[str]:
    """Ids of the sessions live in the calling profile, for scoping background processes."""
    sessions = getattr(_active_authority(), "sessions", None)
    if not isinstance(sessions, dict):
        return []
    return [str(sid) for sid in list(sessions) if sid]


def rpc_background_processes_list(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import background_processes

    _ = session_id
    return background_processes.rpc_list(params, _live_session_ids())


def rpc_background_process_log(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import background_processes

    _ = session_id
    return background_processes.rpc_log(params, _live_session_ids())


def rpc_background_process_control(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import background_processes

    _ = session_id
    return background_processes.rpc_control(params, _live_session_ids())


def rpc_session_search(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import session_search

    _ = session_id
    raw_q = params.get("q")
    if not isinstance(raw_q, str) or not raw_q.strip():
        return {"bridge": {"version": session_search.SEARCH_API_VERSION}, "results": []}
    raw_limit = params.get("limit")
    limit = session_search.DEFAULT_LIMIT if raw_limit is None else raw_limit
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        raise ValueError("Expected positive integer 'limit'.")
    source_single = params.get("source")
    include_sources = (
        [source_single.strip()]
        if isinstance(source_single, str) and source_single.strip()
        else session_search._csv(params.get("sources"))
    )
    exclude_sources = session_search._csv(params.get("exclude_sources"))
    hermes_home = Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes"))
    try:
        return session_search.search_sessions_for_db(
            hermes_home / "state.db",
            raw_q,
            limit=limit,
            include_sources=include_sources or None,
            exclude_sources=exclude_sources,
        )
    except session_search.FallbackRequired as exc:
        return {
            "bridge": {"version": session_search.SEARCH_API_VERSION},
            "fallback": True,
            "reason": exc.reason,
            "results": [],
        }


def rpc_custom_endpoints(params: dict[str, Any], *, session_id: Optional[str] = None) -> dict[str, Any]:
    from . import custom_endpoints

    try:
        return custom_endpoints.execute(params)
    except Exception:
        raise ValueError("Custom endpoint request failed.") from None


def rpc_bridge_update_status(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import bridge_update

    _ = (params, session_id)
    return bridge_update.get_update_status()


def rpc_bridge_update_start(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import bridge_update

    _ = session_id
    try:
        _, data = bridge_update.start_bridge_update(params)
        return data
    except bridge_update.UpdateError as exc:
        raise ValueError(exc.message) from None


def rpc_bridge_update_interrupt(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import bridge_update

    _ = session_id
    try:
        return bridge_update.interrupt_bridge_update(params)
    except bridge_update.UpdateError as exc:
        raise ValueError(exc.message) from None


def rpc_bridge_update_cancel(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import bridge_update

    _ = session_id
    try:
        return bridge_update.cancel_bridge_update(params)
    except bridge_update.UpdateError as exc:
        raise ValueError(exc.message) from None


def rpc_hermes_update(
    params: dict[str, Any], *, session_id: Optional[str] = None
) -> dict[str, Any]:
    from . import bridge_info, hermes_update

    _ = (params, session_id)
    try:
        result = hermes_update.read_update()
    except ImportError:
        return {
            "bridge": bridge_info.bridge_meta(hermes_update.HERMES_UPDATE_API_VERSION),
            "supported": False,
        }
    except Exception as exc:
        logger.warning("iris-gateway-bridge: Hermes update RPC failed: %s", exc)
        raise RuntimeError("The Hermes update check failed.") from None
    return {
        "bridge": bridge_info.bridge_meta(hermes_update.HERMES_UPDATE_API_VERSION),
        **result,
    }


RPC_METHODS: tuple[tuple[str, Callable[..., Any]], ...] = (
    ("custom_endpoints", rpc_custom_endpoints),
    ("approvals", rpc_approvals),
    ("approval_respond", rpc_approval_respond),
    ("model_fallback_get", rpc_model_fallback_get),
    ("model_fallback_set", rpc_model_fallback_set),
    ("delegation_defaults_get", rpc_delegation_defaults_get),
    ("delegation_defaults_set", rpc_delegation_defaults_set),
    ("tool_routes_get", rpc_tool_routes_get),
    ("tool_routes_set", rpc_tool_routes_set),
    ("account_pool_list", rpc_account_pool_list),
    ("account_pool_priority", rpc_account_pool_priority),
    ("account_pool_reset", rpc_account_pool_reset),
    ("account_pool_label", rpc_account_pool_label),
    ("account_pool_order", rpc_account_pool_order),
    ("title_capabilities", rpc_title_capabilities),
    ("title_generate", rpc_title_generate),
    ("subagents_list", rpc_subagents_list),
    ("subagent_continue", rpc_subagent_continue),
    ("background_processes_list", rpc_background_processes_list),
    ("background_process_log", rpc_background_process_log),
    ("background_process_control", rpc_background_process_control),
    ("session_search", rpc_session_search),
    ("bridge_update_status", rpc_bridge_update_status),
    ("bridge_update_start", rpc_bridge_update_start),
    ("bridge_update_interrupt", rpc_bridge_update_interrupt),
    ("bridge_update_cancel", rpc_bridge_update_cancel),
    ("hermes_update", rpc_hermes_update),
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
