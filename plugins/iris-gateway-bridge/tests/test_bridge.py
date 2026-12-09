from __future__ import annotations

import asyncio
import importlib.util
import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace


def _load_plugin():
    plugin_path = Path(__file__).resolve().parents[1] / "__init__.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge", plugin_path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_apply_api_server_patches_exposes_project_metadata_idempotently():
    plugin = _load_plugin()

    class FakeAdapter:
        @staticmethod
        def _session_response(session: dict) -> dict:
            return {"id": session["id"], "title": session.get("title")}

    def fake_session_row(session, entry=None):
        return {"id": session.session_id, "title": session.title}

    fake_api = SimpleNamespace(_session_row=fake_session_row, APIServerAdapter=FakeAdapter)

    assert plugin.apply_api_server_patches(fake_api) is True
    # Calling twice must stay idempotent.
    assert plugin.apply_api_server_patches(fake_api) is True

    fake_session = SimpleNamespace(
        session_id="sess_1",
        title="Feature work",
        cwd="/workspace/demo-app",
        git_branch="feat/demo",
        git_repo_root="/workspace/demo-app",
        billing_provider="provider-a",
        last_activity_at=1700000123.0,
    )

    row = fake_api._session_row(fake_session)
    assert row["cwd"] == "/workspace/demo-app"
    assert row["git_branch"] == "feat/demo"
    assert row["billing_provider"] == "provider-a"

    resp = fake_api.APIServerAdapter._session_response(row)
    assert resp["id"] == "sess_1"
    assert resp["cwd"] == "/workspace/demo-app"
    assert resp["git_branch"] == "feat/demo"
    assert resp["git_repo_root"] == "/workspace/demo-app"
    assert resp["last_activity_at"] == 1700000123.0


def test_create_session_patch_persists_cwd_and_updates_response():
    plugin = _load_plugin()

    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT)")
    conn.execute("INSERT INTO sessions (id, cwd) VALUES ('sess_new', NULL)")
    conn.commit()

    class FakeResponse:
        def __init__(self, payload: dict, status: int = 201):
            self.status = status
            self.body = json.dumps(payload).encode("utf-8")

    class FakeRequest:
        def __init__(self, payload: dict):
            self._payload = payload

        async def json(self):
            return self._payload

    class FakeAdapter:
        def __init__(self):
            self._db = SimpleNamespace(_conn=conn)

        @staticmethod
        def _session_response(session: dict) -> dict:
            return {"id": session["id"], "title": session.get("title")}

        async def _handle_create_session(self, request):
            # Simulates stock Hermes ignoring `cwd` on POST /api/sessions.
            body = await request.json()
            return FakeResponse(
                {"session": {"id": "sess_new", "title": body.get("title")}},
                status=201,
            )

    def fake_session_row(session, entry=None):
        return {"id": session.session_id, "title": session.title}

    fake_api = SimpleNamespace(_session_row=fake_session_row, APIServerAdapter=FakeAdapter)
    assert plugin.apply_api_server_patches(fake_api) is True
    # Re-applying stays idempotent.
    assert plugin.apply_api_server_patches(fake_api) is True

    adapter = FakeAdapter()
    resp = asyncio.run(
        adapter._handle_create_session(
            FakeRequest({"title": "Demo", "cwd": "/workspace/demo-app"})
        )
    )
    parsed = json.loads(resp.body.decode("utf-8"))
    assert parsed["session"]["cwd"] == "/workspace/demo-app"

    row = conn.execute("SELECT cwd FROM sessions WHERE id = 'sess_new'").fetchone()
    assert row == ("/workspace/demo-app",)


