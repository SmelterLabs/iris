from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    path = Path(__file__).resolve().parents[1] / "file_tree.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge_file_tree", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ft = _load()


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


class NoAuthAdapter:
    pass


def _run(coro):
    return asyncio.run(coro)


def _tree(**query):
    return _run(ft.handle_tree(OpenAdapter(), FakeRequest(**query)))


def _git(**query):
    return _run(ft.handle_git_status(OpenAdapter(), FakeRequest(**query)))


@pytest.fixture
def project(tmp_path):
    """An invented project: sources, a document, dependencies and version-control data."""
    root = tmp_path / "demo-app"
    (root / "src" / "lib").mkdir(parents=True)
    (root / "Docs").mkdir()
    (root / "node_modules").mkdir()
    (root / ".git").mkdir()
    (root / "__pycache__").mkdir()
    (root / "README.md").write_bytes(b"# Demo\n")
    (root / "app.ts").write_text("export {};\n", encoding="utf-8")
    (root / ".gitignore").write_text("target\n", encoding="utf-8")
    (root / "src" / "main.py").write_text("print('demo')\n", encoding="utf-8")
    return root


# --------------------------------------------------------------------------- listing


def test_lists_one_level_with_folders_first_and_marks_hidden_names(project):
    payload = ft.describe_tree(str(project))
    assert payload["path"] == os.path.realpath(project)
    assert payload["name"] == "demo-app"
    assert payload["truncated"] is False

    names = [entry["name"] for entry in payload["entries"]]
    assert names == [".git", "__pycache__", "Docs", "node_modules", "src", ".gitignore", "app.ts", "README.md"]
    # One level only: nothing from inside `src`.
    assert "main.py" not in names

    by_name = {entry["name"]: entry for entry in payload["entries"]}
    for hidden in (".git", "node_modules", "__pycache__"):
        assert by_name[hidden]["hidden"] is True
    for shown in ("Docs", "src", ".gitignore", "README.md"):
        assert by_name[shown]["hidden"] is False
    assert by_name["src"]["kind"] == "folder"
    assert by_name["src"]["size"] is None
    assert by_name["README.md"]["kind"] == "file"
    assert by_name["README.md"]["size"] == len("# Demo\n")
    assert by_name["src"]["path"] == os.path.join(os.path.realpath(project), "src")

    inner = ft.describe_tree(by_name["src"]["path"])
    assert [entry["name"] for entry in inner["entries"]] == ["lib", "main.py"]


def test_hidden_names_are_matched_whole_and_without_regard_to_case():
    assert ft.is_hidden_name("node_modules")
    assert ft.is_hidden_name("Node_Modules")
    assert ft.is_hidden_name("target")
    assert not ft.is_hidden_name("targets")
    assert not ft.is_hidden_name(".github")


def test_a_long_folder_is_cut_and_says_so(tmp_path):
    for index in range(5):
        (tmp_path / f"file-{index}.txt").write_text("x", encoding="utf-8")
    payload = ft.describe_tree(str(tmp_path), limit=3)
    assert len(payload["entries"]) == 3
    assert payload["truncated"] is True


def test_an_empty_folder_lists_nothing(tmp_path):
    payload = ft.describe_tree(str(tmp_path))
    assert payload["entries"] == []
    assert payload["truncated"] is False


@pytest.mark.parametrize("path", ["", "src", "./src", "..", "demo\x00app", None, 7])
def test_relative_and_malformed_paths_are_refused(path):
    with pytest.raises(ft.TreeError) as caught:
        ft.resolve_folder(path)
    assert caught.value.status == 400


@pytest.mark.parametrize("path", ["\\\\fileserver\\share\\demo-app", "//fileserver/share/demo-app"])
def test_network_paths_are_refused(path):
    with pytest.raises(ft.TreeError) as caught:
        ft.resolve_folder(path)
    assert caught.value.status == 400
    assert "network share" in caught.value.message


def test_folders_that_hold_credentials_are_refused_wherever_a_path_leads(project):
    keys = project / ".ssh"
    keys.mkdir()
    (keys / "config").write_text("Host demo", encoding="utf-8")

    for path in (keys, project / "src" / ".." / ".ssh"):
        response = _tree(path=str(path))
        assert response.status == 403
        assert _body(response)["error"]["code"] == "path_denied"
        assert "config" not in response.text


