from __future__ import annotations

import asyncio
import importlib
import json
import os
import stat
import sys
import threading
import time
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


# --------------------------------------------------------------------------- Windows drive roots cache


@pytest.fixture
def clean_roots_cache():
    fd.clear_roots_cache()
    yield
    fd.clear_roots_cache()


def _drive_mask(*letters: str) -> int:
    mask = 0
    for letter in letters:
        mask |= 1 << (ord(letter.upper()) - ord("A"))
    return mask


def test_filesystem_roots_filters_by_bitmask_and_caches_within_ttl(monkeypatch, clean_roots_cache):
    monkeypatch.setattr(fd.os, "name", "nt")
    monkeypatch.setattr(fd, "_kernel32_handle", None)
    monkeypatch.setattr(fd, "_windows_logical_drives_mask", lambda: _drive_mask("C", "D", "E", "F"))
    now = [100.0]
    monkeypatch.setattr(fd.time, "monotonic", lambda: now[0])

    probed: list[str] = []

    def fake_isdir(path: str) -> bool:
        probed.append(path)
        return path in {"C:\\", "D:\\"}

    monkeypatch.setattr(fd.os.path, "isdir", fake_isdir)

    first = fd.filesystem_roots()
    assert first == ["C:\\", "D:\\"]
    # Only assigned drive letters in the bitmask are probed (4 instead of 26).
    assert probed == ["C:\\", "D:\\", "E:\\", "F:\\"]

    # Caller mutation cannot corrupt cached roots.
    first.append("Z:\\")

    # Steady-state calls within TTL perform zero isdir probes.
    now[0] = 109.5
    assert fd.filesystem_roots() == ["C:\\", "D:\\"]
    assert len(probed) == 4

    # Once TTL expires, roots are re-probed (e.g. media inserted into an existing slot).
    now[0] = 100.0 + fd._WINDOWS_ROOTS_TTL_SECONDS
    assert fd.filesystem_roots() == ["C:\\", "D:\\"]
    assert len(probed) == 8


def test_filesystem_roots_invalidates_immediately_when_bitmask_changes(monkeypatch, clean_roots_cache):
    monkeypatch.setattr(fd.os, "name", "nt")
    monkeypatch.setattr(fd, "_kernel32_handle", None)
    mask = [_drive_mask("C", "D")]
    ready = {"C:\\", "D:\\"}
    now = [200.0]
    monkeypatch.setattr(fd, "_windows_logical_drives_mask", lambda: mask[0])
    monkeypatch.setattr(fd.time, "monotonic", lambda: now[0])

    probed: list[str] = []

    def fake_isdir(path: str) -> bool:
        probed.append(path)
        return path in ready

    monkeypatch.setattr(fd.os.path, "isdir", fake_isdir)

    assert fd.filesystem_roots() == ["C:\\", "D:\\"]
    assert len(probed) == 2

    # Plugging in a USB drive changes the bitmask and invalidates immediately before TTL.
    now[0] = 201.0
    mask[0] = _drive_mask("C", "D", "G")
    ready.add("G:\\")
    assert fd.filesystem_roots() == ["C:\\", "D:\\", "G:\\"]
    assert len(probed) == 5

    # Unplugging removes it immediately too.
    now[0] = 202.0
    mask[0] = _drive_mask("C", "D")
    ready.discard("G:\\")
    assert fd.filesystem_roots() == ["C:\\", "D:\\"]
    assert len(probed) == 7


