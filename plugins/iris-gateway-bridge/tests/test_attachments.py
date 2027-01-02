from __future__ import annotations

import asyncio
import importlib
import importlib.util
import json
import os
import sys
import time
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest


def _load(name: str = "attachments"):
    """A module inside a package of its own, as the gateway loads it."""
    package = ModuleType("iris_attachments_test")
    package.__path__ = [str(Path(__file__).resolve().parents[1])]
    sys.modules[package.__name__] = package
    return importlib.import_module(f"{package.__name__}.{name}")


at = _load()


def _body(response) -> dict:
    raw = getattr(response, "text", None)
    if not isinstance(raw, str):
        raw = response.body.decode("utf-8")
    return json.loads(raw)


class FakeContent:
    """Stands in for the request body stream: yields the chunks, then optionally fails."""

    def __init__(self, chunks, fail_with=None):
        self._chunks = list(chunks)
        self._fail_with = fail_with
        self.requested_sizes = []

    def iter_chunked(self, size):
        self.requested_sizes.append(size)

        async def _stream():
            for chunk in self._chunks:
                yield chunk
            if self._fail_with is not None:
                raise self._fail_with

        return _stream()


class FakeRequest:
    def __init__(self, chunks=(), fail_with=None, content_length=None, remote=None, **query):
        self.query = query
        self.content = FakeContent(chunks, fail_with)
        self.content_length = content_length
        self.remote = remote

    async def read(self):  # the handlers must stream instead
        raise AssertionError("the upload body must not be read in one piece")


@pytest.fixture(autouse=True)
def _reset_upload_limits():
    at._UPLOAD_LIMITER.reset()
    with at._QUOTA_LOCK:
        at._IN_FLIGHT_UPLOADS.clear()
    yield
    at._UPLOAD_LIMITER.reset()
    with at._QUOTA_LOCK:
        at._IN_FLIGHT_UPLOADS.clear()


class OpenAdapter:
    def _check_auth(self, request):
        return None


class ClosedAdapter:
    def _check_auth(self, request):
        return SimpleNamespace(status=401, text='{"error":"denied"}')


def _run(coro):
    return asyncio.run(coro)


def _call(handler, request, adapter=None):
    return _run(handler(adapter or OpenAdapter(), request))


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    """A private upload folder (not created yet) in place of the Hermes home one."""
    folder = tmp_path / "hermes-home" / "attachments"
    monkeypatch.setattr(at, "uploads_dir", lambda: str(folder))
    return folder


