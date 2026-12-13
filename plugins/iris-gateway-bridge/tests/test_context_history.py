"""Tests for ``context_history.py``: the messages from before a context was cleared."""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    pkg_dir = Path(__file__).resolve().parent.parent
    pkg_name = "iris_gateway_bridge_context_test"
    if pkg_name not in sys.modules:
        pkg = types.ModuleType(pkg_name)
        pkg.__path__ = [str(pkg_dir)]
        sys.modules[pkg_name] = pkg
    for mod_name in ("approvals", "model_chain", "account_pool", "session_titles", "context_history", "plugin_rpc"):
        full = f"{pkg_name}.{mod_name}"
        if full not in sys.modules:
            spec = importlib.util.spec_from_file_location(full, pkg_dir / f"{mod_name}.py")
            assert spec is not None and spec.loader is not None
            mod = importlib.util.module_from_spec(spec)
            sys.modules[full] = mod
            spec.loader.exec_module(mod)
    return sys.modules[f"{pkg_name}.context_history"], sys.modules[f"{pkg_name}.plugin_rpc"]


class FakeStore:
    """A store with one conversation: its lineage, how each segment ended, and its rows."""

    def __init__(self, lineage, ended, rows, *, receipt=True):
        self._lineage = lineage
        self._ended = ended
        self._rows = rows
        self._receipt = receipt
        self.bindings = SimpleNamespace(binding_marks=self._marks, receipt=self._read_receipt)
        self.sessions = SimpleNamespace(get=self._get)

    def _marks(self, session_id):
        return SimpleNamespace(policy=self._receipt and session_id == self._lineage[0])

    def _read_receipt(self, session_id):
        if not self._receipt:
            raise RuntimeError("storage_unavailable")
        return SimpleNamespace(lineage=tuple(self._lineage))

    def _get(self, segment):
        if segment not in self._ended:
            return None
        reason, at = self._ended[segment]
        return SimpleNamespace(end_reason=reason, ended_at=at)

    def read(self, _store, segment, limit):
        rows = self._rows.get(segment, [])
        return rows[-limit:], len(rows) > limit


def _row(row_id, role, text, **extra):
    return {"id": row_id, "session_id": "seg", "role": role, "content": text, "api_content": "model-only", **extra}


def test_conversation_that_was_never_cleared_has_no_segments():
    context_history, _ = _load()
    store = FakeStore(["chat-1"], {"chat-1": (None, None)}, {"chat-1": [_row(1, "user", "hello")]})

    result = context_history.context_history(store, "chat-1", read_rows=store.read)

    assert result == {"session_id": "chat-1", "supported": True, "reason": None, "segments": [], "truncated": False}


def test_each_cleared_stretch_is_returned_oldest_first_without_the_current_one():
    context_history, _ = _load()
    store = FakeStore(
        ["chat-1", "seg-2", "seg-3"],
        {"chat-1": ("session_reset", 100.0), "seg-2": ("session_reset", 200.0), "seg-3": (None, None)},
        {
            "chat-1": [_row(1, "user", "first"), _row(2, "assistant", "one")],
            "seg-2": [_row(3, "user", "second")],
            "seg-3": [_row(4, "user", "current")],
        },
    )

    result = context_history.context_history(store, "chat-1", read_rows=store.read)

    assert result["supported"] is True
    assert [s["segment_id"] for s in result["segments"]] == ["chat-1", "seg-2"]
    assert [s["cleared_at"] for s in result["segments"]] == [100.0, 200.0]
    assert [[m["id"] for m in s["messages"]] for s in result["segments"]] == [[1, 2], [3]]
    # Model-only columns are not sent to Iris.
    assert "api_content" not in result["segments"][0]["messages"][0]
    assert result["truncated"] is False


def test_a_stretch_joined_by_compression_is_read_from_its_last_segment():
    context_history, _ = _load()
    store = FakeStore(
        ["chat-1", "seg-2", "seg-3"],
        {"chat-1": ("compression", 50.0), "seg-2": ("session_reset", 200.0), "seg-3": (None, None)},
        {"seg-2": [_row(1, "user", "before compression"), _row(5, "user", "after compression")]},
    )

    result = context_history.context_history(store, "chat-1", read_rows=store.read)

    assert [s["segment_id"] for s in result["segments"]] == ["seg-2"]
    assert [m["id"] for m in result["segments"][0]["messages"]] == [1, 5]


