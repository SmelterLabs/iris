"""Fast read-only full-text session search for Iris.

Route (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET /api/iris/sessions/search``

Also callable over native WS ``plugin-rpc-v1`` as ``plugin.iris-gateway-bridge.session_search``.

Stock Hermes ``GET /api/sessions/search`` appends ``*`` to every token and executes FTS5
``ORDER BY rank LIMIT 150``, forcing global BM25 scoring across every matching posting before
returning row 1, followed by N+1 session/lineage lookups. Because Iris sorts search results by
``(exact DESC, lastActive DESC)``, this module streams ``(m.id, m.session_id, ...)`` directly
from ``messages_fts`` in native ``ORDER BY messages_fts.rowid DESC`` order (zero temp B-tree,
zero global BM25 pass, zero ``m.content`` reads for duplicate sessions), stops as soon as
``limit`` distinct compression lineages are collected, and fetches metadata and FTS5 snippets
in batched ``WHERE id IN (...)`` queries.
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import re
import sqlite3
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Optional, Sequence
from urllib.parse import quote

logger = logging.getLogger(__name__)

SEARCH_API_VERSION = 1
ROUTE_PATH = "/api/iris/sessions/search"
DEFAULT_LIMIT = 30
MAX_LIMIT = 100
MAX_QUERY_CHARS = 300
MAX_SCAN_ROWS = 10_000
MAX_LINEAGE_HOPS = 200
FETCH_BATCH_SIZE = 200
SNIPPET_TOKENS = 40
DEADLINE_SECONDS = 5.0
PREFIX_BACKFILL_BUDGET_SECONDS = 0.25
PROGRESS_HANDLER_STEPS = 4_000

_UNIT_RE = re.compile(r'"[^"]*"|\S+')
_WORD_CHAR_RE = re.compile(r"\w", re.UNICODE)

_CJK_RANGES: tuple[tuple[int, int], ...] = (
    (0x4E00, 0x9FFF),
    (0x3400, 0x4DBF),
    (0x20000, 0x2A6DF),
    (0x3000, 0x303F),
    (0x3040, 0x309F),
    (0x30A0, 0x30FF),
    (0xAC00, 0xD7AF),
)


class FallbackRequired(Exception):
    """Raised when stock Hermes ``/api/sessions/search`` should answer this query instead."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status)
    except ImportError:  # unit tests without aiohttp
        body = json.dumps(payload)
        return SimpleNamespace(status=status, text=body, body=body.encode("utf-8"))


def _error(message: str, status: int, code: str) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code}}, status)


def _authenticated(adapter: Any, request: Any) -> Any:
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    return check(request)


def _contains_cjk(text: str) -> bool:
    for ch in text:
        cp = ord(ch)
        if any(lo <= cp <= hi for lo, hi in _CJK_RANGES):
            return True
    return False


def _csv(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple, set)):
        return [str(v).strip() for v in value if isinstance(v, str) and v.strip()]
    if isinstance(value, str):
        return [part.strip() for part in value.split(",") if part.strip()]
    return []


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _fts_quote(text: str) -> str:
    return '"' + text.replace('"', '""') + '"'


