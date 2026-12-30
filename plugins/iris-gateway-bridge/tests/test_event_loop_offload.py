"""Verify bridge HTTP routes offload blocking work off the asyncio event loop."""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import json
import sqlite3
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

PLUGIN_DIR = Path(__file__).resolve().parent.parent


def _load_bridge_package():
    pkg_name = "iris_gateway_bridge_offload_test"
    if pkg_name in sys.modules:
        return sys.modules[pkg_name]
    spec = importlib.util.spec_from_file_location(
        pkg_name,
        PLUGIN_DIR / "__init__.py",
        submodule_search_locations=[str(PLUGIN_DIR)],
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[pkg_name] = module
    spec.loader.exec_module(module)
    return module


def _load_sub(name: str):
    pkg = _load_bridge_package()
    return importlib.import_module(f"{pkg.__name__}.{name}")


class OpenAdapter:
    def _check_auth(self, _request: Any) -> None:
        return None


class FakeRequest:
    def __init__(
        self,
        payload: Any = None,
        *,
        match_info: dict[str, str] | None = None,
        query: dict[str, str] | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        self._payload = payload
        self.match_info = match_info or {}
        self.query = query or {}
        self.headers = headers or {}

    async def json(self) -> Any:
        return self._payload


def _run_while_blocked(coro_factory, entered: threading.Event, release: threading.Event):
    """Run a route coroutine whose sync dependency blocks on ``release`` and assert the event loop
    keeps advancing other coroutines while it is blocked (would deadlock if executed on-loop)."""

    async def exercise():
        ticks = 0

        async def ticker():
            nonlocal ticks
            while not entered.is_set():
                await asyncio.sleep(0.005)
            for _ in range(4):
                await asyncio.sleep(0.005)
                ticks += 1
            release.set()

        route_task = asyncio.create_task(coro_factory())
        tick_task = asyncio.create_task(ticker())
        response = await asyncio.wait_for(route_task, timeout=3.0)
        await asyncio.wait_for(tick_task, timeout=3.0)
        return response, ticks

    return asyncio.run(exercise())


def _body(response: Any) -> dict[str, Any]:
    raw = getattr(response, "text", None)
    if raw is None and isinstance(response, dict):
        raw = response["body"]
    if raw is None and isinstance(getattr(response, "body", None), (bytes, bytearray)):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


def _status(response: Any) -> int:
    return response["status"] if isinstance(response, dict) else response.status


# --------------------------------------------------------------------------- session_titles


def test_session_titles_capabilities_runs_off_event_loop():
    st = _load_sub("session_titles")
    entered, release = threading.Event(), threading.Event()
    main_thread = threading.get_ident()
    worker_threads: list[int] = []

    class BlockingHermes:
        def call_llm(self):
            worker_threads.append(threading.get_ident())
            entered.set()
            assert release.wait(timeout=2.0), "event loop was blocked during handle_capabilities"
            return lambda **_k: None

        def native_titling(self):
            return {"enabled": False, "model": False}

    response, ticks = _run_while_blocked(
        lambda: st.handle_capabilities(OpenAdapter(), FakeRequest(), BlockingHermes()),
        entered,
        release,
    )
    assert _status(response) == 200
    assert _body(response)["available"] is True
    assert ticks >= 4
    assert worker_threads and worker_threads[0] != main_thread


def test_session_titles_generate_call_llm_lookup_runs_off_event_loop():
    st = _load_sub("session_titles")
    entered, release = threading.Event(), threading.Event()
    main_thread = threading.get_ident()
    lookup_threads: list[int] = []

    class BlockingLookupHermes:
        def call_llm(self):
            lookup_threads.append(threading.get_ident())
            entered.set()
            assert release.wait(timeout=2.0), "event loop was blocked during call_llm() lookup"

            def fake_llm(**_kwargs):
                return SimpleNamespace(
                    choices=[SimpleNamespace(message=SimpleNamespace(content="Fix loop offload"))],
                    model="demo-mini",
                    usage={"prompt_tokens": 10, "completion_tokens": 3},
                )

            return fake_llm

    req = FakeRequest({"messages": [{"role": "user", "text": "Fix event loop offload"}]})
    response, ticks = _run_while_blocked(
        lambda: st.handle_generate(OpenAdapter(), req, BlockingLookupHermes()),
        entered,
        release,
    )
    assert _status(response) == 200
    assert _body(response)["title"] == "Fix loop offload"
    assert ticks >= 4
    assert lookup_threads and lookup_threads[0] != main_thread


# --------------------------------------------------------------------------- account_pool


@pytest.mark.parametrize(
    "handler_name,req",
    [
        ("handle_list_pool", FakeRequest()),
        ("handle_set_priority", FakeRequest({"id": "c2"}, match_info={"provider": "demo-provider"})),
        ("handle_reset_cooldowns", FakeRequest({}, match_info={"provider": "demo-provider"})),
        (
            "handle_rename_credential",
            FakeRequest({"id": "c1", "label": "Primary"}, match_info={"provider": "demo-provider"}),
        ),
        (
            "handle_reorder_credentials",
            FakeRequest({"order": ["c2", "c1"]}, match_info={"provider": "demo-provider"}),
        ),
    ],
)
def test_account_pool_routes_run_off_event_loop(monkeypatch, handler_name, req):
    ap = _load_sub("account_pool")
    entered, release = threading.Event(), threading.Event()
    main_thread = threading.get_ident()
    worker_threads: list[int] = []
    store = {
        "demo-provider": [
            {"id": "c1", "label": "acct-1", "auth_type": "oauth", "priority": 0, "last_status": "rate_limited"},
            {"id": "c2", "label": "acct-2", "auth_type": "oauth", "priority": 1},
        ]
    }

    def fake_read(provider_id=None):
        worker_threads.append(threading.get_ident())
        entered.set()
        assert release.wait(timeout=2.0), f"event loop was blocked during {handler_name}"
        return store.get(provider_id, []) if provider_id else store

    def fake_write(provider_id, updated, **_kwargs):
        store[provider_id] = updated
        return updated

    monkeypatch.setattr(ap, "_load_hermes_auth", lambda: (fake_read, fake_write))
    handler = getattr(ap, handler_name)
    response, ticks = _run_while_blocked(
        lambda: handler(OpenAdapter(), req),
        entered,
        release,
    )
    assert _status(response) == 200
    assert ticks >= 4
    assert worker_threads and all(tid != main_thread for tid in worker_threads)


def test_account_pool_concurrent_writes_are_serialized(monkeypatch):
    ap = _load_sub("account_pool")
    store = {
        "demo-provider": [
            {"id": "c1", "label": "acct-1", "auth_type": "oauth", "priority": 0},
            {"id": "c2", "label": "acct-2", "auth_type": "oauth", "priority": 1},
        ]
    }

    def slow_read(provider_id=None):
        rows = [dict(e) for e in store.get(provider_id, [])]
        time.sleep(0.02)
        return rows if provider_id else {"demo-provider": rows}

    def slow_write(provider_id, updated, **_kwargs):
        time.sleep(0.02)
        store[provider_id] = [dict(e) for e in updated]
        return store[provider_id]

    monkeypatch.setattr(ap, "_load_hermes_auth", lambda: (slow_read, slow_write))

    async def exercise():
        r1, r2 = await asyncio.gather(
            ap.handle_rename_credential(
                OpenAdapter(),
                FakeRequest({"id": "c1", "label": "Renamed"}, match_info={"provider": "demo-provider"}),
            ),
            ap.handle_set_priority(
                OpenAdapter(),
                FakeRequest({"id": "c2"}, match_info={"provider": "demo-provider"}),
            ),
        )
        assert _status(r1) == 200 and _status(r2) == 200

    asyncio.run(exercise())
    by_id = {e["id"]: e for e in store["demo-provider"]}
    # Neither concurrent mutation may clobber the other.
    assert by_id["c1"]["label"] == "Renamed"
    assert by_id["c2"]["priority"] == 0


# --------------------------------------------------------------------------- __init__ cwd persistence


def test_cwd_persistence_runs_off_event_loop_for_thread_safe_store(tmp_path):
    bridge = _load_bridge_package()
    db_path = tmp_path / "state.db"
    conn = sqlite3.connect(str(db_path), check_same_thread=False)
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT)")
    conn.execute("INSERT INTO sessions (id, cwd) VALUES ('sess-1', NULL)")
    conn.commit()

    entered, release = threading.Event(), threading.Event()
    main_thread = threading.get_ident()
    worker_threads: list[int] = []

    class BlockingStore:
        def update_session_cwd(self, sid: str, cwd: str) -> None:
            worker_threads.append(threading.get_ident())
            entered.set()
            assert release.wait(timeout=2.0), "event loop was blocked during persist_session_cwd"
            conn.execute("UPDATE sessions SET cwd = ? WHERE id = ?", (cwd, sid))
            conn.commit()

    adapter = SimpleNamespace(_db=BlockingStore())
    req = FakeRequest({"title": "Demo", "cwd": "/workspace/demo-app"})

    async def orig():
        return SimpleNamespace(
            status=201,
            body=json.dumps({"session": {"id": "sess-1"}}).encode("utf-8"),
        )

    try:
        response, ticks = _run_while_blocked(
            lambda: bridge._run_with_cwd_persistence(adapter, req, orig),
            entered,
            release,
        )
        assert response.status == 201
        assert json.loads(response.body.decode("utf-8"))["session"]["cwd"] == "/workspace/demo-app"
        assert conn.execute("SELECT cwd FROM sessions WHERE id = 'sess-1'").fetchone() == ("/workspace/demo-app",)
        assert ticks >= 4
        assert worker_threads and worker_threads[0] != main_thread
    finally:
        conn.close()


def test_cwd_persistence_concurrent_shared_raw_connection(tmp_path):
    bridge = _load_bridge_package()
    db_path = tmp_path / "shared.db"
    conn = sqlite3.connect(str(db_path), check_same_thread=False)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT)")
    for i in range(8):
        conn.execute("INSERT INTO sessions (id, cwd) VALUES (?, NULL)", (f"sess-{i}",))
    conn.commit()
    adapter = SimpleNamespace(_db=SimpleNamespace(_conn=conn))

    async def exercise():
        async def create_one(i: int):
            req = FakeRequest({"cwd": f"/workspace/app-{i}"})

            async def orig():
                return SimpleNamespace(
                    status=201,
                    body=json.dumps({"session": {"id": f"sess-{i}"}}).encode("utf-8"),
                )

            return await bridge._run_with_cwd_persistence(adapter, req, orig)

        responses = await asyncio.gather(*(create_one(i) for i in range(8)))
        for i, resp in enumerate(responses):
            assert json.loads(resp.body.decode("utf-8"))["session"]["cwd"] == f"/workspace/app-{i}"

    try:
        asyncio.run(exercise())
        rows = dict(conn.execute("SELECT id, cwd FROM sessions").fetchall())
        assert all(rows[f"sess-{i}"] == f"/workspace/app-{i}" for i in range(8))
    finally:
        conn.close()


