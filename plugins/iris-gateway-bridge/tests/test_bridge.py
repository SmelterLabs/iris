from __future__ import annotations

import importlib.util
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
