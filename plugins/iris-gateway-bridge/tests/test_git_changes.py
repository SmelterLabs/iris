from __future__ import annotations

import asyncio
import importlib
import json
import shutil
import subprocess
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    """The module inside a package of its own, as the gateway loads it."""
    package = types.ModuleType("iris_git_changes_test")
    package.__path__ = [str(Path(__file__).resolve().parents[1])]
    sys.modules[package.__name__] = package
    return importlib.import_module(f"{package.__name__}.git_changes")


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


def test_names_and_patch_are_split():
    output = b":100644 100644 1a 2b M\x00a b\x00:100644 100644 1a 1a R100\x00old\x00new\x00\x00diff --git"
    assert gc.split_named_patch(output) == (["a b", "old", "new"], b"diff --git")
    assert gc.split_named_patch(b"") == ([], b"")
    assert gc.split_named_patch(b":100644 100644 1a 2b M\x00a\x00") == (["a"], b"")
    for other in (b"diff --git a", b"\x00diff --git a", b":100644 100644 1a 2b M\x00a", b":1 1 a b R100\x00a\x00"):
        assert gc.split_named_patch(other) is None, other


def test_a_missing_or_relative_folder_is_no_folder(tmp_path):
    for cwd in (None, "", "demo-app", "//fileserver/share", str(tmp_path / "gone")):
        response = _changes(cwd=cwd)
        assert response.status == 200
        assert _body(response) == {"status": "no_folder"}


@needs_git
def test_a_folder_outside_a_repository_is_not_repo(tmp_path):
    assert _body(_changes(cwd=str(tmp_path)))["status"] == "not_repo"


def test_git_not_installed_is_reported(tmp_path, monkeypatch):
    monkeypatch.setenv("PATH", str(tmp_path))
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


def _denied(answer) -> bool:
    return answer.status == 403 and _body(answer)["error"]["code"] == "path_denied" and "diff" not in _body(answer)


@needs_git
def test_a_folder_is_shown_unless_a_file_that_holds_keys_is_in_it(repo):
    (repo / "config").mkdir()
    (repo / "config" / "app.txt").write_bytes(b"one\n")
    (repo / "config" / "server.pem").write_bytes(b"invented\n")
    _git(repo, "add", "--force", "config")
    _git(repo, "commit", "--quiet", "-m", "second")
    (repo / "config" / "app.txt").write_bytes(b"two\n")
    shown = _body(_diff(root=str(repo), path="config"))
    assert "+two" in shown["diff"]
    (repo / "config" / "server.pem").write_bytes(b"other\n")
    assert _denied(_diff(root=str(repo), path="config"))
    # The folder has become a file: git shows what was in the folder.
    shutil.rmtree(repo / "config")
    (repo / "config").write_bytes(b"three\n")
    assert _denied(_diff(root=str(repo), path="config"))
    new = _body(_diff(root=str(repo), path="config", untracked="1"))["diff"]
    assert "+three" in new and "invented" not in new


@needs_git
def test_a_renamed_file_is_judged_by_both_names(repo):
    (repo / "server.key").write_bytes(b"one\ntwo\nthree\nfour\nfive\n")
    _git(repo, "add", "--force", "server.key")
    _git(repo, "commit", "--quiet", "-m", "second")
    _git(repo, "mv", "server.key", "notes.txt")
    assert _denied(_diff(root=str(repo), path="notes.txt", old_path="server.key"))
    # Alone, the new name shows the whole content as new, and it is an ordinary file by now.
    _git(repo, "mv", "README.md", "GUIDE.md")
    renamed = _body(_diff(root=str(repo), path="GUIDE.md", old_path="README.md"))
    assert "rename from README.md" in renamed["diff"]