@pytest.fixture
def project(tmp_path):
    """An invented project tree with dependency, build and hidden folders mixed in."""
    root = tmp_path / "demo-app"
    (root / "src" / "components").mkdir(parents=True)
    (root / "docs").mkdir()
    (root / "node_modules" / "left-pad").mkdir(parents=True)
    (root / ".git").mkdir()
    (root / ".config").mkdir()
    (root / "Build").mkdir()
    (root / "vendor" / "bundle").mkdir(parents=True)
    (root / "vendor" / "tools").mkdir()
    (root / "notes.txt").write_text("hello", encoding="utf-8")
    (root / "README.md").write_text("# Demo", encoding="utf-8")
    (root / ".env.example").write_text("KEY=value", encoding="utf-8")
    (root / "src" / "main.py").write_text("print('demo')", encoding="utf-8")
    (root / "src" / "notes-helper.py").write_text("x = 1", encoding="utf-8")
    (root / "src" / "components" / "Button.svelte").write_text("<button/>", encoding="utf-8")
    (root / "docs" / "notes.md").write_text("notes", encoding="utf-8")
    (root / "node_modules" / "left-pad" / "index.js").write_text("x", encoding="utf-8")
    (root / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    (root / ".config" / "settings.json").write_text("{}", encoding="utf-8")
    (root / "Build" / "bundle.js").write_text("x", encoding="utf-8")
    (root / "vendor" / "bundle" / "gem.rb").write_text("x", encoding="utf-8")
    (root / "vendor" / "tools" / "lint.rb").write_text("x", encoding="utf-8")
    return root


def _paths(entries):
    return [entry["path"] for entry in entries]


# --------------------------------------------------------------------------- capabilities


def test_capabilities_describe_what_the_gateway_offers(uploads, monkeypatch):
    monkeypatch.setattr(at, "_vision_lookup", lambda: None)
    monkeypatch.setattr(at, "pictures_dir", lambda: str(uploads.parent / "cache" / "iris-pictures"))
    response = _call(at.handle_capabilities, FakeRequest())
    assert response.status == 200
    assert _body(response) == {
        "bridge": {"version": at.BRIDGE_API_VERSION},
        "uploads": {"enabled": True, "max_bytes": 256 * 1024 * 1024, "pictures": True},
        "files": True,
        "vision": False,
        "media": True,
        "separator": os.sep,
    }

    monkeypatch.setattr(at, "_vision_lookup", lambda: (lambda *a, **k: True))
    assert _body(_call(at.handle_capabilities, FakeRequest()))["vision"] is True


def test_capabilities_report_uploads_off_without_a_hermes_home(monkeypatch):
    monkeypatch.setattr(at, "hermes_home", lambda: None)
    body = _body(_call(at.handle_capabilities, FakeRequest()))
    assert body["uploads"]["enabled"] is False

    response = _call(at.handle_upload, FakeRequest([b"data"], name="notes.txt"))
    assert response.status == 503
    assert _body(response)["error"]["code"] == "uploads_unavailable"


def test_uploads_dir_sits_inside_the_hermes_home(tmp_path, monkeypatch):
    monkeypatch.setattr(at, "hermes_home", lambda: str(tmp_path / "hermes-home"))
    assert at.uploads_dir() == str(tmp_path / "hermes-home" / "attachments")


# --------------------------------------------------------------------------- upload


def test_clean_name_keeps_one_safe_segment():
    assert at.clean_name("notes.txt") == "notes.txt"
    assert at.clean_name("../../evil.txt") == "evil.txt"
    assert at.clean_name("..\\..\\evil.txt") == "evil.txt"
    assert at.clean_name("/workspace/demo-app/notes.txt") == "notes.txt"
    assert at.clean_name('re:port*?"<>|\x00\x1f.txt') == "report.txt"
    assert at.clean_name("..") == "file"
    assert at.clean_name("demo/") == "file"
    assert at.clean_name("notes.txt. ") == "notes.txt"
    for missing in (None, "", "   ", 42):
        assert at.clean_name(missing) is None

    long_name = at.clean_name("n" * 300 + ".txt")
    assert len(long_name) == at.MAX_NAME_LENGTH and long_name.endswith(".txt")
    assert len(at.clean_name("n" * 300)) == at.MAX_NAME_LENGTH


def test_upload_streams_the_body_into_the_upload_folder(uploads):
    request = FakeRequest([b"hello ", b"", b"world"], name="notes.txt")
    response = _call(at.handle_upload, request)
    assert response.status == 201
    body = _body(response)
    assert body["name"] == "notes.txt" and body["size"] == 11

    stored = Path(body["path"])
    assert stored.is_absolute() and stored.parent == uploads
    assert stored.name.startswith("iris_") and stored.name.endswith("_notes.txt")
    token = stored.name[len("iris_"):-len("_notes.txt")]
    assert len(token) == 12 and all(ch in "0123456789abcdef" for ch in token)
    assert stored.read_bytes() == b"hello world"
    assert [p.name for p in uploads.iterdir()] == [stored.name]
    assert request.content.requested_sizes == [65536]


def test_upload_never_lets_the_name_choose_a_folder(uploads):
    response = _call(at.handle_upload, FakeRequest([b"data"], name="../../evil.txt"))
    assert response.status == 201
    body = _body(response)
    assert body["name"] == "evil.txt"
    assert Path(body["path"]).parent == uploads
    assert not (uploads.parent.parent / "evil.txt").exists()

    again = _body(_call(at.handle_upload, FakeRequest([b"data"], name="../../evil.txt")))
    assert again["path"] != body["path"], "two uploads of one name do not collide"


def test_upload_over_the_cap_leaves_nothing_behind(uploads, monkeypatch):
    monkeypatch.setattr(at, "MAX_UPLOAD_BYTES", 10)
    response = _call(at.handle_upload, FakeRequest([b"123456", b"78901", b"never read"], name="notes.txt"))
    assert response.status == 413
    assert _body(response)["error"]["code"] == "too_large"
    assert list(uploads.iterdir()) == []

    exact = _call(at.handle_upload, FakeRequest([b"12345", b"67890"], name="notes.txt"))
    assert exact.status == 201 and _body(exact)["size"] == 10


def test_upload_declaring_too_much_is_refused_before_reading(uploads, monkeypatch):
    monkeypatch.setattr(at, "MAX_UPLOAD_BYTES", 10)
    request = FakeRequest([b"x" * 11], name="notes.txt", content_length=11)
    response = _call(at.handle_upload, request)
    assert response.status == 413
    assert request.content.requested_sizes == []
    assert not uploads.exists()


def test_empty_upload_is_refused(uploads):
    for chunks in ([], [b""]):
        response = _call(at.handle_upload, FakeRequest(chunks, name="notes.txt"))
        assert response.status == 400
        assert _body(response)["error"]["code"] == "empty_upload"
    assert list(uploads.iterdir()) == []


def test_upload_requires_a_name(uploads):
    for query in ({}, {"name": ""}, {"name": "   "}):
        response = _call(at.handle_upload, FakeRequest([b"data"], **query))
        assert response.status == 400
        error = _body(response)["error"]
        assert error["code"] == "invalid_name" and error["type"] == "iris_bridge_error"
    assert not uploads.exists()


def test_a_broken_stream_leaves_no_temporary_file(uploads):
    request = FakeRequest([b"partial"], fail_with=RuntimeError(f"lost {uploads}"), name="notes.txt")
    response = _call(at.handle_upload, request)
    assert response.status == 500
    assert _body(response)["error"]["code"] == "upload_failed"
    assert "hermes-home" not in response.text
    assert list(uploads.iterdir()) == []


def test_a_cancelled_upload_leaves_no_temporary_file(uploads):
    request = FakeRequest([b"partial"], fail_with=asyncio.CancelledError(), name="notes.txt")
    with pytest.raises(asyncio.CancelledError):
        _call(at.handle_upload, request)
    assert list(uploads.iterdir()) == []


# --------------------------------------------------------------------------- delete


def _upload(name="notes.txt", data=b"data") -> str:
    return _body(_call(at.handle_upload, FakeRequest([data], name=name)))["path"]


def test_delete_removes_an_uploaded_file(uploads):
    path = _upload()
    response = _call(at.handle_delete_upload, FakeRequest(path=path))
    assert response.status == 200 and _body(response) == {"deleted": True}
    assert not Path(path).exists()

    again = _call(at.handle_delete_upload, FakeRequest(path=path))
    assert again.status == 200 and _body(again) == {"deleted": False}


def test_delete_refuses_anything_that_is_not_an_upload(uploads, tmp_path):
    _upload()
    outside = tmp_path / "iris_0123456789ab_notes.txt"
    outside.write_text("keep", encoding="utf-8")
    unprefixed = uploads / "notes.txt"
    unprefixed.write_text("keep", encoding="utf-8")
    nested = uploads / "iris_folder"
    nested.mkdir()
    (nested / "iris_inner.txt").write_text("keep", encoding="utf-8")
    climbing = os.path.join(str(uploads), "..", "..", outside.name)

    for bad in (
        str(outside),
        str(unprefixed),
        str(nested),
        str(nested / "iris_inner.txt"),
        climbing,
        str(uploads),
        "iris_0123456789ab_notes.txt",
        "",
        None,
    ):
        query = {} if bad is None else {"path": bad}
        response = _call(at.handle_delete_upload, FakeRequest(**query))
        assert response.status == 400, bad
        assert _body(response)["error"]["code"] == "not_an_upload"

    assert outside.exists() and unprefixed.exists() and (nested / "iris_inner.txt").exists()


def test_delete_does_not_follow_a_link_out_of_the_upload_folder(uploads, tmp_path):
    _upload()
    target = tmp_path / "iris_target.txt"
    target.write_text("keep", encoding="utf-8")
    link = uploads / "iris_link.txt"
    try:
        os.symlink(target, link)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks are not available here")
    response = _call(at.handle_delete_upload, FakeRequest(path=str(link)))
    assert response.status == 400
    assert target.exists()


def test_old_uploads_are_swept_and_everything_else_is_kept(uploads):
    uploads.mkdir(parents=True)
    old_upload = uploads / "iris_000000000001_old.txt"
    fresh_upload = uploads / "iris_000000000002_fresh.txt"
    old_other = uploads / "notes.txt"
    old_folder = uploads / "iris_folder"
    for path in (old_upload, fresh_upload, old_other):
        path.write_text("x", encoding="utf-8")
    old_folder.mkdir()
    long_ago = time.time() - 15 * 24 * 60 * 60
    recent = time.time() - 13 * 24 * 60 * 60
    for path in (old_upload, old_other, old_folder):
        os.utime(path, (long_ago, long_ago))
    os.utime(fresh_upload, (recent, recent))

    assert at.sweep_old_uploads(str(uploads)) == 1
    assert sorted(p.name for p in uploads.iterdir()) == [
        "iris_000000000002_fresh.txt",
        "iris_folder",
        "notes.txt",
    ]
    assert at.sweep_old_uploads(str(uploads / "nowhere")) == 0


def test_each_upload_sweeps_old_uploads(uploads, monkeypatch):
    uploads.mkdir(parents=True)
    old_upload = uploads / "iris_000000000001_old.txt"
    old_upload.write_text("x", encoding="utf-8")
    long_ago = time.time() - 15 * 24 * 60 * 60
    os.utime(old_upload, (long_ago, long_ago))

    path = _upload()
    assert not old_upload.exists() and Path(path).exists()

    def boom(*_args, **_kwargs):
        raise RuntimeError("sweep failed")

    monkeypatch.setattr(at, "sweep_old_uploads", boom)
    assert _call(at.handle_upload, FakeRequest([b"data"], name="notes.txt")).status == 201


# --------------------------------------------------------------------------- file search


def test_empty_query_lists_shallowest_first_folders_before_files(project):
    entries, truncated, scanned = at.search_files(str(project), "")
    assert _paths(entries) == [
        "docs",
        "src",
        "vendor",
        "notes.txt",
        "README.md",
        "docs/notes.md",
        "src/components",
        "src/main.py",
        "src/notes-helper.py",
        "vendor/tools",
        "src/components/Button.svelte",
        "vendor/tools/lint.rb",
    ]
    assert truncated is False
    assert scanned >= len(entries)
    by_path = {entry["path"]: entry for entry in entries}
    assert by_path["src"] == {"path": "src", "name": "src", "kind": "folder", "size": None}
    assert by_path["src/main.py"] == {"path": "src/main.py", "name": "main.py", "kind": "file", "size": 13}


def test_dependency_and_build_folders_are_skipped(project):
    listed = json.dumps(at.search_files(str(project), "", show_hidden=True)[0])
    for skipped in ("node_modules", "left-pad", "Build", "bundle", "gem.rb", ".git", "HEAD"):
        assert skipped not in listed
    # `bundle` is only skipped inside `vendor`; a file with a skipped name is still listed.
    (project / "docs" / "bundle").mkdir()
    (project / "docs" / "dist").write_text("x", encoding="utf-8")
    paths = _paths(at.search_files(str(project), "")[0])
    assert "docs/bundle" in paths and "docs/dist" in paths


def test_hidden_entries_need_the_hidden_flag(project):
    plain = _paths(at.search_files(str(project), "")[0])
    assert not [path for path in plain if path.startswith(".")]

    shown = _paths(at.search_files(str(project), "", show_hidden=True)[0])
    assert ".config" in shown and ".config/settings.json" in shown and ".env.example" in shown
    assert not [path for path in shown if path == ".git" or path.startswith(".git/")]


def test_query_words_must_all_occur_in_the_path(project):
    entries, truncated, _ = at.search_files(str(project), "  SRC   py ")
    assert _paths(entries) == ["src/main.py", "src/notes-helper.py"]
    assert truncated is False
    assert at.search_files(str(project), "src nothing-like-this")[0] == []
    assert _paths(at.search_files(str(project), "BUTTON")[0]) == ["src/components/Button.svelte"]


def test_matches_are_ranked_by_name_then_depth_then_length(project):
    assert _paths(at.search_files(str(project), "notes")[0]) == [
        "notes.txt",
        "docs/notes.md",
        "src/notes-helper.py",
    ]
    # Every word in the name beats a shallower path that only matches through a folder.
    (project / "src" / "components" / "src-map.txt").write_text("x", encoding="utf-8")
    assert _paths(at.search_files(str(project), "src")[0])[:2] == ["src", "src/components/src-map.txt"]


def test_limit_cuts_the_answer_and_reports_it(project):
    entries, truncated, _ = at.search_files(str(project), "", limit=3)
    assert _paths(entries) == ["docs", "src", "vendor"] and truncated is True

    entries, truncated, _ = at.search_files(str(project), "notes", limit=2)
    assert _paths(entries) == ["notes.txt", "docs/notes.md"] and truncated is True

    entries, truncated, _ = at.search_files(str(project), "notes", limit=3)
    assert len(entries) == 3 and truncated is False

    assert len(at.search_files(str(project), "", limit=0)[0]) == 1
    assert at.clamp_limit("9999") == 500 and at.clamp_limit("-4") == 1
    assert at.clamp_limit("many") == 200 and at.clamp_limit(None) == 200 and at.clamp_limit("") == 200


def test_scan_budget_stops_the_walk(project):
    entries, truncated, scanned = at.search_files(str(project), "", max_scan=4)
    assert scanned == 4 and truncated is True
    assert len(entries) <= 4

    _, truncated, scanned = at.search_files(str(project), "", max_scan=10_000)
    assert truncated is False and scanned < 10_000


def test_depth_budget_stops_the_walk(project):
    entries, truncated, _ = at.search_files(str(project), "", max_depth=1)
    assert _paths(entries) == ["docs", "src", "vendor", "notes.txt", "README.md"]
    assert truncated is True

    entries, truncated, _ = at.search_files(str(project), "", max_depth=2)
    assert "src/components" in _paths(entries)
    assert "src/components/Button.svelte" not in _paths(entries)
    assert truncated is True

    assert at.search_files(str(project), "", max_depth=3)[1] is False


def test_search_refuses_bad_roots(project):
    cases = (
        ("demo-app", "path_not_absolute", 400),
        ("", "path_not_absolute", 400),
        (str(project / "nowhere"), "folder_not_found", 404),
        (str(project / "notes.txt"), "not_a_directory", 400),
        (str(project) + "\x00", "invalid_path", 400),
        (42, "invalid_path", 400),
    )
    for root, code, status in cases:
        with pytest.raises(at.AttachmentError) as caught:
            at.search_files(root, "")
        assert (caught.value.code, caught.value.status) == (code, status)


def test_linked_folders_are_named_but_not_entered(project, tmp_path):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "secret-plan.txt").write_text("x", encoding="utf-8")
    try:
        os.symlink(elsewhere, project / "linked", target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks are not available here")
    paths = _paths(at.search_files(str(project), "")[0])
    assert "linked" in paths
    assert not [path for path in paths if "secret-plan" in path]


def test_files_route_answers_with_the_search(project):
    response = _call(at.handle_search_files, FakeRequest(root=str(project) + os.sep, q="notes", limit="2"))
    assert response.status == 200
    body = _body(response)
    assert body["bridge"] == {"version": at.BRIDGE_API_VERSION}
    assert body["root"] == str(project)
    assert body["separator"] == os.sep
    assert _paths(body["entries"]) == ["notes.txt", "docs/notes.md"]
    assert body["truncated"] is True
    assert isinstance(body["scanned"], int) and body["scanned"] > 0

    hidden = _body(_call(at.handle_search_files, FakeRequest(root=str(project), hidden="1")))
    assert ".env.example" in _paths(hidden["entries"])


def test_files_route_reports_bad_roots_and_hides_unexpected_errors(project, monkeypatch):
    for query, status, code in (
        ({}, 400, "path_not_absolute"),
        ({"root": "demo-app"}, 400, "path_not_absolute"),
        ({"root": str(project / "nowhere")}, 404, "folder_not_found"),
        ({"root": str(project / "notes.txt")}, 400, "not_a_directory"),
    ):
        response = _call(at.handle_search_files, FakeRequest(**query))
        assert response.status == status
        error = _body(response)["error"]
        assert error["code"] == code and error["type"] == "iris_bridge_error"

    def boom(*_args, **_kwargs):
        raise RuntimeError(f"cannot read {project / 'private'}")

    monkeypatch.setattr(at, "search_files", boom)
    response = _call(at.handle_search_files, FakeRequest(root=str(project)))
    assert response.status == 500
    assert "private" not in response.text
    assert _body(response)["error"]["code"] == "file_search_failed"


# --------------------------------------------------------------------------- vision


def _vision(**query):
    response = _call(at.handle_vision, FakeRequest(**query))
    assert response.status == 200
    return _body(response)


def test_vision_route_passes_on_what_hermes_knows(monkeypatch):
    calls = []
    answers = {"alpha-large": True, "alpha-small": False, "alpha-unknown": None, "alpha-odd": "yes"}

    def lookup(provider, model, cfg=None):
        calls.append((provider, model, cfg))
        return answers[model]

    monkeypatch.setattr(at, "_vision_lookup", lambda: lookup)
    monkeypatch.setattr(at, "_hermes_config", lambda: {"model": {}})

    assert _vision(provider="provider-alpha", model="alpha-large") == {"supports_vision": True}
    assert _vision(provider="provider-alpha", model="alpha-small") == {"supports_vision": False}
    assert _vision(provider="provider-alpha", model="alpha-unknown") == {"supports_vision": None}
    assert _vision(provider="provider-alpha", model="alpha-odd") == {"supports_vision": None}
    assert _vision(provider=" provider-alpha ", model=" alpha-large ") == {"supports_vision": True}
    assert calls[0] == ("provider-alpha", "alpha-large", {"model": {}})
    assert calls[-1] == ("provider-alpha", "alpha-large", {"model": {}})


def test_vision_route_answers_unknown_when_it_cannot_tell(monkeypatch):
    calls = []

    def lookup(provider, model, cfg=None):
        calls.append((provider, model))
        raise RuntimeError("catalog offline")

    monkeypatch.setattr(at, "_vision_lookup", lambda: lookup)
    monkeypatch.setattr(at, "_hermes_config", lambda: None)
    assert _vision(provider="provider-alpha", model="alpha-large") == {"supports_vision": None}
    assert len(calls) == 1

    for query in ({}, {"provider": "provider-alpha"}, {"model": "alpha-large"}, {"provider": " ", "model": "alpha-large"}):
        assert _vision(**query) == {"supports_vision": None}
    assert len(calls) == 1, "blank parameters never reach the lookup"

    monkeypatch.setattr(at, "_vision_lookup", lambda: None)
    assert _vision(provider="provider-alpha", model="alpha-large") == {"supports_vision": None}

    def broken():
        raise RuntimeError("import failed")

    monkeypatch.setattr(at, "_vision_lookup", broken)
    assert _vision(provider="provider-alpha", model="alpha-large") == {"supports_vision": None}


def test_hermes_helpers_degrade_outside_a_gateway(monkeypatch):
    for hermes_module in ("hermes_constants", "hermes_cli", "agent.image_routing"):
        try:
            found = importlib.util.find_spec(hermes_module) is not None
        except (ImportError, ValueError):
            found = False
        if found:
            pytest.skip("Hermes is importable here, so its helpers answer instead")
    monkeypatch.delenv("HERMES_HOME", raising=False)
    assert at._vision_lookup() is None
    assert at._hermes_config() is None
    assert at.hermes_home() is None
    monkeypatch.setenv("HERMES_HOME", os.path.join(os.sep, "srv", "hermes-home"))
    assert at.hermes_home() == os.path.join(os.sep, "srv", "hermes-home")


# --------------------------------------------------------------------------- auth and routes


def _requests(project, uploads_path):
    return {
        at.handle_capabilities: lambda: FakeRequest(),
        at.handle_upload: lambda: FakeRequest([b"data"], name="notes.txt"),
        at.handle_delete_upload: lambda: FakeRequest(path=uploads_path),
        at.handle_search_files: lambda: FakeRequest(root=str(project)),
        at.handle_check_files: lambda: FakeRequest(
            [json.dumps({"root": str(project), "paths": ["README.md"]}).encode("utf-8")]
        ),
        at.handle_vision: lambda: FakeRequest(provider="provider-alpha", model="alpha-large"),
        at.handle_media: lambda: FakeRequest(path=str(project / "preview.png")),
    }


def test_every_route_refuses_unauthenticated_calls(project, uploads, monkeypatch):
    def lookup(*_args, **_kwargs):
        raise AssertionError("the lookup must not run for a refused call")

    monkeypatch.setattr(at, "_vision_lookup", lambda: lookup)
    kept = Path(_upload())
    requests = _requests(project, str(kept))
    assert set(requests) == {handler for _, _, handler in at.ROUTES}

    for handler, make_request in requests.items():
        denied = _run(handler(ClosedAdapter(), make_request()))
        assert denied.status == 401, handler.__name__
        assert "notes.txt" not in denied.text

        # An adapter without the gateway's bearer check is refused rather than served.
        missing = _run(handler(object(), make_request()))
        assert missing.status == 503, handler.__name__
        assert _body(missing)["error"]["code"] == "auth_check_unavailable"

    assert kept.exists()
    assert [p.name for p in uploads.iterdir()] == [kept.name]


EXPECTED_ROUTES = [
    ("GET", "/api/iris/attachments/capabilities"),
    ("PUT", "/api/iris/attachments/uploads"),
    ("DELETE", "/api/iris/attachments/uploads"),
    ("GET", "/api/iris/fs/files"),
    ("POST", "/api/iris/fs/check"),
    ("GET", "/api/iris/models/vision"),
    ("GET", "/api/iris/media"),
]


def test_install_routes_extends_the_route_table_idempotently(project):
    class FakeAdapter:
        def _http_route_table(self):
            return [("GET", "/health", "health-handler")]

        def _check_auth(self, request):
            return None

    assert at.install_routes(FakeAdapter) is True
    assert at.install_routes(FakeAdapter) is True

    routes = FakeAdapter()._http_route_table()
    assert routes[0] == ("GET", "/health", "health-handler")
    assert [(m, p) for m, p, _ in routes[1:]] == EXPECTED_ROUTES

    handler = dict(((m, p), h) for m, p, h in routes)[("GET", at.FILES_PATH)]
    assert asyncio.iscoroutinefunction(handler)
    assert _run(handler(FakeRequest(root=str(project)))).status == 200


def test_install_routes_coexists_with_the_folder_routes():
    folders = _load("folders")

    for first, second in ((folders, at), (at, folders)):

        class FakeAdapter:
            def _http_route_table(self):
                return [("GET", "/health", "health-handler")]

            def _check_auth(self, request):
                return None

        for _ in range(2):
            assert first.install_routes(FakeAdapter) is True
            assert second.install_routes(FakeAdapter) is True

        listed = [(m, p) for m, p, _ in FakeAdapter()._http_route_table()]
        assert len(listed) == len(set(listed)) == 1 + len(EXPECTED_ROUTES) + 1
        assert set(EXPECTED_ROUTES) <= set(listed)
        assert ("GET", folders.ROUTE_PATH) in listed


def test_install_routes_skips_when_the_adapter_layout_changed():
    class NoTable:
        pass

    assert at.install_routes(NoTable) is False
    assert at.install_routes(None) is False


def test_media_serves_valid_image_with_headers(tmp_path):
    img = tmp_path / "preview.png"
    payload = b"\x89PNG\r\n\x1a\nfake-png-bytes"
    img.write_bytes(payload)

    resp = _call(at.handle_media, FakeRequest(path=str(img)))
    assert resp.status == 200
    assert resp.body == payload
    assert resp.content_type == "image/png"
    assert resp.headers["X-Iris-Media-Name"] == "preview.png"
    assert resp.headers["X-Iris-Media-Size"] == str(len(payload))


def test_media_requires_auth(tmp_path):
    img = tmp_path / "preview.png"
    img.write_bytes(b"png")

    resp = _call(at.handle_media, FakeRequest(path=str(img)), adapter=ClosedAdapter())
    assert resp.status == 401


def test_media_rejects_non_media_extensions_and_denied_dirs(tmp_path):
    env_file = tmp_path / ".env"
    env_file.write_text("SECRET=1", encoding="utf-8")
    resp = _call(at.handle_media, FakeRequest(path=str(env_file)))
    assert resp.status == 403
    assert _body(resp)["error"]["code"] == "path_denied"

    txt_file = tmp_path / "notes.txt"
    txt_file.write_text("hello", encoding="utf-8")
    resp_txt = _call(at.handle_media, FakeRequest(path=str(txt_file)))
    assert resp_txt.status == 415
    assert _body(resp_txt)["error"]["code"] == "unsupported_media_type"

    ssh_dir = tmp_path / ".ssh"
    ssh_dir.mkdir()
    sneaky = ssh_dir / "diagram.png"
    sneaky.write_bytes(b"png")
    resp_denied = _call(at.handle_media, FakeRequest(path=str(sneaky)))
    assert resp_denied.status == 403
    assert _body(resp_denied)["error"]["code"] == "path_denied"


def test_media_refuses_what_the_file_preview_refuses(tmp_path, monkeypatch, no_known_homes):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home"))
    for place in ("home/backups/a.png", ".git/objects/a.png", ".codex/auth.json", "home/config.yaml", "server.key"):
        path = tmp_path / place
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"invented")
        for meta in ("0", "1"):
            resp = _call(at.handle_media, FakeRequest(path=str(path), meta=meta))
            assert (resp.status, _body(resp)["error"]["code"]) == (403, "path_denied"), place
    shown = tmp_path / "home" / "cache" / "images" / "a.png"
    shown.parent.mkdir(parents=True)
    shown.write_bytes(b"public")
    assert _call(at.handle_media, FakeRequest(path=str(shown))).status == 200