def build_search_plans(raw_query: str) -> list[tuple[str, bool, bool]]:
    """Compile user input into safe FTS5 MATCH plans ``(match_query, exact, is_prefix_backfill)``.

    Every token or phrase is double-quoted so FTS5 syntax characters and keywords
    (``AND``, ``OR``, ``NOT``, ``NEAR``, ``:``, ``-``, ``*``, parentheses) never raise
    syntax errors or act as column filters. Raises ``FallbackRequired`` for CJK input.
    """
    capped = (raw_query or "").strip()[:MAX_QUERY_CHARS]
    if not capped:
        return []
    if _contains_cjk(capped):
        raise FallbackRequired("cjk_query")

    # Extract balanced quoted phrases and unquoted whitespace tokens; drop stray quotes.
    raw_units: list[tuple[str, bool, bool]] = []  # (text, was_quoted, explicit_prefix)
    has_quoted = False
    for match in _UNIT_RE.finditer(capped):
        piece = match.group(0)
        if len(piece) >= 2 and piece.startswith('"') and piece.endswith('"'):
            inner = piece[1:-1].strip()
            if inner and _WORD_CHAR_RE.search(inner):
                has_quoted = True
                raw_units.append((inner, True, False))
        else:
            cleaned = piece.replace('"', "").strip()
            if not cleaned:
                continue
            explicit_prefix = cleaned.endswith("*")
            stem = cleaned.rstrip("*").strip() if explicit_prefix else cleaned
            if stem and _WORD_CHAR_RE.search(stem):
                raw_units.append((stem, False, explicit_prefix))

    if not raw_units:
        return []

    def _term(text: str, prefix: bool) -> str:
        return f"{_fts_quote(text)}*" if prefix else _fts_quote(text)

    if has_quoted:
        expr = " ".join(_term(text, pref) for text, _, pref in raw_units)
        return [(expr, True, False)]

    if len(raw_units) == 1:
        stem, _, explicit_prefix = raw_units[0]
        if explicit_prefix:
            return [(_term(stem, True), True, False)]
        plans: list[tuple[str, bool, bool]] = [(_term(stem, False), True, False)]
        # Backfill partial-word matches only when exact token hits did not fill ``limit``.
        if len(stem) >= 2:
            plans.append((_term(stem, True), True, True))
        return plans

    # Multi-word unquoted query: exact adjacent phrase first, then exact words, then prefix backfill.
    any_explicit_prefix = any(pref for _, _, pref in raw_units)
    plans = []
    if not any_explicit_prefix:
        phrase_text = " ".join(text for text, _, _ in raw_units)
        plans.append((_fts_quote(phrase_text), True, False))
    exact_words = " ".join(_term(text, pref) for text, _, pref in raw_units)
    plans.append((exact_words, False, False))
    if not any_explicit_prefix:
        prefix_words = " ".join(_term(text, len(text) >= 2) for text, _, _ in raw_units)
        if prefix_words != exact_words:
            plans.append((prefix_words, False, True))
    return plans


def _sqlite_ro_uri(db_path: Path) -> str:
    posix = db_path.resolve().as_posix()
    return f"file:{quote(posix, safe='/:')}?mode=ro"


