from __future__ import annotations

import asyncio
import importlib.util
import json
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    path = Path(__file__).resolve().parents[1] / "git_changes.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge_git_changes", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gc = _load()

needs_git = pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


class FakeRequest:
    def __init__(self, **query):
        self.query = query


class OpenAdapter:
    def _check_auth(self, request):
        return None


class ClosedAdapter:
    def _check_auth(self, request):
        return SimpleNamespace(status=401, text='{"error":"denied"}')


def _changes(adapter=None, **query):
    return asyncio.run(gc.handle_changes(adapter or OpenAdapter(), FakeRequest(**query)))


def _diff(adapter=None, **query):
    return asyncio.run(gc.handle_diff(adapter or OpenAdapter(), FakeRequest(**query)))


def _git(folder: Path, *args: str) -> None:
    subprocess.run(
        ("git", "-c", "user.name=Demo", "-c", "user.email=demo@example.com", "-c", "core.autocrlf=false", *args),
        cwd=folder,
        check=True,
        capture_output=True,
    )


@pytest.fixture
def repo(tmp_path):
    """An invented repository with one commit and a few changes on top of it."""
    root = tmp_path / "demo-app"
    (root / "src").mkdir(parents=True)
    (root / "src" / "app.ts").write_bytes(b"one\ntwo\nthree\n")
    (root / "old.txt").write_bytes(b"bye\n")
    (root / "README.md").write_bytes(b"# Demo\n")
    _git(root, "init", "--quiet", "--initial-branch=main")
    _git(root, "add", ".")
    _git(root, "commit", "--quiet", "-m", "first")
    (root / "src" / "app.ts").write_bytes(b"one\n2\nthree\nfour\n")
    (root / "old.txt").unlink()
    (root / "notes.md").write_bytes(b"a\nb")
    (root / ".env").write_bytes(b"TOKEN=demo\n")
    return root


def test_repository_paths_cannot_lead_out_of_the_repository():
    for good in ("README.md", "src/lib/app.ts", "docs/new name.md", "-dash.txt", ":colon"):
        assert gc.is_safe_repo_path(good), good
    for bad in ("", "../outside.md", "src/../../outside.md", "/etc/hosts", "\\share", "./a.md", "a\x00b", " a.md", None, 7):
        assert not gc.is_safe_repo_path(bad), bad


def test_secret_paths_are_recognised():
    for path in ("/workspace/demo-app/.env", "/workspace/demo-app/.env.local", "/home/demo/.ssh/config", "/workspace/demo-app/server.pem", "/workspace/demo-app/id_ed25519"):
        assert gc.is_secret_path(path), path
    assert not gc.is_secret_path("/workspace/demo-app/src/env.ts")


def test_a_missing_or_relative_folder_is_no_folder(tmp_path):
    for cwd in (None, "", "demo-app", "//fileserver/share", str(tmp_path / "gone")):
        response = _changes(cwd=cwd)
        assert response.status == 200
        assert _body(response) == {"status": "no_folder"}


@needs_git
def test_a_folder_outside_a_repository_is_not_repo(tmp_path):
    assert _body(_changes(cwd=str(tmp_path)))["status"] == "not_repo"


def test_git_not_installed_is_reported(tmp_path, monkeypatch):
    def missing(*args, **kwargs):
        raise FileNotFoundError("git")

    monkeypatch.setattr(gc.subprocess, "Popen", missing)
    assert _body(_changes(cwd=str(tmp_path))) == {"status": "no_git"}
    answer = _body(_diff(root=str(tmp_path), path="a.md"))
    assert answer["status"] == "no_git"