@pytest.mark.parametrize("name", ["a.png", "a.mp4"])
def test_media_refuses_a_link_put_in_place_after_the_path_was_checked(
    tmp_path, monkeypatch, link_in_place_of, name
):
    for folder, content in (("docs", b"public"), (".ssh", b"invented")):
        (tmp_path / folder).mkdir()
        (tmp_path / folder / name).write_bytes(content)
    path = str(tmp_path / "docs" / name)
    assert _call(at.handle_media, FakeRequest(path=path)).status == 200

    check = at._validate_media_path

    def check_then_replace(raw_path):
        resolved = check(raw_path)
        link_in_place_of(tmp_path / "docs", tmp_path / ".ssh")
        return resolved

    monkeypatch.setattr(at, "_validate_media_path", check_then_replace)
    resp = _call(at.handle_media, FakeRequest(path=path))
    assert (resp.status, _body(resp)["error"]["code"]) == (403, "path_denied")


def test_media_is_only_sent_as_the_type_that_was_opened(tmp_path, monkeypatch):
    path = tmp_path / "a.png"
    path.write_bytes(b"public")
    opened = at.open_checked
    monkeypatch.setattr(at, "open_checked", lambda real: (opened(real)[0], str(tmp_path / "notes.txt")))
    resp = _call(at.handle_media, FakeRequest(path=str(path)))
    assert (resp.status, _body(resp)["error"]["code"]) == (403, "path_denied")