def _open_readonly(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(_sqlite_ro_uri(db_path), uri=True, timeout=2.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    conn.execute("PRAGMA busy_timeout = 2000")
    return conn


def _is_compression_edge(child: Any, parent: Any) -> bool:
    return (
        parent["end_reason"] == "compression"
        and parent["ended_at"] is not None
        and child["started_at"] is not None
        and child["started_at"] >= parent["ended_at"]
    )


def _check_fts_ready(conn: sqlite3.Connection) -> set[str]:
    """Verify ``messages_fts`` exists and is not stale/rebuilding; return ``sessions`` columns."""
    tables = {
        row[0]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('messages_fts', 'state_meta')"
        ).fetchall()
    }
    if "messages_fts" not in tables:
        raise FallbackRequired("fts_unavailable")

    if "state_meta" in tables:
        stale = conn.execute(
            "SELECT 1 FROM state_meta WHERE key IN ('fts_stale', 'fts_rebuild_high_water') LIMIT 1"
        ).fetchone()
        if stale is not None:
            raise FallbackRequired("fts_stale")

    cols = {row["name"] for row in conn.execute("PRAGMA table_info(sessions)").fetchall()}
    required = {"id", "source", "parent_session_id", "started_at", "ended_at", "end_reason"}
    if not required.issubset(cols):
        raise FallbackRequired("schema_incompatible")
    return cols


def _source_filter_sql(
    include_sources: Optional[Sequence[str]],
    exclude_sources: Sequence[str],
    alias: str = "s",
) -> tuple[str, list[str]]:
    clauses: list[str] = []
    params: list[str] = []
    if include_sources:
        ph = ",".join("?" for _ in include_sources)
        clauses.append(f"{alias}.source IN ({ph})")
        params.extend(include_sources)
    if exclude_sources:
        ph = ",".join("?" for _ in exclude_sources)
        clauses.append(f"COALESCE({alias}.source, '') NOT IN ({ph})")
        params.extend(exclude_sources)
    return (" AND " + " AND ".join(clauses)) if clauses else "", params


def search_sessions_for_db(
    db_path: Path,
    query: str,
    *,
    limit: int = DEFAULT_LIMIT,
    include_sources: Optional[Sequence[str]] = None,
    exclude_sources: Sequence[str] = (),
    deadline_seconds: float = DEADLINE_SECONDS,
    max_scan_rows: int = MAX_SCAN_ROWS,
) -> dict[str, Any]:
    """Run fast read-only FTS5 session search against ``db_path``.

    Returns a dict matching Hermes ``/api/sessions/search`` plus ``bridge: {version: 1}``
    and per-row ``exact`` / ``message_id`` fields.
    """
    capped = (query or "").strip()[:MAX_QUERY_CHARS]
    if not capped:
        return {"bridge": {"version": SEARCH_API_VERSION}, "results": []}

    safe_limit = max(1, min(int(limit or DEFAULT_LIMIT), MAX_LIMIT))
    plans = build_search_plans(capped)

    if not db_path.is_file():
        return {"bridge": {"version": SEARCH_API_VERSION}, "results": []}

    inc = [s for s in (include_sources or ()) if s]
    exc = [s for s in exclude_sources if s]

    conn = _open_readonly(db_path)
    try:
        session_cols = _check_fts_ready(conn)
        started_mono = time.monotonic()
        hard_deadline = started_mono + max(0.1, float(deadline_seconds))

        active_deadline = hard_deadline

        def _progress() -> int:
            return 1 if time.monotonic() >= active_deadline else 0

        conn.set_progress_handler(_progress, PROGRESS_HANDLER_STEPS)

        session_cache: dict[str, Optional[dict[str, Any]]] = {}
        root_cache: dict[str, str] = {}
        tip_cache: dict[str, str] = {}

        def _get_session_edge(sid: str) -> Optional[dict[str, Any]]:
            if sid not in session_cache:
                row = conn.execute(
                    "SELECT id, parent_session_id, started_at, ended_at, end_reason "
                    "FROM sessions WHERE id = ?",
                    (sid,),
                ).fetchone()
                session_cache[sid] = dict(row) if row is not None else None
            return session_cache[sid]

        def _compression_root(
            sid: str,
            parent_id: Optional[str],
            started_at: Any,
            ended_at: Any,
            end_reason: Any,
        ) -> str:
            if sid in root_cache:
                return root_cache[sid]
            if not parent_id:
                root_cache[sid] = sid
                return sid
            if sid not in session_cache:
                session_cache[sid] = {
                    "id": sid,
                    "parent_session_id": parent_id,
                    "started_at": started_at,
                    "ended_at": ended_at,
                    "end_reason": end_reason,
                }
            chain: list[str] = []
            cur = sid
            root = sid
            for _ in range(MAX_LINEAGE_HOPS):
                if not cur or cur in chain:
                    break
                if cur in root_cache:
                    root = root_cache[cur]
                    break
                chain.append(cur)
                srow = _get_session_edge(cur)
                pid = srow["parent_session_id"] if srow is not None else None
                prow = _get_session_edge(pid) if pid else None
                if prow is None or srow is None or not _is_compression_edge(srow, prow):
                    root = cur
                    break
                cur = pid
            for node in chain:
                root_cache[node] = root
            return root

        def _lineage_tip(sid: str, end_reason: Any) -> str:
            if sid in tip_cache:
                return tip_cache[sid]
            if end_reason != "compression":
                tip_cache[sid] = sid
                return sid
            cur = sid
            visited: set[str] = {cur}
            for _ in range(MAX_LINEAGE_HOPS):
                cur_row = _get_session_edge(cur)
                if cur_row is None or cur_row["end_reason"] != "compression" or cur_row["ended_at"] is None:
                    break
                children = conn.execute(
                    "SELECT id, parent_session_id, started_at, ended_at, end_reason "
                    "FROM sessions WHERE parent_session_id = ? ORDER BY started_at ASC, id ASC",
                    (cur,),
                ).fetchall()
                nxt: Optional[str] = None
                for child in children:
                    cid = child["id"]
                    if cid in visited:
                        continue
                    if _is_compression_edge(child, cur_row):
                        session_cache[cid] = dict(child)
                        nxt = cid
                        break
                if nxt is None:
                    break
                visited.add(nxt)
                cur = nxt
            tip_cache[sid] = cur
            return cur

        # Ordered hits keyed by compression lineage root.
        # Value: dict with kind ('id' | 'fts' | 'title'), session_id, end_reason, exact, message_id, match_query.
        seen: dict[str, dict[str, Any]] = {}
        source_sql, source_params = _source_filter_sql(inc, exc, alias="s")

        # Phase 0: Direct ID matches (only for token-like queries that could match a session id).
        if len(capped) >= 4 and not any(ch.isspace() or ch == '"' for ch in capped):
            id_pattern = f"%{_escape_like(capped)}%"
            # Covering-index scan over sessions(id); only touches the table when an id actually matches.
            id_candidates = conn.execute(
                "SELECT id FROM sessions WHERE id LIKE ? ESCAPE '\\' LIMIT ?",
                (id_pattern, safe_limit * 2),
            ).fetchall()
            if id_candidates:
                cand_ids = [r["id"] for r in id_candidates]
                ph = ",".join("?" for _ in cand_ids)
                id_rows = conn.execute(
                    f"SELECT s.id, s.parent_session_id, s.started_at, s.ended_at, s.end_reason "
                    f"FROM sessions s WHERE s.id IN ({ph}){source_sql}",
                    [*cand_ids, *source_params],
                ).fetchall()
                for row in id_rows:
                    if len(seen) >= safe_limit:
                        break
                    sid = row["id"]
                    root = _compression_root(
                        sid, row["parent_session_id"], row["started_at"], row["ended_at"], row["end_reason"]
                    )
                    if root not in seen:
                        seen[root] = {
                            "kind": "id",
                            "session_id": sid,
                            "end_reason": row["end_reason"],
                            "exact": True,
                            "message_id": None,
                            "match_query": None,
                        }

        # Phase 1: Stream (m.id, m.session_id, ...) in native FTS5 rowid DESC order.
        stream_sql = (
            "SELECT m.id, m.session_id, s.parent_session_id, s.started_at, s.ended_at, s.end_reason "
            "FROM messages_fts "
            "JOIN messages m ON m.id = messages_fts.rowid "
            "JOIN sessions s ON s.id = m.session_id "
            "WHERE messages_fts MATCH ? "
            "AND (m.active = 1 OR m.compacted = 1) "
            "AND COALESCE(m.display_kind, '') <> 'hidden'"
            f"{source_sql} "
            "ORDER BY messages_fts.rowid DESC"
        )

        for match_query, exact_flag, is_prefix_backfill in plans:
            if len(seen) >= safe_limit:
                break
            now = time.monotonic()
            if now >= hard_deadline:
                break
            if is_prefix_backfill and seen:
                active_deadline = min(hard_deadline, now + PREFIX_BACKFILL_BUDGET_SECONDS)
            else:
                active_deadline = hard_deadline
            cur = None
            try:
                cur = conn.execute(stream_sql, [match_query, *source_params])
                scanned = 0
                while len(seen) < safe_limit and scanned < max_scan_rows:
                    batch = cur.fetchmany(FETCH_BATCH_SIZE)
                    if not batch:
                        break
                    for row in batch:
                        scanned += 1
                        sid = row[1]
                        root = _compression_root(sid, row[2], row[3], row[4], row[5])
                        if root not in seen:
                            seen[root] = {
                                "kind": "fts",
                                "session_id": sid,
                                "end_reason": row[5],
                                "exact": exact_flag,
                                "message_id": row[0],
                                "match_query": match_query,
                            }
                            if len(seen) >= safe_limit:
                                break
            except sqlite3.OperationalError as exc:
                msg = str(exc).lower()
                if "interrupted" in msg:
                    # Wall-clock guard fired: keep hits gathered so far.
                    continue
                if "no such table" in msg or "no such column" in msg:
                    raise FallbackRequired("schema_incompatible") from exc
                # FTS5 syntax refusal on unusual token shape: skip this plan cleanly.
                continue
            except sqlite3.DatabaseError as exc:
                raise FallbackRequired("fts_error") from exc
            finally:
                if cur is not None:
                    cur.close()

        active_deadline = hard_deadline

        # Phase 1.5: Title supplement when FTS did not fill ``limit`` (exact Hermes parity).
        if len(seen) < safe_limit and time.monotonic() < hard_deadline:
            title_tokens = [tok.strip('"') for tok in capped.split() if tok.strip('"')]
            if title_tokens:
                like_clauses = " AND ".join("s.title LIKE ? ESCAPE '\\'" for _ in title_tokens)
                like_params = [f"%{_escape_like(tok)}%" for tok in title_tokens]
                order_expr = (
                    "COALESCE(s.last_activity_at, s.ended_at, s.started_at)"
                    if "last_activity_at" in session_cols
                    else "COALESCE(s.ended_at, s.started_at)"
                )
                try:
                    title_rows = conn.execute(
                        f"SELECT s.id, s.parent_session_id, s.started_at, s.ended_at, s.end_reason "
                        f"FROM sessions s WHERE s.title IS NOT NULL AND {like_clauses}{source_sql} "
                        f"ORDER BY {order_expr} DESC LIMIT ?",
                        [*like_params, *source_params, safe_limit],
                    ).fetchall()
                except sqlite3.OperationalError:
                    title_rows = []
                for row in title_rows:
                    if len(seen) >= safe_limit:
                        break
                    sid = row["id"]
                    root = _compression_root(
                        sid, row["parent_session_id"], row["started_at"], row["ended_at"], row["end_reason"]
                    )
                    if root not in seen:
                        seen[root] = {
                            "kind": "title",
                            "session_id": sid,
                            "end_reason": row["end_reason"],
                            "exact": True,
                            "message_id": None,
                            "match_query": None,
                        }

        if not seen:
            return {"bridge": {"version": SEARCH_API_VERSION}, "results": []}

        # Phase 2: Resolve lineage tips + batch-fetch message metadata, session metadata, and snippets.
        ordered_entries: list[tuple[str, dict[str, Any], str]] = []
        tip_ids: list[str] = []
        msg_ids: list[int] = []
        snippets_by_query: dict[str, list[int]] = {}

        for root, entry in seen.items():
            tip = _lineage_tip(entry["session_id"], entry["end_reason"])
            ordered_entries.append((root, entry, tip))
            tip_ids.append(tip)
            mid = entry["message_id"]
            if mid is not None:
                msg_ids.append(mid)
                mq = entry["match_query"]
                if mq:
                    snippets_by_query.setdefault(mq, []).append(mid)

        # Batch 1: Tip session metadata.
        unique_tips = list(dict.fromkeys(tip_ids))
        tip_ph = ",".join("?" for _ in unique_tips)
        last_act_col = "last_activity_at" if "last_activity_at" in session_cols else "NULL AS last_activity_at"
        archived_col = "archived" if "archived" in session_cols else "0 AS archived"
        session_rows = conn.execute(
            f"SELECT id, title, source, model, started_at, ended_at, {last_act_col}, "
            f"parent_session_id, {archived_col} FROM sessions WHERE id IN ({tip_ph})",
            unique_tips,
        ).fetchall()
        sessions_by_id = {row["id"]: row for row in session_rows}

        # Batch 2: Winning message metadata (no m.content blob reads needed).
        messages_by_id: dict[int, sqlite3.Row] = {}
        if msg_ids:
            msg_ph = ",".join("?" for _ in msg_ids)
            for row in conn.execute(
                f"SELECT id, session_id, role, timestamp FROM messages WHERE id IN ({msg_ph})",
                msg_ids,
            ).fetchall():
                messages_by_id[row["id"]] = row

        # Batch 3: FTS5 snippets (1 query per distinct match_query used, typically 1).
        snippet_map: dict[int, str] = {}
        for mq, ids in snippets_by_query.items():
            s_ph = ",".join("?" for _ in ids)
            try:
                for row in conn.execute(
                    f"SELECT rowid, snippet(messages_fts, -1, '>>>', '<<<', '...', {SNIPPET_TOKENS}) "
                    f"FROM messages_fts WHERE messages_fts MATCH ? AND rowid IN ({s_ph})",
                    [mq, *ids],
                ).fetchall():
                    snippet_map[row[0]] = row[1] or ""
            except sqlite3.OperationalError:
                continue

        results: list[dict[str, Any]] = []
        for root, entry, tip in ordered_entries:
            srow = sessions_by_id.get(tip)
            mid = entry["message_id"]
            mrow = messages_by_id.get(mid) if mid is not None else None
            started_at = srow["started_at"] if srow is not None else None
            ended_at = srow["ended_at"] if srow is not None else None
            raw_last_active = srow["last_activity_at"] if srow is not None else None
            msg_ts = mrow["timestamp"] if mrow is not None else None
            last_active = raw_last_active or msg_ts or ended_at or started_at

            if entry["kind"] == "fts":
                snippet = snippet_map.get(mid, "") if mid is not None else ""
                role = mrow["role"] if mrow is not None else None
            elif entry["kind"] == "id":
                snippet = f"Session ID: {tip}"
                role = None
            else:
                snippet = f"Session title matched: {capped}"
                role = None

            results.append({
                "id": tip,
                "session_id": tip,
                "message_id": mid,
                "lineage_root": root,
                "title": srow["title"] if srow is not None else None,
                "role": role,
                "snippet": snippet,
                "timestamp": msg_ts,
                "source": srow["source"] if srow is not None else None,
                "model": srow["model"] if srow is not None else None,
                "session_started": started_at,
                "started_at": started_at,
                "last_active": last_active,
                "archived": bool(srow["archived"]) if srow is not None else False,
                "exact": bool(entry["exact"]),
            })

        return {"bridge": {"version": SEARCH_API_VERSION}, "results": results}
    finally:
        conn.set_progress_handler(None, 0)
        conn.close()


def _extract_db_path_from_store(store: Any) -> Optional[Path]:
    if store is None:
        return None
    scope = getattr(store, "scope", None)
    for candidate in (
        getattr(scope, "db_path", None),
        getattr(store, "db_path", None),
    ):
        if isinstance(candidate, (str, Path)) and str(candidate).strip():
            return Path(candidate)
    messages_repo = getattr(store, "messages", None)
    inner = getattr(messages_repo, "_store", None)
    holder_fn = getattr(inner, "holder", None)
    if callable(holder_fn):
        try:
            holder = holder_fn()
            candidate = getattr(holder, "db_path", None)
            if isinstance(candidate, (str, Path)) and str(candidate).strip():
                return Path(candidate)
        except Exception:
            return None
    for attr in ("_holder", "holder"):
        holder = getattr(store, attr, None)
        candidate = getattr(holder, "db_path", None)
        if isinstance(candidate, (str, Path)) and str(candidate).strip():
            return Path(candidate)
    return None


async def _resolve_adapter_db_path(adapter: Any, request: Any = None) -> Optional[Path]:
    """Resolve the profile-scoped ``state.db`` path for ``adapter`` (never crosses profiles)."""
    for attr in ("_session_db_path", "db_path"):
        direct = getattr(adapter, attr, None)
        if callable(direct):
            try:
                candidate = direct(request) if request is not None else direct()
            except TypeError:
                candidate = direct()
            if isinstance(candidate, (str, Path)) and str(candidate).strip():
                return Path(candidate)
        elif isinstance(direct, (str, Path)) and str(direct).strip():
            return Path(direct)

    ensure = getattr(adapter, "_ensure_store_async", None)
    if callable(ensure):
        base = await ensure()
        beside = getattr(adapter, "_store_beside", None)
        store = beside(base) if callable(beside) else base
        found = _extract_db_path_from_store(store)
        if found is not None:
            return found

    for attr in ("_db", "db", "_session_db", "session_db", "_session_store", "session_store"):
        found = _extract_db_path_from_store(getattr(adapter, attr, None))
        if found is not None:
            return found
    return None


async def handle_session_search(adapter: Any, request: Any) -> Any:
    if (denied := _authenticated(adapter, request)) is not None:
        return denied

    query_params = getattr(request, "query", None) or {}
    raw_q = query_params.get("q", "")
    if not isinstance(raw_q, str) or not raw_q.strip():
        return _json({"bridge": {"version": SEARCH_API_VERSION}, "results": []})

    raw_limit = query_params.get("limit")
    if raw_limit is None or raw_limit == "":
        limit = DEFAULT_LIMIT
    else:
        try:
            limit = max(1, min(int(raw_limit), MAX_LIMIT))
        except (TypeError, ValueError):
            return _error("limit must be an integer", 400, "invalid_limit")

    source_single = query_params.get("source")
    include_sources = [source_single.strip()] if isinstance(source_single, str) and source_single.strip() else _csv(query_params.get("sources"))
    exclude_sources = _csv(query_params.get("exclude_sources"))

    try:
        db_path = await _resolve_adapter_db_path(adapter, request)
    except Exception:
        logger.warning("iris-gateway-bridge: session store unavailable during search", exc_info=True)
        return _error("Session search fallback required.", 501, "fallback_required")
    if db_path is None:
        return _error("Session search fallback required.", 501, "fallback_required")

    try:
        payload = await asyncio.to_thread(
            search_sessions_for_db,
            db_path,
            raw_q,
            limit=limit,
            include_sources=include_sources or None,
            exclude_sources=exclude_sources,
        )
    except FallbackRequired as exc:
        return _error(f"Session search fallback required ({exc.reason}).", 501, "fallback_required")
    except sqlite3.OperationalError as exc:
        logger.warning("iris-gateway-bridge: session search busy/locked: %s", exc)
        return _error("Session store busy.", 503, "store_busy")
    except Exception:
        logger.warning("iris-gateway-bridge: session search failed", exc_info=True)
        return _error("Session search failed.", 500, "search_failed")

    return _json(payload, status=200)


def install(adapter_cls: Any) -> bool:
    """Mount ``GET /api/iris/sessions/search`` idempotently on ``adapter_cls``."""
    if adapter_cls is None:
        return False
    table = adapter_cls.__dict__.get("_http_route_table")
    if not callable(table):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; session search skipped")
        return False
    if getattr(table, "_iris_session_search_patched", False):
        return True

    @functools.wraps(table)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(table(self, *args, **kwargs))
        if not any(len(row) >= 2 and (row[0], row[1]) == ("GET", ROUTE_PATH) for row in routes):
            async def _route(request: Any, __adapter: Any = self) -> Any:
                return await handle_session_search(__adapter, request)

            _route.__name__ = "iris_handle_session_search"
            routes.append(("GET", ROUTE_PATH, _route))
        return routes

    _wrapped_route_table._iris_session_search_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