@needs_git
def test_only_a_file_git_does_not_know_is_shown_as_new(repo, tmp_path, link_in_place_of):
    root = str(repo)
    (repo / ".gitignore").write_bytes(b"*.local\n")
    (repo / "token.local").write_bytes(b"invented\n")
    assert _body(_diff(root=root, path="token.local", untracked="1")) == {"status": "ok", "diff": ""}
    # A tracked file is compared with the last commit whatever it is called in the request.
    assert "-two" in _body(_diff(root=root, path="src/app.ts", untracked="1"))["diff"]
    if sys.platform != "win32":  # where git takes a junction for a folder and lists what is in it
        (tmp_path / "elsewhere").mkdir()
        (tmp_path / "elsewhere" / "plan.txt").write_bytes(b"invented\n")
        link_in_place_of(repo / "linked", tmp_path / "elsewhere")
        answer = _body(_diff(root=root, path="linked/plan.txt", untracked="1"))
        assert "invented" not in json.dumps(answer)


@needs_git
def test_a_link_to_a_folder_with_keys_is_refused(repo, link_in_place_of):
    (repo / ".ssh").mkdir()
    (repo / ".ssh" / "config").write_bytes(b"invented\n")
    link_in_place_of(repo / "linked", repo / ".ssh")
    assert _denied(_diff(root=str(repo), path="linked/config", untracked="1"))


@needs_git
def test_keys_of_hermes_and_iris_kept_in_a_repository_are_refused(repo, monkeypatch, no_known_homes):
    files = {
        "config.yaml": b"invented\n", "secrets.json": b'{"iris:host:host-local": "invented"}\n',
        "web-devices.json": b"{}\n", "SOUL.md": b"# Agent\n", "settings.json": b"{}\n",
    }  # fmt: skip
    for name, content in files.items():
        (repo / name).write_bytes(content)
    root = str(repo)
    assert _body(_diff(root=root, path="config.yaml", untracked="1"))["status"] == "ok"
    monkeypatch.setenv("HERMES_HOME", root)
    for untracked in ("1", "0"):
        for name in ("config.yaml", "secrets.json", "web-devices.json"):
            assert _denied(_diff(root=root, path=name, untracked=untracked)), name
        assert _body(_diff(root=root, path="SOUL.md", untracked=untracked))["status"] == "ok"
        _git(repo, "add", "--force", *files)
    # A removed key file of an Iris is told by what the diff shows.
    monkeypatch.delenv("HERMES_HOME")
    _git(repo, "commit", "--quiet", "-m", "second")
    (repo / "secrets.json").unlink()
    assert _denied(_diff(root=root, path="secrets.json"))


@needs_git
def test_a_repository_opened_through_a_link_is_judged_by_its_real_place(tmp_path, link_in_place_of):
    root = tmp_path / ".aws"
    root.mkdir()
    _git(root, "init", "--quiet")
    (root / "notes.md").write_bytes(b"invented\n")
    link_in_place_of(tmp_path / "demo-app", root)
    assert _denied(_diff(root=str(tmp_path / "demo-app"), path="notes.md", untracked="1"))


@needs_git
def test_the_patch_is_what_git_shows_for_unusual_names(repo):
    names = ["d\u00e9mo n\u00f6te.txt", "[a] b.txt"] + ([] if sys.platform == "win32" else ['tab\t"q".txt', ":a*b.txt"])
    for name in names:
        (repo / name).write_bytes(b"one\n")
        assert "+one" in _body(_diff(root=str(repo), path=name, untracked="1"))["diff"], name
    _git(repo, "add", *(f"./{name}" for name in names if not name.startswith((":", "["))), ".")
    _git(repo, "commit", "--quiet", "-m", "second")
    for name in names:
        (repo / name).write_bytes(b"two\n")
        command = ("git", "-c", "core.quotepath=false", "--literal-pathspecs", "diff", "HEAD", "--", name)
        plain = subprocess.run(command, cwd=repo, check=True, capture_output=True).stdout.decode("utf-8")
        assert plain and _body(_diff(root=str(repo), path=name))["diff"] == plain, name


@needs_git
def test_a_folder_with_very_many_changes_is_too_large(repo, monkeypatch):
    monkeypatch.setattr(gc, "MAX_DIFF_FILES", 1)
    assert _body(_diff(root=str(repo), path="src"))["status"] == "ok"
    (repo / "src" / "other.ts").write_bytes(b"x\n")
    _git(repo, "add", "src")
    assert _body(_diff(root=str(repo), path="src"))["status"] == "too_large"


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