def test_media_meta_mode_returns_file_metadata_without_bytes(tmp_path):
    pdf = tmp_path / "report.pdf"
    pdf.write_bytes(b"%PDF-1.4 demo")

    resp = _call(at.handle_media, FakeRequest(path=str(pdf), meta="1"))
    assert resp.status == 200
    assert _body(resp) == {"kind": "file", "name": "report.pdf", "size": 13, "mime": None}

    missing = _call(at.handle_media, FakeRequest(path=str(tmp_path / "missing.pdf"), meta="1"))
    assert missing.status == 404
    assert _body(missing)["error"]["code"] == "not_found"


def test_media_returns_404_for_missing_file_and_400_for_relative(tmp_path):
    missing = tmp_path / "missing.jpg"
    resp = _call(at.handle_media, FakeRequest(path=str(missing)))
    assert resp.status == 404
    assert _body(resp)["error"]["code"] == "not_found"

    resp_rel = _call(at.handle_media, FakeRequest(path="relative/image.png"))
    assert resp_rel.status == 400
    assert _body(resp_rel)["error"]["code"] == "path_not_absolute"


def test_media_enforces_size_limit_through_public_route(tmp_path, monkeypatch):
    big = tmp_path / "huge.jpg"
    big.write_bytes(b"x" * 64)
    monkeypatch.setattr(at, "MAX_MEDIA_BYTES", 32)
    resp = _call(at.handle_media, FakeRequest(path=str(big)))
    assert resp.status == 413
    assert _body(resp)["error"]["code"] == "too_large"


