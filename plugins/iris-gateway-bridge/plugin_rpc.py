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
    return await session_titles.generate_title(session_titles.HermesAccess(), params)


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
    ("background_processes_list", rpc_background_processes_list),
    ("background_process_log", rpc_background_process_log),
    ("background_process_control", rpc_background_process_control),
    ("session_search", rpc_session_search),
    ("bridge_update_status", rpc_bridge_update_status),
    ("bridge_update_start", rpc_bridge_update_start),
    ("bridge_update_interrupt", rpc_bridge_update_interrupt),
    ("bridge_update_cancel", rpc_bridge_update_cancel),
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