@needs_git
def test_lists_changes_as_git_reports_them(repo):
    payload = _body(_changes(cwd=str(repo / "src")))
    assert payload["status"] == "ok"
    assert Path(payload["root"]).resolve() == repo.resolve()
    assert payload["branch"] == "main"
    assert payload["truncated"] is False
    entries = [entry for entry in payload["porcelain"].split("\x00") if entry]
    assert sorted(entries) == sorted([" M src/app.ts", " D old.txt", "?? notes.md", "?? .env"])
    assert "2\t1\tsrc/app.ts" in payload["numstat"].split("\x00")
    assert "0\t1\told.txt" in payload["numstat"].split("\x00")
    assert payload["untracked_lines"]["notes.md"] == 2


@needs_git
def test_a_repository_without_a_commit_is_listed(tmp_path):
    root = tmp_path / "fresh"
    root.mkdir()
    _git(root, "init", "--quiet")
    (root / "README.md").write_bytes(b"# Demo\n")
    payload = _body(_changes(cwd=str(root)))
    assert payload["status"] == "ok"
    assert "?? README.md" in payload["porcelain"].split("\x00")
    shown = _body(_diff(root=str(root), path="README.md", untracked="1"))
    assert shown["status"] == "ok"
    assert "+# Demo" in shown["diff"]


@needs_git
def test_diffs_tracked_untracked_and_deleted_files(repo):
    root = _body(_changes(cwd=str(repo)))["root"]
    modified = _body(_diff(root=root, path="src/app.ts"))
    assert modified["status"] == "ok"
    assert "-two" in modified["diff"] and "+four" in modified["diff"]

    untracked = _body(_diff(root=root, path="notes.md", untracked="1"))
    assert untracked["status"] == "ok"
    assert "new file" in untracked["diff"] and "+a" in untracked["diff"]

    deleted = _body(_diff(root=root, path="old.txt"))
    assert "-bye" in deleted["diff"]

    unchanged = _body(_diff(root=root, path="README.md"))
    assert unchanged == {"status": "ok", "diff": ""}

    assert _body(_diff(root=root, path="gone.md", untracked="1"))["status"] == "missing"


def test_refuses_paths_outside_the_repository_and_secret_files(tmp_path):
    for path in ("../outside.md", "/etc/hosts", "", None):
        response = _diff(root=str(tmp_path), path=path)
        assert response.status == 400
        assert _body(response)["error"]["type"] == "iris_bridge_error"
    response = _diff(root=str(tmp_path), path="a.md", old_path="../b.md")
    assert response.status == 400

    for path in (".env", ".ssh/config", "server.pem"):
        response = _diff(root=str(tmp_path), path=path, untracked="1")
        assert response.status == 403
        assert "diff" not in _body(response)

    assert _body(_diff(root=str(tmp_path / "gone"), path="a.md"))["status"] == "not_repo"


@needs_git
def test_a_diff_over_the_limit_is_too_large(repo, monkeypatch):
    monkeypatch.setattr(gc, "MAX_DIFF_BYTES", 16)
    root = _body(_changes(cwd=str(repo)))["root"]
    assert _body(_diff(root=root, path="src/app.ts"))["status"] == "too_large"
    (repo / "big.txt").write_bytes(b"x" * 64)
    assert _body(_diff(root=root, path="big.txt", untracked="1"))["status"] == "too_large"


def test_requests_without_a_passing_auth_check_are_refused(tmp_path):
    for call in (_changes, _diff):
        assert call(ClosedAdapter(), cwd=str(tmp_path), root=str(tmp_path), path="a.md").status == 401
        missing = call(SimpleNamespace(), cwd=str(tmp_path), root=str(tmp_path), path="a.md")
        assert missing.status == 503


def test_install_routes_extends_the_route_table_once():
    class Adapter:
        def _http_route_table(self):
            return [("GET", "/health", lambda request: None)]

    assert gc.install_routes(Adapter) is True
    assert gc.install_routes(Adapter) is True
    rows = Adapter()._http_route_table()
    paths = [row[1] for row in rows]
    assert paths.count(gc.CHANGES_PATH) == 1
    assert paths.count(gc.DIFF_PATH) == 1
    assert gc.install_routes(None) is False
