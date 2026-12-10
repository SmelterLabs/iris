from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load():
    path = Path(__file__).resolve().parents[1] / "file_preview.py"
    spec = importlib.util.spec_from_file_location("iris_gateway_bridge_file_preview", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


fp = _load()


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


def _read(adapter=None, **query):
    return asyncio.run(fp.handle_read_file(adapter or OpenAdapter(), FakeRequest(**query)))


@pytest.fixture
def project(tmp_path):
    """An invented project folder with a document, a picture and a few files to refuse."""
    root = tmp_path / "demo-app"
    (root / "docs").mkdir(parents=True)
    (root / "docs" / "guide.md").write_bytes(b"# Guide\n")
    (root / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\ndemo")
    (root / "bundle.zip").write_bytes(b"PK")
    (root / ".env").write_text("TOKEN=demo", encoding="utf-8")
    (root / "server.pem").write_text("-----BEGIN DEMO-----", encoding="utf-8")
    (root / ".ssh").mkdir()
    (root / ".ssh" / "config").write_text("Host demo", encoding="utf-8")
    return root


def test_reads_a_text_file_by_absolute_path(project):
    response = _read(path=str(project / "docs" / "guide.md"))
    assert response.status == 200
    assert response.body == b"# Guide\n"
    assert response.content_type == "text/plain"
    assert response.headers["X-Iris-File-Name"] == "guide.md"
    assert response.headers["X-Iris-File-Size"] == "8"
    assert response.headers["Cache-Control"] == "no-store"


def test_reads_an_image_with_its_media_type(project):
    response = _read(path=str(project / "logo.png"))
    assert response.status == 200
    assert response.content_type == "image/png"
    assert response.body.startswith(b"\x89PNG")


def test_a_relative_path_needs_an_absolute_base(project):
    found = _read(path="docs/guide.md", base=str(project))
    assert found.status == 200
    assert found.body == b"# Guide\n"

    no_base = _read(path="docs/guide.md")
    assert no_base.status == 400
    assert _body(no_base)["error"]["code"] == "path_not_absolute"

    relative_base = _read(path="docs/guide.md", base="demo-app")
    assert relative_base.status == 400
    assert _body(relative_base)["error"]["code"] == "invalid_base"


def test_refuses_malformed_and_network_paths(project):
    for path in ("", "   ", "notes\x00.md", "\\\\fileserver\\share\\notes.md", "//fileserver/share/notes.md"):
        response = _read(path=path, base=str(project))
        assert response.status == 400, repr(path)
        assert _body(response)["error"]["type"] == "iris_bridge_error"
    assert _read(base=str(project)).status == 400
    assert _read(path="/" + "a" * (fp.MAX_PATH_LENGTH + 1)).status == 400


def test_refuses_files_that_hold_secrets(project):
    for target in (".env", "server.pem", ".ssh/config"):
        response = _read(path=target, base=str(project))
        assert response.status == 403, target
        assert _body(response)["error"]["code"] == "path_denied"

    # Judged by where the path ends, not by how it is written.
    inner = project / "docs"
    climbed = _read(path="../.ssh/config", base=str(inner))
    assert climbed.status == 403


def test_a_link_to_a_refused_file_is_refused(project):
    link = project / "readme.md"
    try:
        link.symlink_to(project / ".env")
    except (OSError, NotImplementedError):
        pytest.skip("symbolic links are not available here")
    response = _read(path=str(link))
    assert response.status == 403
    assert _body(response)["error"]["code"] == "path_denied"


def test_reports_missing_files_folders_and_unsupported_formats(project):
    missing = _read(path=str(project / "gone.md"))
    assert missing.status == 404
    assert _body(missing)["error"] == {
        "message": "This file was not found.",
        "type": "iris_bridge_error",
        "code": "not_found",
    }

    folder = _read(path=str(project / "docs"))
    assert folder.status == 400
    assert _body(folder)["error"]["code"] == "not_a_file"

    archive = _read(path=str(project / "bundle.zip"))
    assert archive.status == 415
    assert _body(archive)["error"]["code"] == "unsupported_type"


def test_enforces_the_limit_of_the_file_class(project, monkeypatch):
    monkeypatch.setattr(fp, "MAX_TEXT_BYTES", 16)
    monkeypatch.setattr(fp, "MAX_BINARY_BYTES", 64)
    (project / "big.log").write_text("x" * 17, encoding="utf-8")
    (project / "ok.log").write_text("x" * 16, encoding="utf-8")
    (project / "big.png").write_bytes(b"p" * 65)
    (project / "ok.png").write_bytes(b"p" * 64)

    assert _read(path=str(project / "ok.log")).status == 200
    too_long = _read(path=str(project / "big.log"))
    assert too_long.status == 413
    assert _body(too_long)["error"]["code"] == "too_large"
    assert _read(path=str(project / "ok.png")).status == 200
    assert _read(path=str(project / "big.png")).status == 413


def test_max_lowers_the_limit_and_never_raises_it(project, monkeypatch):
    monkeypatch.setattr(fp, "MAX_TEXT_BYTES", 16)
    (project / "notes.txt").write_text("x" * 12, encoding="utf-8")
    (project / "long.txt").write_text("x" * 40, encoding="utf-8")

    assert _read(path=str(project / "notes.txt"), max="8").status == 413
    assert _read(path=str(project / "notes.txt"), max="12").status == 200
    assert _read(path=str(project / "long.txt"), max="4096").status == 413
    assert _read(path=str(project / "notes.txt"), max="nonsense").status == 200
    assert _read(path=str(project / "notes.txt"), max="-5").status == 200


def test_refuses_unauthenticated_calls(project):
    denied = _read(adapter=ClosedAdapter(), path=str(project / "docs" / "guide.md"))
    assert denied.status == 401
    assert "Guide" not in denied.text

    missing_check = _read(adapter=object(), path=str(project / "docs" / "guide.md"))
    assert missing_check.status == 503
    assert _body(missing_check)["error"]["code"] == "auth_check_unavailable"


def test_unexpected_errors_do_not_quote_paths(project, monkeypatch):
    def boom(*_args, **_kwargs):
        raise RuntimeError(f"secret detail about {project}")

    monkeypatch.setattr(fp, "read_preview", boom)
    response = _read(path=str(project / "docs" / "guide.md"))
    assert response.status == 500
    assert str(project) not in json.dumps(_body(response))


def test_install_routes_extends_the_route_table_idempotently(project):
    class FakeAdapter:
        def _http_route_table(self):
            return [("GET", "/health", "health-handler")]

        def _check_auth(self, request):
            return None

    assert fp.install_routes(FakeAdapter) is True
    assert fp.install_routes(FakeAdapter) is True
    routes = FakeAdapter()._http_route_table()
    assert [(m, p) for m, p, _ in routes] == [("GET", "/health"), ("GET", "/api/iris/fs/read")]
    handler = routes[1][2]
    assert asyncio.run(handler(FakeRequest(path=str(project / "docs" / "guide.md")))).status == 200

    class NoTable:
        pass

    assert fp.install_routes(NoTable) is False
    assert fp.install_routes(None) is False