def test_media_ranges_and_changed_version(tmp_path, monkeypatch):
    monkeypatch.setattr(at, "MAX_MEDIA_BYTES", 4)
    for filename in ("track.mp3", "clip.mp4"):
        path = tmp_path / filename
        path.write_bytes(b"0123456789")
        version = _body(_call(at.handle_media, FakeRequest(path=str(path), meta="1")))["rangeVersion"]
        req = FakeRequest(path=str(path), version=version)
        for value, expected, bounds in [
            ("2-5", b"2345", "2-5"), ("7-", b"789", "7-9"),
            ("-2", b"89", "8-9"), ("8-50", b"89", "8-9"),
        ]:
            req.headers = {"Range": "bytes=" + value}
            resp = _call(at.handle_media, req)
            assert resp.status == 206 and resp.body == expected
            assert resp.headers["Content-Range"] == f"bytes {bounds}/10"
            assert resp.headers["Accept-Ranges"] == "bytes"
            assert resp.headers["Content-Length"] == str(len(expected))
        for value in ("10-", "-0", "-", "3-1", "0-1,4-5"):
            req.headers = {"Range": "bytes=" + value}
            resp = _call(at.handle_media, req)
            assert resp.status == 416 and resp.headers["Content-Range"] == "bytes */10"
        req.headers = {"Range": "bytes=1-2"}
        assert _call(at.handle_media, req, adapter=ClosedAdapter()).status == 401
        path.write_bytes(b"new")
        assert _call(at.handle_media, req).status == 412
    req = FakeRequest(path=str(tmp_path / ".env-private.mp4"))
    req.headers = {"Range": "bytes=1-2"}
    assert _call(at.handle_media, req).status == 403