# --------------------------------------------------------------------------- attachments


def test_attachments_capabilities_runs_off_event_loop(monkeypatch):
    at = _load_sub("attachments")
    entered, release = threading.Event(), threading.Event()
    main_thread = threading.get_ident()
    worker_threads: list[int] = []

    def blocking_vision_lookup():
        worker_threads.append(threading.get_ident())
        entered.set()
        assert release.wait(timeout=2.0), "event loop was blocked during attachments.handle_capabilities"
        return lambda *_a: True

    monkeypatch.setattr(at, "_vision_lookup", blocking_vision_lookup)
    response, ticks = _run_while_blocked(
        lambda: at.handle_capabilities(OpenAdapter(), FakeRequest()),
        entered,
        release,
    )
    assert _status(response) == 200
    assert _body(response)["vision"] is True
    assert ticks >= 4
    assert worker_threads and worker_threads[0] != main_thread


# --------------------------------------------------------------------------- model_chain & provider_auth


def test_model_chain_put_can_write_runs_off_event_loop():
    mc = _load_sub("model_chain")
    entered, release = threading.Event(), threading.Event()
    main_thread = threading.get_ident()
    worker_threads: list[int] = []

    class BlockingAccess:
        def can_write(self):
            worker_threads.append(threading.get_ident())
            entered.set()
            assert release.wait(timeout=2.0), "event loop was blocked during access.can_write()"
            return True

        def write_chain(self, requested):
            return list(requested)

    req = FakeRequest({"chain": [{"provider": "provider-a", "model": "model-1"}]})
    response, ticks = _run_while_blocked(
        lambda: mc.handle_put_chain(OpenAdapter(), req, BlockingAccess()),
        entered,
        release,
    )
    assert _status(response) == 200
    assert _body(response)["chain"] == [{"provider": "provider-a", "model": "model-1"}]
    assert ticks >= 4
    assert worker_threads and all(tid != main_thread for tid in worker_threads)