def test_describe_folder_refreshes_roots_when_navigating_to_uncached_drive(monkeypatch, clean_roots_cache):
    monkeypatch.setattr(fd.os, "name", "nt")
    monkeypatch.setattr(fd, "_kernel32_handle", None)
    # E: is an already-assigned removable slot whose bit stays set before and after media insert.
    monkeypatch.setattr(fd, "_windows_logical_drives_mask", lambda: _drive_mask("C", "D", "E"))
    now = [300.0]
    monkeypatch.setattr(fd.time, "monotonic", lambda: now[0])
    ready = {"C:\\", "D:\\"}
    probed: list[str] = []

    def fake_isdir(path: str) -> bool:
        probed.append(path)
        return path in ready

    monkeypatch.setattr(fd.os.path, "isdir", fake_isdir)
    monkeypatch.setattr(fd, "clean_path", lambda raw, _home=None: raw)
    monkeypatch.setattr(fd, "check", lambda _path: None)
    monkeypatch.setattr(fd.os, "stat", lambda _path: SimpleNamespace(st_mode=stat.S_IFDIR))
    monkeypatch.setattr(fd, "git_info", lambda _path: {"is_repo": False, "is_root": False, "branch": None})

    # Warm cache while E:\ has no media.
    assert fd.filesystem_roots() == ["C:\\", "D:\\"]
    assert len(probed) == 3

    # Navigating to a UNC share does not spuriously invalidate the drive-letter cache.
    unc_payload = fd.describe_folder("\\\\fileserver\\projects", with_entries=False, home="C:\\Users\\demo")
    assert unc_payload["roots"] == ["C:\\", "D:\\"]
    assert len(probed) == 3

    # Media is inserted into E:\ within TTL and the user navigates directly into E:\photos.
    now[0] = 302.0
    ready.add("E:\\")
    payload = fd.describe_folder("e:\\photos", with_entries=False, home="C:\\Users\\demo")
    assert payload["roots"] == ["C:\\", "D:\\", "E:\\"]
    assert len(probed) == 6

    # Follow-up navigation on E:\ hits the refreshed cache with zero probes.
    now[0] = 303.0
    payload2 = fd.describe_folder("E:\\photos\\2026", with_entries=False, home="C:\\Users\\demo")
    assert payload2["roots"] == ["C:\\", "D:\\", "E:\\"]
    assert len(probed) == 6


def test_filesystem_roots_falls_back_when_win32_call_fails(monkeypatch, clean_roots_cache):
    monkeypatch.setattr(fd.os, "name", "nt")
    monkeypatch.setattr(fd, "_kernel32_handle", None)

    probed: list[str] = []

    def fake_isdir(path: str) -> bool:
        probed.append(path)
        return path in {"C:\\", "Z:\\"}

    monkeypatch.setattr(fd.os.path, "isdir", fake_isdir)

    # Case 1: GetLogicalDrives returns 0 (Win32 error sentinel).
    monkeypatch.setattr(fd, "_kernel32", lambda: SimpleNamespace(GetLogicalDrives=lambda: 0))
    assert fd.filesystem_roots() == ["C:\\", "Z:\\"]
    assert len(probed) == 26

    # Case 2: Win32 lookup raises OSError.
    probed.clear()

    def boom():
        raise OSError("kernel32 unavailable")

    monkeypatch.setattr(fd, "_kernel32", boom)
    assert fd.filesystem_roots() == ["C:\\", "Z:\\"]
    assert len(probed) == 26


def test_filesystem_roots_posix_returns_slash_without_probing(monkeypatch, clean_roots_cache):
    monkeypatch.setattr(fd.os, "name", "posix")
    monkeypatch.setattr(fd, "_windows_logical_drives_mask", lambda: pytest.fail("should not query Win32 on POSIX"))
    monkeypatch.setattr(fd.os.path, "isdir", lambda _p: pytest.fail("should not probe drives on POSIX"))
    assert fd.filesystem_roots() == ["/"]


def test_filesystem_roots_serializes_concurrent_cold_probes(monkeypatch, clean_roots_cache):
    monkeypatch.setattr(fd.os, "name", "nt")
    monkeypatch.setattr(fd, "_kernel32_handle", None)
    monkeypatch.setattr(fd, "_windows_logical_drives_mask", lambda: _drive_mask("C", "D", "E", "F"))

    probe_count = 0
    count_lock = threading.Lock()

    def slow_isdir(path: str) -> bool:
        nonlocal probe_count
        with count_lock:
            probe_count += 1
        if path in {"E:\\", "F:\\"}:
            time.sleep(0.015)
            return False
        return path in {"C:\\", "D:\\"}

    monkeypatch.setattr(fd.os.path, "isdir", slow_isdir)

    barrier = threading.Barrier(12)
    results: list[list[str]] = []
    errors: list[BaseException] = []

    def worker():
        try:
            barrier.wait()
            results.append(fd.filesystem_roots())
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(12)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert not errors
    assert results == [["C:\\", "D:\\"]] * 12
    # Exactly one cold probe across all 12 concurrent callers (4 drives, not 12 * 4 or 12 * 26).
    assert probe_count == 4