def test_create_session_patch_ignores_blank_cwd():
    plugin = _load_plugin()

    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT)")
    conn.execute("INSERT INTO sessions (id, cwd) VALUES ('sess_blank', NULL)")
    conn.commit()

    class FakeResponse:
        def __init__(self, payload: dict, status: int = 201):
            self.status = status
            self.body = json.dumps(payload).encode("utf-8")

    class FakeRequest:
        async def json(self):
            return {"title": "No folder", "cwd": "   "}

    class FakeAdapter:
        def __init__(self):
            self._db = SimpleNamespace(_conn=conn)

        @staticmethod
        def _session_response(session: dict) -> dict:
            return {"id": session["id"]}

        async def _handle_create_session(self, request):
            await request.json()
            return FakeResponse({"session": {"id": "sess_blank"}}, status=201)

    fake_api = SimpleNamespace(
        _session_row=lambda s, entry=None: {"id": s.session_id},
        APIServerAdapter=FakeAdapter,
    )
    assert plugin.apply_api_server_patches(fake_api) is True

    adapter = FakeAdapter()
    resp = asyncio.run(adapter._handle_create_session(FakeRequest()))
    parsed = json.loads(resp.body.decode("utf-8"))
    assert "cwd" not in parsed["session"]

    row = conn.execute("SELECT cwd FROM sessions WHERE id = 'sess_blank'").fetchone()
    assert row == (None,)


def test_create_session_route_table_patch_persists_cwd_for_any_handler_name():
    plugin = _load_plugin()

    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT)")
    conn.execute("INSERT INTO sessions (id, cwd) VALUES ('sess_route', NULL)")
    conn.commit()

    class FakeResponse:
        def __init__(self, payload: dict, status: int = 201):
            self.status = status
            self.body = json.dumps(payload).encode("utf-8")

    class FakeRequest:
        def __init__(self, payload: dict):
            self._payload = payload

        async def json(self):
            return self._payload

    class FakeAdapter:
        def __init__(self):
            self._db = SimpleNamespace(_conn=conn)

        @staticmethod
        def _session_response(session: dict) -> dict:
            return {"id": session["id"]}

        def _http_route_table(self):
            return [
                ("POST", "/api/sessions", self._custom_session_create),
                ("GET", "/api/sessions", self._list_sessions),
            ]

        async def _custom_session_create(self, request):
            await request.json()
            return FakeResponse({"session": {"id": "sess_route"}}, status=201)

        async def _list_sessions(self, request):
            return FakeResponse({"data": []}, status=200)

    fake_api = SimpleNamespace(
        _session_row=lambda s, entry=None: {"id": s.session_id},
        APIServerAdapter=FakeAdapter,
    )
    assert plugin.apply_api_server_patches(fake_api) is True
    # Re-applying stays idempotent.
    assert plugin.apply_api_server_patches(fake_api) is True

    adapter = FakeAdapter()
    routes = adapter._http_route_table()
    post_handler = next(h for m, p, h in routes if m == "POST" and p == "/api/sessions")
    resp = asyncio.run(post_handler(FakeRequest({"cwd": "/workspace/target-proj"})))
    parsed = json.loads(resp.body.decode("utf-8"))
    assert parsed["session"]["cwd"] == "/workspace/target-proj"

    row = conn.execute("SELECT cwd FROM sessions WHERE id = 'sess_route'").fetchone()
    assert row == ("/workspace/target-proj",)


def test_persist_session_cwd_skips_async_or_unusable_getter_and_falls_back_to_db():
    plugin = _load_plugin()

    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT)")
    conn.execute("INSERT INTO sessions (id, cwd) VALUES ('sess_async', NULL)")
    conn.commit()

    class AdapterWithAsyncGetter:
        def __init__(self):
            self._db = SimpleNamespace(_conn=conn)

        async def _get_session_db(self, request):
            return self._db

        def _resolve_session_db(self, request):
            return object()

    adapter = AdapterWithAsyncGetter()
    assert plugin.persist_session_cwd(adapter, "sess_async", "/workspace/fallback", request=object()) is True
    row = conn.execute("SELECT cwd FROM sessions WHERE id = 'sess_async'").fetchone()
    assert row == ("/workspace/fallback",)
