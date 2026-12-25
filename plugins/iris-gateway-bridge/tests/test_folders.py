from __future__ import annotations

import asyncio
import importlib
import json
import os
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    """The module inside a package of its own, as the gateway loads it."""
    package = types.ModuleType("iris_folders_test")
    package.__path__ = [str(Path(__file__).resolve().parents[1])]
    sys.modules[package.__name__] = package
    return importlib.import_module(f"{package.__name__}.folders")


fd = _load()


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


def _run(coro):
    return asyncio.run(coro)


def _list(**query):
    return _run(fd.handle_list_dirs(OpenAdapter(), FakeRequest(**query)))


@pytest.fixture
def workspace(tmp_path):
    """An invented folder tree: two visible folders, a hidden one, and two files."""
    root = tmp_path / "workspace"
    (root / "demo-app" / "src").mkdir(parents=True)
    (root / "Docs-Site").mkdir()
    (root / ".cache").mkdir()
    (root / "notes.txt").write_text("not a folder", encoding="utf-8")
    (root / "demo-app" / "README.md").write_text("# Demo", encoding="utf-8")
    return root


# --------------------------------------------------------------------------- pure helpers


def test_clean_path_requires_an_absolute_path():
    home = str(Path.home())
    assert fd.clean_path("", home) == os.path.normpath(home)
    assert fd.clean_path("   ", home) == os.path.normpath(home)
    assert fd.clean_path(None, home) == os.path.normpath(home)
    for bad in ("demo-app", "./demo-app", "../demo-app"):
        with pytest.raises(fd.FolderError) as caught:
            fd.clean_path(bad, home)
        assert caught.value.code == "path_not_absolute"
    for bad in (42, "x" * (fd.MAX_PATH_LENGTH + 1), "/workspace/\x00demo"):
        with pytest.raises(fd.FolderError) as caught:
            fd.clean_path(bad, home)
        assert caught.value.code == "invalid_path"


def test_clean_path_collapses_dot_segments(workspace):
    messy = os.path.join(str(workspace), "demo-app", "..", "Docs-Site", "")
    assert fd.clean_path(messy) == str(workspace / "Docs-Site")


def test_parent_of_stops_at_the_top_of_a_disk(workspace):
    assert fd.parent_of(str(workspace / "demo-app")) == str(workspace)
    top = os.path.abspath(os.sep)
    assert fd.parent_of(top) is None


def test_list_subfolders_returns_folders_only_sorted_by_name(workspace):
    entries, truncated = fd.list_subfolders(str(workspace))
    assert [e["name"] for e in entries] == ["demo-app", "Docs-Site"]
    assert entries[0]["path"] == str(workspace / "demo-app")
    assert truncated is False

    with_hidden, _ = fd.list_subfolders(str(workspace), show_hidden=True)
    assert [e["name"] for e in with_hidden] == [".cache", "demo-app", "Docs-Site"]


def test_list_subfolders_reports_a_cut_list(workspace):
    entries, truncated = fd.list_subfolders(str(workspace), limit=1)
    assert [e["name"] for e in entries] == ["demo-app"]
    assert truncated is True


def test_git_info_reads_the_branch_without_running_git(workspace):
    repo = workspace / "demo-app"
    assert fd.git_info(str(repo)) == {"is_repo": False, "is_root": False, "branch": None}

    (repo / ".git").mkdir()
    (repo / ".git" / "HEAD").write_text("ref: refs/heads/feature/login\n", encoding="utf-8")
    assert fd.git_info(str(repo)) == {"is_repo": True, "is_root": True, "branch": "feature/login"}
    # A folder inside the work tree belongs to the same repository.
    assert fd.git_info(str(repo / "src")) == {"is_repo": True, "is_root": False, "branch": "feature/login"}

    (repo / ".git" / "HEAD").write_text("0123456789abcdef0123456789abcdef01234567\n", encoding="utf-8")
    assert fd.git_info(str(repo)) == {"is_repo": True, "is_root": True, "branch": None}


def test_git_info_follows_a_linked_work_tree(workspace):
    metadata = workspace / "demo-app" / ".git" / "worktrees" / "docs"
    metadata.mkdir(parents=True)
    (metadata / "HEAD").write_text("ref: refs/heads/docs\n", encoding="utf-8")
    linked = workspace / "Docs-Site"
    (linked / ".git").write_text(f"gitdir: {metadata}\n", encoding="utf-8")
    assert fd.git_info(str(linked)) == {"is_repo": True, "is_root": True, "branch": "docs"}

    (linked / ".git").write_text("not a git pointer\n", encoding="utf-8")
    assert fd.git_info(str(linked))["is_repo"] is False