def test_the_budget_keeps_the_newest_messages_and_says_when_older_ones_are_left_out():
    context_history, _ = _load()
    store = FakeStore(
        ["chat-1", "seg-2", "seg-3"],
        {"chat-1": ("session_reset", 100.0), "seg-2": ("session_reset", 200.0), "seg-3": (None, None)},
        {
            "chat-1": [_row(1, "user", "a"), _row(2, "assistant", "b")],
            "seg-2": [_row(3, "user", "c"), _row(4, "assistant", "d")],
        },
    )

    result = context_history.context_history(store, "chat-1", 3, read_rows=store.read)

    assert [[m["id"] for m in s["messages"]] for s in result["segments"]] == [[2], [3, 4]]
    assert result["truncated"] is True

    exact = context_history.context_history(store, "chat-1", 2, read_rows=store.read)
    assert [[m["id"] for m in s["messages"]] for s in exact["segments"]] == [[3, 4]]
    assert exact["truncated"] is True


def test_an_empty_cleared_stretch_is_left_out():
    context_history, _ = _load()
    store = FakeStore(
        ["chat-1", "seg-2", "seg-3"],
        {"chat-1": ("session_reset", 100.0), "seg-2": ("session_reset", 200.0), "seg-3": (None, None)},
        {"chat-1": [_row(1, "user", "a")]},
    )

    result = context_history.context_history(store, "chat-1", read_rows=store.read)

    assert [s["segment_id"] for s in result["segments"]] == ["chat-1"]


@pytest.mark.parametrize("receipt", [False, True])
def test_a_conversation_the_gateway_cannot_reset_is_unsupported(receipt):
    context_history, _ = _load()
    store = FakeStore(["chat-1"], {}, {}, receipt=receipt)

    # "chat-9" has no receipt in either store; with `receipt=False` neither has "chat-1".
    result = context_history.context_history(store, "chat-9" if receipt else "chat-1", read_rows=store.read)

    assert result["supported"] is False
    assert result["reason"] == "not_resettable"
    assert result["segments"] == []


def test_limit_is_clamped():
    context_history, _ = _load()
    assert context_history._clamp_limit(None) == context_history.DEFAULT_LIMIT
    assert context_history._clamp_limit("50") == context_history.DEFAULT_LIMIT
    assert context_history._clamp_limit(0) == 1
    assert context_history._clamp_limit(10_000) == context_history.MAX_LIMIT


def test_rpc_needs_a_session_and_answers_unsupported_without_a_store(monkeypatch):
    _, plugin_rpc = _load()
    assert "context_history" in dict(plugin_rpc.RPC_METHODS)

    with pytest.raises(ValueError):
        plugin_rpc.rpc_context_history({})

    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: None)
    result = plugin_rpc.rpc_context_history({"session_id": "chat-1"})
    assert result["supported"] is False
    assert result["reason"] == "store_unavailable"


def test_rpc_reads_through_the_active_authority_and_survives_a_failing_store(monkeypatch):
    context_history, plugin_rpc = _load()
    store = FakeStore(
        ["chat-1", "seg-2"],
        {"chat-1": ("session_reset", 100.0), "seg-2": (None, None)},
        {"chat-1": [_row(1, "user", "a")]},
    )
    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: SimpleNamespace(persistence=store))
    # The default reader is bound at definition time; route the call through the fake.
    real = context_history.context_history
    monkeypatch.setattr(
        context_history, "context_history", lambda s, sid, limit=None: real(s, sid, limit, read_rows=store.read)
    )

    result = plugin_rpc.rpc_context_history({"session_id": "chat-1", "limit": 10})
    assert [s["segment_id"] for s in result["segments"]] == ["chat-1"]

    def boom(*_args, **_kwargs):
        raise RuntimeError("store is busy")

    monkeypatch.setattr(context_history, "context_history", boom)
    failed = plugin_rpc.rpc_context_history({"session_id": "chat-1"})
    assert failed["supported"] is False
    assert failed["reason"] == "store_unavailable"