def test_large_audio_over_http(tmp_path):
    pytest.importorskip("aiohttp")
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer

    path = tmp_path / "session.wav"
    with path.open("wb") as audio:
        audio.seek(at.MAX_MEDIA_BYTES + 1)
        audio.write(b"tail")

    async def serve(request):
        return await at.handle_media(OpenAdapter(), request)

    async def exercise():
        app = web.Application()
        app.router.add_get(at.MEDIA_PATH, serve)
        async with TestClient(TestServer(app)) as client:
            params = {"path": str(path)}
            async with client.get(at.MEDIA_PATH, params={**params, "meta": "1"}) as response:
                metadata = await response.json()
            params["version"] = metadata["rangeVersion"]
            size = metadata["size"]
            async with client.get(at.MEDIA_PATH, params=params, headers={"Range": "bytes=-4"}) as response:
                assert response.status == 206
                assert response.headers["Content-Range"] == f"bytes {size - 4}-{size - 1}/{size}"
                assert response.content_length == 4
                assert await response.read() == b"tail"
            async with client.get(at.MEDIA_PATH, params=params, headers={"Range": "bytes=0-"}) as response:
                assert response.status == 206 and response.content_length == size
                received = 0
                async for chunk in response.content.iter_chunked(65536):
                    received += len(chunk)
                assert received == size

    asyncio.run(exercise())


# --------------------------------------------------------------------------- pictures of a steer

PNG_HEAD = b"\x89PNG\r\n\x1a\n" + b"\x00" * 8


@pytest.fixture
def pictures(tmp_path, monkeypatch):
    """The Hermes home of an invented gateway; pictures land in its media cache."""
    home = tmp_path / "hermes-home"
    monkeypatch.setattr(at, "hermes_home", lambda: str(home))
    return home / "cache" / "iris-pictures"


def test_a_picture_goes_to_the_media_cache_not_the_upload_folder(pictures):
    assert at.pictures_dir() == str(pictures)
    response = _call(at.handle_upload, FakeRequest([PNG_HEAD, b"rest"], name="shot.png", kind="picture"))
    assert response.status == 201
    stored = Path(_body(response)["path"])
    assert stored.parent == pictures and stored.name.startswith("iris_") and stored.name.endswith("_shot.png")
    assert stored.read_bytes() == PNG_HEAD + b"rest"
    assert not (pictures.parent.parent / "attachments").exists()


def test_a_picture_upload_must_be_a_picture(pictures):
    by_name = _call(at.handle_upload, FakeRequest([PNG_HEAD], name="notes.txt", kind="picture"))
    assert by_name.status == 400 and _body(by_name)["error"]["code"] == "not_a_picture"
    by_content = _call(at.handle_upload, FakeRequest([b"plain text here!"], name="shot.png", kind="picture"))
    assert by_content.status == 400 and _body(by_content)["error"]["code"] == "not_a_picture"
    # Nothing is left behind by a refused upload.
    assert not pictures.exists() or list(pictures.iterdir()) == []


def test_a_picture_can_be_removed_and_nothing_else_there(pictures):
    path = _body(_call(at.handle_upload, FakeRequest([PNG_HEAD], name="shot.png", kind="picture")))["path"]
    removed = _call(at.handle_delete_upload, FakeRequest(path=path))
    assert removed.status == 200 and _body(removed)["deleted"] is True
    assert not Path(path).exists()
    stranger = pictures / "other.png"
    stranger.write_bytes(PNG_HEAD)
    refused = _call(at.handle_delete_upload, FakeRequest(path=str(stranger)))
    assert refused.status == 400 and stranger.exists()


def test_capabilities_announce_picture_uploads(pictures):
    body = _body(_call(at.handle_capabilities, FakeRequest()))
    assert body["uploads"]["pictures"] is True and body["uploads"]["enabled"] is True


def test_a_picture_header_split_across_chunks_is_still_a_picture(pictures):
    webp = b"RIFF" + b"\x10\x00\x00\x00" + b"WEBP" + b"VP8 rest"
    split = [webp[:3], webp[3:5], webp[5:11], webp[11:]]
    response = _call(at.handle_upload, FakeRequest(split, name="shot.webp", kind="picture"))
    assert response.status == 201
    assert Path(_body(response)["path"]).read_bytes() == webp
    png = _call(at.handle_upload, FakeRequest([PNG_HEAD[:2], PNG_HEAD[2:]], name="shot.png", kind="picture"))
    assert png.status == 201


def test_a_picture_shorter_than_its_header_is_checked_at_the_end(pictures):
    tiny_jpeg = _call(at.handle_upload, FakeRequest([b"\xff\xd8", b"\xff"], name="a.jpg", kind="picture"))
    assert tiny_jpeg.status == 201
    short_text = _call(at.handle_upload, FakeRequest([b"hi"], name="a.png", kind="picture"))
    assert short_text.status == 400 and _body(short_text)["error"]["code"] == "not_a_picture"
    assert [p.name for p in pictures.iterdir()] == [Path(_body(tiny_jpeg)["path"]).name]


# --------------------------------------------------------------------------- quotas and rate limits


