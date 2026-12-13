"""The messages of a conversation from before its context was cleared.

Hermes clears a conversation's context with ``session.mutate`` ``reset`` (its ``/new``): the
conversation keeps its id, its transcript moves to a new segment and the earlier segment is
ended ``session_reset``. The gateway's own transcript reads then answer with the new segment
only. Iris keeps showing the earlier messages above a "Context cleared" divider, so this
module reads them: the conversation's stored lineage, split where a segment was ended by a
reset, one group of messages per cleared stretch.

Read-only. It answers ``supported: false`` for a conversation the gateway cannot reset
(one without a local creation receipt, such as an HTTP API chat), and Iris offers
**Clear context** only where this answers ``supported: true``.
"""

from __future__ import annotations

import logging
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

RESET_END_REASON = "session_reset"
DEFAULT_LIMIT = 200
MAX_LIMIT = 500

# What Iris draws a stored message from. Model-only columns (provider replay items, the
# request copy of the content) are left out: a long cleared stretch would carry megabytes of them.
ROW_KEYS = (
    "id", "session_id", "role", "content", "display_content", "tool_call_id", "tool_calls",
    "tool_name", "timestamp", "token_count", "finish_reason", "reasoning", "reasoning_content",
    "display_kind", "display_metadata", "active", "compacted",
)

RowReader = Callable[[Any, str, int], "tuple[list[dict[str, Any]], bool]"]


def unsupported(session_id: str, reason: str) -> dict[str, Any]:
    return {"session_id": session_id, "supported": False, "reason": reason, "segments": [], "truncated": False}


def _clamp_limit(raw: Any) -> int:
    if type(raw) is not int:
        return DEFAULT_LIMIT
    return max(1, min(MAX_LIMIT, raw))


def cleared_stretches(store: Any, lineage: list[str]) -> list[tuple[str, Optional[float]]]:
    """``(last segment, when it was cleared)`` for every stretch of *lineage* a reset ended.

    A stretch is one or more segments joined by compression; reading its last segment with
    its compression lineage reads the whole stretch.
    """
    stretches: list[tuple[str, Optional[float]]] = []
    for segment in lineage:
        row = store.sessions.get(segment)
        if row is not None and getattr(row, "end_reason", None) == RESET_END_REASON:
            ended = getattr(row, "ended_at", None)
            stretches.append((segment, float(ended) if isinstance(ended, (int, float)) else None))
    return stretches


def read_hermes_rows(store: Any, segment: str, limit: int) -> tuple[list[dict[str, Any]], bool]:
    """The newest *limit* display rows of *segment*, oldest first, as the gateway's own
    ``/api/sessions/{id}/messages`` returns them, and whether older rows remain."""
    from persistence.conversation.messages import TranscriptRead, TranscriptView

    page = store.messages.read_transcript_page(
        segment,
        TranscriptRead(view=TranscriptView.ACTIVE, limit=limit, latest=True, include_lineage=True),
    )
    rows = [row.as_wire_row() for row in page.rows]
    try:
        from hermes_cli.web_routers.sessions import _project_for_display

        # The same display projection the gateway applies to the transcript it serves.
        rows = _project_for_display(rows, inline_images=False)
    except Exception as exc:  # an older or newer Hermes: the stored rows are still readable
        logger.debug("iris-gateway-bridge: display projection unavailable: %s", exc)
    return rows, bool(getattr(page, "has_more", False))


def context_history(
    store: Any,
    session_id: str,
    limit: Any = None,
    *,
    read_rows: RowReader = read_hermes_rows,
) -> dict[str, Any]:
    """The cleared stretches of *session_id*, oldest first, within a budget of *limit* messages.

    The budget is spent from the newest stretch backwards, so what is left out is always
    the oldest; ``truncated`` says that something was.
    """
    budget = _clamp_limit(limit)
    try:
        if not store.bindings.binding_marks(session_id).policy:
            return unsupported(session_id, "not_resettable")
        receipt = store.bindings.receipt(session_id)
        lineage = [str(segment) for segment in receipt.lineage]
    except Exception as exc:
        logger.debug("iris-gateway-bridge: no readable receipt for %s: %s", session_id, exc)
        return unsupported(session_id, "not_resettable")

    segments: list[dict[str, Any]] = []
    truncated = False
    for segment, cleared_at in reversed(cleared_stretches(store, lineage)):
        if budget <= 0:
            truncated = True
            break
        rows, has_more = read_rows(store, segment, budget)
        budget -= len(rows)
        truncated = truncated or has_more
        if rows:
            messages = [{key: row[key] for key in ROW_KEYS if key in row} for row in rows]
            segments.append({"segment_id": segment, "cleared_at": cleared_at, "messages": messages})
    segments.reverse()
    return {
        "session_id": session_id,
        "supported": True,
        "reason": None,
        "segments": segments,
        "truncated": truncated,
    }