def test_provider_auth_login_poll_runs_off_event_loop():
    pa = _load_sub("provider_auth")
    entered, release = threading.Event(), threading.Event()
    main_thread = threading.get_ident()
    worker_threads: list[int] = []

    class BlockingAccess:
        def get_session(self, _session_id):
            worker_threads.append(threading.get_ident())
            entered.set()
            assert release.wait(timeout=2.0), "event loop was blocked during handle_login_poll"
            return {"provider": "provider-device", "status": "pending"}

        def redactor(self):
            return None

    req = FakeRequest(match_info={"provider_id": "provider-device", "session_id": "sess-1"})
    response, ticks = _run_while_blocked(
        lambda: pa.handle_login_poll(OpenAdapter(), req, BlockingAccess()),
        entered,
        release,
    )
    assert _status(response) == 200
    assert _body(response)["status"] == "pending"
    assert ticks >= 4
    assert worker_threads and worker_threads[0] != main_thread


# --------------------------------------------------------------------------- live aiohttp /health proof


def test_real_aiohttp_health_remains_responsive_during_blocking_routes(monkeypatch):
    pytest.importorskip("aiohttp")
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer

    st = _load_sub("session_titles")
    ap = _load_sub("account_pool")
    at = _load_sub("attachments")

    entered, release = threading.Event(), threading.Event()

    class SlowHermes:
        def call_llm(self):
            entered.set()
            assert release.wait(timeout=3.0)
            return lambda **_k: None

        def native_titling(self):
            return {"enabled": False, "model": False}

    monkeypatch.setattr(
        ap,
        "_load_hermes_auth",
        lambda: (
            lambda _p=None: (entered.set(), release.wait(timeout=3.0), {"demo": [{"id": "a1", "label": "A1", "priority": 0}]})[2],
            lambda _p, u, **_k: u,
        ),
    )
    monkeypatch.setattr(
        at,
        "_vision_lookup",
        lambda: (entered.set(), release.wait(timeout=3.0), lambda *_a: True)[2],
    )

    adapter = OpenAdapter()

    async def health(_request):
        return web.json_response({"ok": True})

    async def titles(request):
        return await st.handle_capabilities(adapter, request, SlowHermes())

    async def pool(request):
        return await ap.handle_list_pool(adapter, request)

    async def att(request):
        return await at.handle_capabilities(adapter, request)

    async def exercise():
        app = web.Application()
        app.router.add_get("/health", health)
        app.router.add_get("/titles", titles)
        app.router.add_get("/pool", pool)
        app.router.add_get("/att", att)
        async with TestClient(TestServer(app)) as client:
            for path in ("/titles", "/pool", "/att"):
                entered.clear()
                release.clear()
                route_task = asyncio.create_task(client.get(path))
                while not entered.is_set():
                    await asyncio.sleep(0.005)
                # Must answer /health immediately while the route is blocked in its worker thread.
                async with asyncio.timeout(1.0):
                    async with client.get("/health") as hresp:
                        assert hresp.status == 200
                        assert await hresp.json() == {"ok": True}
                release.set()
                resp = await asyncio.wait_for(route_task, timeout=2.0)
                assert resp.status == 200
                resp.release()

    asyncio.run(exercise())


def test_approvals_list_offloads_bridge_meta_off_event_loop(monkeypatch):
    approvals = _load_sub("approvals")
    entered, release = threading.Event(), threading.Event()
    main_thread = threading.get_ident()
    worker_threads: list[int] = []

    def blocking_meta():
        worker_threads.append(threading.get_ident())
        entered.set()
        assert release.wait(timeout=2.0), "event loop was blocked during handle_list_approvals"
        return {"version": 1, "self_update": True}

    monkeypatch.setattr(approvals, "_bridge_meta", blocking_meta)
    adapter = OpenAdapter()

    response, ticks = _run_while_blocked(
        lambda: approvals.handle_list_approvals(adapter, FakeRequest()),
        entered,
        release,
    )
    assert _status(response) == 200
    body = _body(response)
    assert body["bridge"]["self_update"] is True
    assert body["approvals"] == []
    assert ticks >= 4
    assert worker_threads and worker_threads[0] != main_thread