def test_upload_enforces_storage_byte_and_file_quotas_and_cleans_up_partials(uploads, monkeypatch):
    monkeypatch.setattr(at, "MAX_UPLOAD_STORAGE_BYTES", 50)
    monkeypatch.setattr(at, "MAX_UPLOAD_FILES", 2)

    first = _call(at.handle_upload, FakeRequest([b"a" * 30], name="a.txt", content_length=30))
    assert first.status == 201

    # Declared content_length exceeding remaining byte quota -> 507 before writing any temp file.
    over_declared = _call(at.handle_upload, FakeRequest([b"b" * 25], name="b.txt", content_length=25))
    assert over_declared.status == 507
    assert _body(over_declared)["error"]["code"] == "storage_quota_exceeded"
    assert len(list(uploads.iterdir())) == 1

    # Chunked upload without content_length exceeding byte quota mid-stream -> 507 and partial .part removed.
    over_streamed = _call(at.handle_upload, FakeRequest([b"c" * 10, b"c" * 15], name="c.txt"))
    assert over_streamed.status == 507
    assert _body(over_streamed)["error"]["code"] == "storage_quota_exceeded"
    assert len(list(uploads.iterdir())) == 1

    # A 15-byte upload fits (45/50 bytes, 2/2 files).
    second = _call(at.handle_upload, FakeRequest([b"d" * 15], name="d.txt"))
    assert second.status == 201

    # A third upload hits MAX_UPLOAD_FILES (2) -> 507 and leaves no partial file.
    over_files = _call(at.handle_upload, FakeRequest([b"e"], name="e.txt"))
    assert over_files.status == 507
    assert _body(over_files)["error"]["code"] == "storage_quota_exceeded"
    assert len(list(uploads.iterdir())) == 2


def test_upload_prunes_expired_files_before_rejecting_on_quota(uploads, monkeypatch):
    monkeypatch.setattr(at, "MAX_UPLOAD_STORAGE_BYTES", 40)
    monkeypatch.setattr(at, "MAX_UPLOAD_FILES", 1)

    old_resp = _call(at.handle_upload, FakeRequest([b"x" * 35], name="old.txt"))
    assert old_resp.status == 201
    old_path = Path(_body(old_resp)["path"])

    # While fresh, another upload is rejected with 507.
    refused = _call(at.handle_upload, FakeRequest([b"y" * 35], name="new.txt"))
    assert refused.status == 507

    # Once aged past UPLOAD_MAX_AGE_SECONDS, the expired file is pruned so the new upload succeeds.
    expired = time.time() - at.UPLOAD_MAX_AGE_SECONDS - 60
    os.utime(old_path, (expired, expired))
    accepted = _call(at.handle_upload, FakeRequest([b"y" * 35], name="new.txt"))
    assert accepted.status == 201
    assert not old_path.exists()
    assert Path(_body(accepted)["path"]).exists()


def test_upload_enforces_rate_and_concurrency_limits_429(uploads, monkeypatch):
    monkeypatch.setattr(at, "MAX_CONCURRENT_UPLOADS", 1)
    monkeypatch.setattr(at, "MAX_UPLOADS_PER_WINDOW", 2)
    monkeypatch.setattr(at, "UPLOAD_RATE_WINDOW_SECONDS", 60.0)

    # Concurrency limit: hold one upload mid-stream while another from the same client arrives.
    started = asyncio.Event()
    release = asyncio.Event()

    class BlockingContent:
        def iter_chunked(self, _size):
            async def _stream():
                yield b"part1"
                started.set()
                await release.wait()
                yield b"part2"

            return _stream()

    class BlockingRequest:
        def __init__(self, remote: str, name: str):
            self.query = {"name": name}
            self.content = BlockingContent()
            self.content_length = 10
            self.remote = remote

    async def run_concurrency():
        adapter = OpenAdapter()
        task1 = asyncio.create_task(at.handle_upload(adapter, BlockingRequest("192.0.2.10", "first.txt")))
        await started.wait()
        # Second concurrent upload from same client gets 429.
        blocked = await at.handle_upload(adapter, FakeRequest([b"x"], name="dup.txt", remote="192.0.2.10"))
        assert blocked.status == 429
        assert _body(blocked)["error"]["code"] == "rate_limited"
        # A different client is not blocked by the first client's concurrency slot.
        other = await at.handle_upload(adapter, FakeRequest([b"ok"], name="other.txt", remote="192.0.2.20"))
        assert other.status == 201
        release.set()
        first_res = await task1
        assert first_res.status == 201

    _run(run_concurrency())

    # Second upload for 192.0.2.10 succeeds (2/2 in window); third hits 429 rate limit.
    second = _call(at.handle_upload, FakeRequest([b"ok"], name="second.txt", remote="192.0.2.10"))
    assert second.status == 201
    third = _call(at.handle_upload, FakeRequest([b"no"], name="third.txt", remote="192.0.2.10"))
    assert third.status == 429
    assert _body(third)["error"]["code"] == "rate_limited"


def test_chunked_upload_reserves_in_steps_instead_of_rescanning_every_chunk(uploads, monkeypatch):
    scans = 0
    real_usage = at._folder_usage

    def counting_usage(folder, exclude_token=None):
        nonlocal scans
        scans += 1
        return real_usage(folder, exclude_token=exclude_token)

    monkeypatch.setattr(at, "_folder_usage", counting_usage)
    # 32 chunks of 64 KiB = 2 MiB chunked upload (no content_length).
    chunks = [b"a" * at.UPLOAD_CHUNK_BYTES for _ in range(32)]
    resp = _call(at.handle_upload, FakeRequest(chunks, name="report.pdf"))
    assert resp.status == 201
    assert _body(resp)["size"] == 32 * at.UPLOAD_CHUNK_BYTES
    # 1 scan in _prepare_and_reserve_upload + 1 step reservation (covers 8 MiB) + 1 final exact check.
    assert scans <= 4, f"expected step-wise reservation, saw {scans} folder scans"