def test_describe_folder_starts_at_the_home_folder(workspace):
    payload = fd.describe_folder("", home=str(workspace))
    assert payload["path"] == str(workspace)
    assert payload["home"] == str(workspace)
    assert payload["parent"] == str(workspace.parent)
    assert payload["separator"] == os.sep
    assert payload["roots"], "at least one place to start from"
    assert [e["name"] for e in payload["entries"]] == ["demo-app", "Docs-Site"]


def test_describe_folder_can_skip_the_listing(workspace):
    payload = fd.describe_folder(str(workspace / "demo-app"), with_entries=False)
    assert payload["name"] == "demo-app"
    assert payload["entries"] == [] and payload["truncated"] is False


# --------------------------------------------------------------------------- HTTP handler


def test_handler_refuses_unauthenticated_calls(workspace):
    request = FakeRequest(path=str(workspace))
    denied = _run(fd.handle_list_dirs(ClosedAdapter(), request))
    assert denied.status == 401
    assert "demo-app" not in denied.text

    # An adapter without the gateway's bearer check is refused rather than served.
    missing = _run(fd.handle_list_dirs(object(), request))
    assert missing.status == 503
    assert _body(missing)["error"]["code"] == "auth_check_unavailable"
    assert "entries" not in _body(missing)


def test_handler_lists_folders_and_never_files(workspace):
    response = _list(path=str(workspace))
    assert response.status == 200
    body = _body(response)
    assert body["bridge"] == {"version": fd.BRIDGE_API_VERSION}
    assert [e["name"] for e in body["entries"]] == ["demo-app", "Docs-Site"]
    assert "notes.txt" not in json.dumps(body)

    hidden = _body(_list(path=str(workspace), hidden="1"))
    assert [e["name"] for e in hidden["entries"]] == [".cache", "demo-app", "Docs-Site"]

    bare = _body(_list(path=str(workspace), entries="0"))
    assert bare["entries"] == []


def test_handler_refuses_a_file_path(workspace):
    response = _list(path=str(workspace / "notes.txt"))
    assert response.status == 400
    error = _body(response)["error"]
    assert error["code"] == "not_a_directory"
    assert error["type"] == "iris_bridge_error"
    assert "not a folder" not in json.dumps(error["code"])
    assert "entries" not in _body(response)


def test_handler_reports_missing_and_relative_paths(workspace):
    missing = _list(path=str(workspace / "nowhere"))
    assert missing.status == 404
    assert _body(missing)["error"]["code"] == "folder_not_found"
    # The marker Iris uses to tell this apart from a gateway that lacks the route.
    assert _body(missing)["error"]["type"] == "iris_bridge_error"

    relative = _list(path="demo-app")
    assert relative.status == 400
    assert _body(relative)["error"]["code"] == "path_not_absolute"


def test_handler_hides_unexpected_errors(workspace, monkeypatch):
    def boom(*_args, **_kwargs):
        raise RuntimeError(f"cannot read {workspace / 'private'}")

    monkeypatch.setattr(fd, "describe_folder", boom)
    response = _list(path=str(workspace))
    assert response.status == 500
    assert "private" not in response.text
    assert _body(response)["error"]["code"] == "folder_listing_failed"


def test_install_routes_extends_the_route_table_idempotently(workspace):
    class FakeAdapter:
        def _http_route_table(self):
            return [("GET", "/health", "health-handler")]

        def _check_auth(self, request):
            return None

    assert fd.install_routes(FakeAdapter) is True
    assert fd.install_routes(FakeAdapter) is True

    routes = FakeAdapter()._http_route_table()
    assert routes[0] == ("GET", "/health", "health-handler")
    assert [(m, p) for m, p, _ in routes[1:]] == [("GET", fd.ROUTE_PATH)]

    handler = routes[1][2]
    assert asyncio.iscoroutinefunction(handler)
    assert _run(handler(FakeRequest(path=str(workspace)))).status == 200


def test_install_routes_skips_when_the_adapter_layout_changed():
    class NoTable:
        pass

    assert fd.install_routes(NoTable) is False
    assert fd.install_routes(None) is False