@pytest.mark.skipif(os.name == "nt", reason="creating links needs extra rights on Windows")
def test_a_link_to_a_refused_folder_is_refused(project):
    keys = project / ".ssh"
    keys.mkdir()
    link = project / "keys"
    link.symlink_to(keys, target_is_directory=True)
    assert _tree(path=str(link)).status == 403


# --------------------------------------------------------------------------- git status


def test_parses_porcelain_status_records():
    output = (
        b" M src/app.ts\x00M  src/lib/util.ts\x00A  src/new.ts\x00AM src/fresh.ts\x00"
        b"?? notes.txt\x00?? scratch/\x00 D src/old.ts\x00D  src/gone.ts\x00"
        b"R  src/renamed.ts\x00src/before.ts\x00UU src/conflict.ts\x00!! dist/\x00"
    )
    entries, truncated = ft.parse_porcelain_status(output)
    assert truncated is False
    kinds = {entry["path"]: entry["status"] for entry in entries}
    assert kinds == {
        "src/app.ts": "modified",
        "src/lib/util.ts": "modified",
        "src/new.ts": "added",
        "src/fresh.ts": "added",
        "notes.txt": "untracked",
        "scratch": "untracked",
        "src/old.ts": "deleted",
        "src/gone.ts": "deleted",
        "src/renamed.ts": "modified",
        "src/conflict.ts": "modified",
    }
    dirs = {entry["path"]: entry["dir"] for entry in entries}
    assert dirs["scratch"] is True
    assert dirs["notes.txt"] is False


def test_porcelain_paths_are_made_relative_to_the_asked_folder():
    output = b" M packages/web/src/app.ts\x00?? packages/web/notes.txt\x00 M packages/api/main.py\x00"
    entries, _ = ft.parse_porcelain_status(output, "packages/web/")
    assert [entry["path"] for entry in entries] == ["src/app.ts", "notes.txt"]


def test_porcelain_parsing_survives_odd_input_and_honours_the_limit():
    assert ft.parse_porcelain_status(b"") == ([], False)
    assert ft.parse_porcelain_status(b"garbage\x00\x00M\x00") == ([], False)
    entries, truncated = ft.parse_porcelain_status(b" M a.ts\x00 M b.ts\x00 M c.ts\x00", limit=2)
    assert len(entries) == 2
    assert truncated is True


def test_git_status_reports_each_way_git_can_fail(project):
    def scripted(*answers):
        calls = iter(answers)
        return lambda _folder, _args: next(calls)

    assert ft.describe_git_status(str(project), run=scripted(None))["status"] == "unavailable"
    assert ft.describe_git_status(str(project), run=scripted((False, b"")))["status"] == "not_a_repo"
    assert ft.describe_git_status(str(project), run=scripted((True, b""), None))["status"] == "unavailable"
    assert ft.describe_git_status(str(project), run=scripted((True, b""), (False, b"")))["status"] == "error"

    done = ft.describe_git_status(
        str(project), run=scripted((True, b"web/\n"), (True, b" M web/app.ts\x00?? web/new/\x00"))
    )
    assert done["status"] == "ok"
    assert done["entries"] == [
        {"path": "app.ts", "status": "modified", "dir": False},
        {"path": "new", "status": "untracked", "dir": True},
    ]
    assert ft.describe_git_status(str(project / "gone"))["status"] == "not_a_repo"


def test_git_is_run_without_optional_locks_and_without_the_repository_monitor_hook(project, monkeypatch):
    seen = {}

    def fake_run(command, **kwargs):
        seen["command"] = command
        seen["kwargs"] = kwargs
        return SimpleNamespace(returncode=0, stdout=b"")

    monkeypatch.setattr(ft.subprocess, "run", fake_run)
    assert ft._run_git(str(project), ["status"]) == (True, b"")
    command = seen["command"]
    assert command[0] == "git"
    assert "--no-optional-locks" in command
    assert "core.fsmonitor=false" in command
    assert command[command.index("-C") + 1] == str(project)
    assert seen["kwargs"]["timeout"] == ft.GIT_TIMEOUT_SECONDS

    def missing(*_args, **_kwargs):
        raise FileNotFoundError("git")

    monkeypatch.setattr(ft.subprocess, "run", missing)
    assert ft._run_git(str(project), ["status"]) is None


@pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")
def test_reads_the_status_of_a_real_repository(tmp_path):
    root = tmp_path / "demo-app"
    (root / "web").mkdir(parents=True)
    subprocess.run(["git", "init", "--quiet", str(root)], check=True)
    (root / "web" / "staged.ts").write_text("export {};\n", encoding="utf-8")
    (root / "web" / "loose.ts").write_text("export {};\n", encoding="utf-8")
    (root / "top.md").write_text("# Top\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(root), "add", "web/staged.ts"], check=True)

    whole = {entry["path"]: entry["status"] for entry in ft.describe_git_status(str(root))["entries"]}
    assert whole["web/staged.ts"] == "added"
    assert whole["web/loose.ts"] == "untracked"
    assert whole["top.md"] == "untracked"

    part = ft.describe_git_status(str(root / "web"))
    assert part["status"] == "ok"
    assert sorted(entry["path"] for entry in part["entries"]) == ["loose.ts", "staged.ts"]


# --------------------------------------------------------------------------- HTTP handlers


def test_handlers_refuse_unauthenticated_calls(project):
    for handler in (ft.handle_tree, ft.handle_git_status):
        closed = _run(handler(ClosedAdapter(), FakeRequest(path=str(project))))
        assert closed.status == 401
        assert "README" not in closed.text

        missing = _run(handler(NoAuthAdapter(), FakeRequest(path=str(project))))
        assert missing.status == 503
        assert _body(missing)["error"]["code"] == "auth_check_unavailable"


def test_tree_handler_lists_a_folder(project):
    response = _tree(path=str(project))
    assert response.status == 200
    body = _body(response)
    assert body["bridge"] == {"version": ft.BRIDGE_API_VERSION}
    assert {"name": "README.md", "kind": "file"}.items() <= body["entries"][-1].items()


def test_tree_handler_reports_missing_file_and_relative_paths(project):
    missing = _tree(path=str(project / "gone"))
    assert missing.status == 404
    assert _body(missing)["error"] == {
        "message": "This folder does not exist on the host.",
        "type": "iris_bridge_error",
        "code": "folder_not_found",
    }

    a_file = _tree(path=str(project / "README.md"))
    assert a_file.status == 400
    assert _body(a_file)["error"]["code"] == "not_a_directory"

    relative = _tree(path="demo-app")
    assert relative.status == 400
    assert _body(relative)["error"]["code"] == "path_not_absolute"

    assert _tree().status == 400


def test_git_handler_answers_for_a_folder_that_is_no_repository(tmp_path, monkeypatch):
    monkeypatch.setattr(ft, "_run_git", lambda _folder, _args: (False, b""))
    response = _run(
        ft._serve(
            OpenAdapter(),
            FakeRequest(path=str(tmp_path)),
            lambda raw: ft.describe_git_status(raw, run=ft._run_git),
            "git status failed",
        )
    )
    assert response.status == 200
    assert _body(response)["status"] == "not_a_repo"
    assert _git(path="demo-app").status == 400


def test_handler_hides_unexpected_errors(project, monkeypatch):
    def boom(*_args, **_kwargs):
        raise RuntimeError(f"cannot read {project / 'private'}")

    monkeypatch.setattr(ft, "describe_tree", boom)
    response = _tree(path=str(project))
    assert response.status == 500
    assert "private" not in response.text
    assert _body(response)["error"]["code"] == "tree_failed"


def test_install_routes_extends_the_route_table_idempotently(project):
    class FakeAdapter:
        def _http_route_table(self):
            return [("GET", "/health", "health-handler")]

        def _check_auth(self, request):
            return None

    assert ft.install_routes(FakeAdapter) is True
    assert ft.install_routes(FakeAdapter) is True

    routes = FakeAdapter()._http_route_table()
    assert routes[0] == ("GET", "/health", "health-handler")
    assert [(m, p) for m, p, _ in routes[1:]] == [
        ("GET", ft.TREE_ROUTE_PATH),
        ("GET", ft.GIT_STATUS_ROUTE_PATH),
    ]

    handler = routes[1][2]
    assert asyncio.iscoroutinefunction(handler)
    assert _run(handler(FakeRequest(path=str(project)))).status == 200


def test_install_routes_skips_when_the_adapter_layout_changed():
    class NoTable:
        pass

    assert ft.install_routes(NoTable) is False
    assert ft.install_routes(None) is False