def test_upload_reclaims_only_needed_oldest_finished_uploads_and_spares_protected_files(
    uploads, monkeypatch
):
    monkeypatch.setattr(at, "MAX_UPLOAD_STORAGE_BYTES", 100)
    monkeypatch.setattr(at, "MAX_UPLOAD_FILES", 4)
    uploads.mkdir(parents=True)

    now = time.time()
    oldest = uploads / "iris_000000000001_oldest.txt"
    middle = uploads / "iris_000000000002_middle.txt"
    recent = uploads / "iris_000000000003_recent.txt"
    active_part = uploads / "iris_000000000004.part"
    foreign = uploads / "notes.txt"

    oldest.write_bytes(b"1" * 30)
    middle.write_bytes(b"2" * 30)
    recent.write_bytes(b"3" * 20)
    active_part.write_bytes(b"4" * 10)
    foreign.write_bytes(b"f" * 200)

    os.utime(oldest, (now - 1800, now - 1800))       # 30 min old (reclaimable)
    os.utime(middle, (now - 1200, now - 1200))       # 20 min old (reclaimable)
    os.utime(recent, (now - 30, now - 30))           # 30 s old (within 5 min grace)
    os.utime(active_part, (now - 2400, now - 2400))  # .part (still uploading, never evicted)
    os.utime(foreign, (now - 2400, now - 2400))      # not an Iris upload

    # Current iris usage: 90 bytes across 4 files. A 35-byte upload needs <= 65 bytes and <= 3 files.
    # Reclaiming `oldest` alone (30 bytes) suffices, so `middle` must stay.
    resp = _call(at.handle_upload, FakeRequest([b"n" * 35], name="fresh.txt", content_length=35))
    assert resp.status == 201
    fresh = Path(_body(resp)["path"])
    assert not oldest.exists()
    assert middle.exists()
    assert recent.exists()
    assert active_part.exists()
    assert foreign.exists()
    assert fresh.exists()

    # Now usage is middle(30) + recent(20) + active_part(10) + fresh(35) = 95 bytes.
    # Requesting 50 bytes can only reclaim `middle` (leaving 65 + 50 = 115 > 100), because `recent`
    # and `fresh` are within the grace period and `active_part` is still uploading -> 507.
    refused = _call(at.handle_upload, FakeRequest([b"z" * 50], name="big.txt", content_length=50))
    assert refused.status == 507
    err = _body(refused)["error"]
    assert err["code"] == "storage_quota_exceeded"
    assert "remove" not in err["message"].lower()
    assert recent.exists()
    assert fresh.exists()
    assert active_part.exists()
    assert foreign.exists()


def test_gateway_already_over_limit_accepts_next_upload_and_streaming_reclaims_mid_upload(
    uploads, monkeypatch
):
    monkeypatch.setattr(at, "MAX_UPLOAD_STORAGE_BYTES", 100)
    monkeypatch.setattr(at, "MAX_UPLOAD_FILES", 3)
    uploads.mkdir(parents=True)

    # Pre-populate over both limits (5 files, 150 bytes total), all older than grace but < 14 days.
    now = time.time()
    existing = []
    for idx in range(5):
        p = uploads / f"iris_{idx:012d}_old{idx}.txt"
        p.write_bytes(b"x" * 30)
        age = (5 - idx) * 600  # 50m, 40m, 30m, 20m, 10m old
        os.utime(p, (now - age, now - age))
        existing.append(p)

    # Next upload (25 bytes) must succeed by removing only the 3 oldest files (leaving 2*30 + 25 = 85B, 3 files).
    first = _call(at.handle_upload, FakeRequest([b"a" * 25], name="after-upgrade.txt", content_length=25))
    assert first.status == 201
    first_path = Path(_body(first)["path"])
    assert not existing[0].exists()
    assert not existing[1].exists()
    assert not existing[2].exists()
    assert existing[3].exists()
    assert existing[4].exists()
    assert first_path.exists()

    # Age `first_path` past the grace period too, then stream a chunked 60-byte upload (no content_length)
    # so `_reserve_upload_bytes` hits the byte quota mid-stream and reclaims oldest finished uploads.
    os.utime(first_path, (now - 400, now - 400))
    streamed = _call(at.handle_upload, FakeRequest([b"s" * 20, b"s" * 40], name="streamed.bin"))
    assert streamed.status == 201
    assert _body(streamed)["size"] == 60
    assert Path(_body(streamed)["path"]).exists()
    assert not existing[3].exists()
    assert not existing[4].exists()
    assert first_path.exists()


# --------------------------------------------------------------------------- file check


def test_check_files_verifies_paths_dot_folders_depth_and_secrets(project):
    for folder in (
        ".claude/workflow-runs/run-1/backups",
        ".github/workflows",
        ".local/wt-1",
        ".ssh",
        "packages/a",
        "packages/b",
    ):
        (project / folder).mkdir(parents=True, exist_ok=True)
    for rel, body in (
        (".claude/current-work.md", "# Current"),
        (".claude/workflow-runs/run-1/backups/current-work.md", "# Backup"),
        (".claude/.credentials.json", '{"token":"x"}'),
        (".env", "SECRET=1"),
        (".github/workflows/ci.yml", "name: ci"),
        (".local/wt-1/notes.md", "worktree copy"),
        (".ssh/id_rsa", "key"),
        ("packages/a/config.json", "{}"),
        ("packages/b/config.json", "{}"),
    ):
        (project / rel).write_text(body, encoding="utf-8")

    abs_ok = str(project / "README.md")
    abs_missing = str(project / "nope.md")
    paths = [
        "current-work.md",
        "ci.yml",
        "notes.md",
        "config.json",
        "README.md",
        "src/main.py",
        "src/missing.py",
        "example.json",
        "docs",
        ".env",
        ".claude/.credentials.json",
        ".credentials.json",
        "id_rsa",
        "left-pad.js",
        abs_ok,
        abs_missing,
    ]
    resp = _call(
        at.handle_check_files,
        FakeRequest([json.dumps({"root": str(project), "paths": paths}).encode("utf-8")]),
    )
    assert resp.status == 200
    results = _body(resp)["results"]
    assert results[0] == {"status": "found", "path": ".claude/current-work.md"}
    assert results[1] == {"status": "found", "path": ".github/workflows/ci.yml"}
    # Visible docs/notes.md beats hidden .local/wt-1/notes.md.
    assert results[2] == {"status": "found", "path": "docs/notes.md"}
    assert results[3] == {"status": "ambiguous", "paths": ["packages/a/config.json", "packages/b/config.json"]}
    assert results[4] == {"status": "found", "path": "README.md"}
    assert results[5] == {"status": "found", "path": "src/main.py"}
    assert results[6] == {"status": "missing"}
    assert results[7] == {"status": "missing"}
    assert results[8] == {"status": "missing"}
    assert results[9] == {"status": "missing"}
    assert results[10] == {"status": "missing"}
    assert results[11] == {"status": "missing"}
    assert results[12] == {"status": "missing"}
    assert results[13] == {"status": "missing"}
    assert results[14] == {"status": "found", "path": abs_ok}
    assert results[15] == {"status": "missing"}

    no_root = at.check_files(None, ["README.md", "src/main.py", abs_ok])["results"]
    assert no_root == [{"status": "missing"}, {"status": "missing"}, {"status": "found", "path": abs_ok}]

    truncated = at.check_files(str(project), ["example.json"], max_scan=2)["results"]
    assert truncated == [{"status": "unknown"}]
    drive_rel = at.check_files(str(project), ["C:README.md", "file://server/share/a.md"])["results"]
    assert drive_rel == [{"status": "missing"}, {"status": "missing"}]


def test_handle_check_files_rejects_bad_or_oversized_body(project):
    bad = _call(at.handle_check_files, FakeRequest([b"not-json"]))
    assert bad.status == 400
    big = _call(at.handle_check_files, FakeRequest([b"x" * (at.MAX_CHECK_BODY_BYTES + 1)]))
    assert big.status == 413
