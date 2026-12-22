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
    monkeypatch.setattr(fp, "MAX_HTML_BYTES", 32)
    monkeypatch.setattr(fp, "MAX_BINARY_BYTES", 64)
    (project / "big.log").write_text("x" * 17, encoding="utf-8")
    (project / "ok.log").write_text("x" * 16, encoding="utf-8")
    (project / "big.png").write_bytes(b"p" * 65)
    (project / "ok.png").write_bytes(b"p" * 64)

    assert _read(path=str(project / "ok.log")).status == 200
    too_long = _read(path=str(project / "big.log"))
    assert too_long.status == 413
    assert _body(too_long)["error"]["code"] == "too_large"
    assert _body(too_long)["error"]["limit"] == 16
    assert _read(path=str(project / "ok.png")).status == 200
    assert _read(path=str(project / "big.png")).status == 413

    # A web page has a limit of its own, whatever the case of its extension.
    for name in ("page.html", "PAGE2.HTM"):
        (project / name).write_text("x" * 32, encoding="utf-8")
        assert _read(path=str(project / name)).status == 200, name
        (project / name).write_text("x" * 33, encoding="utf-8")
        over = _read(path=str(project / name))
        assert over.status == 413, name
        assert _body(over)["error"]["limit"] == 32


def test_a_self_contained_page_is_read_up_to_25_megabytes_as_plain_text(project):
    assert (fp.MAX_TEXT_BYTES, fp.MAX_HTML_BYTES, fp.MAX_BINARY_BYTES) == (2 << 20, 25 << 20, 25 << 20)
    page = project / "album.html"
    page.write_bytes(b"a" * fp.MAX_HTML_BYTES)
    response = _read(path=str(page), max=str(fp.MAX_HTML_BYTES))
    assert response.status == 200
    assert len(response.body) == fp.MAX_HTML_BYTES
    # Never `text/html`: nothing may render the page on the gateway's own origin.
    assert response.content_type == "text/plain"


def test_max_lowers_the_limit_and_never_raises_it(project, monkeypatch):
    monkeypatch.setattr(fp, "MAX_TEXT_BYTES", 16)
    (project / "notes.txt").write_text("x" * 12, encoding="utf-8")
    (project / "long.txt").write_text("x" * 40, encoding="utf-8")

    assert _read(path=str(project / "notes.txt"), max="8").status == 413
    assert _read(path=str(project / "notes.txt"), max="12").status == 200
    assert _read(path=str(project / "long.txt"), max="4096").status == 413
    assert _read(path=str(project / "notes.txt"), max="nonsense").status == 200
    assert _read(path=str(project / "notes.txt"), max="-5").status == 200


def test_download_streams_any_file_over_http_but_the_refused_ones(project, monkeypatch):
    pytest.importorskip("aiohttp")
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer

    monkeypatch.setattr(fp, "MAX_HTML_BYTES", 16)
    page = b"<!doctype html>" + b"x" * 100
    (project / "report.html").write_bytes(page)
    (project / "empty.html").write_bytes(b"")

    async def run():
        async def route(request):
            return await fp.handle_read_file(OpenAdapter(), request)

        app = web.Application()
        app.router.add_get(fp.ROUTE_PATH, route)
        async with TestClient(TestServer(app)) as client:

            async def get(path, spec=None, base=str(project), **query):
                headers = {"Range": spec} if spec else {}
                params = {"path": path, "base": base, "download": "1", **query}
                async with client.get(fp.ROUTE_PATH, params=params, headers=headers) as resp:
                    return resp.status, resp.headers.copy(), await resp.read()

            # Over the preview limit, and in a format without a viewer.
            for name, content in (("report.html", page), ("bundle.zip", b"PK")):
                status, headers, body = await get(name)
                assert (status, body) == (200, content)
                assert headers["Content-Type"] == "application/octet-stream"
                assert headers["X-Content-Type-Options"] == "nosniff"
                assert headers["X-Iris-File-Name"] == name

            # What Iris asks first (the size), and then for the file.
            status, headers, body = await get("report.html", "bytes=0-0")
            assert (status, body) == (206, b"<")
            assert headers["Content-Range"] == f"bytes 0-0/{len(page)}"
            status, headers, body = await get("report.html", f"bytes=0-{len(page) - 1}")
            assert (status, body) == (206, page)
            assert headers["Content-Range"] == f"bytes 0-{len(page) - 1}/{len(page)}"
            assert headers["Content-Type"] == "application/octet-stream"
            status, headers, _ = await get("empty.html", "bytes=0-0")
            assert (status, headers["Content-Range"]) == (416, "bytes */0")

            for path, expected, code in (
                (".env", 403, "path_denied"),
                ("server.pem", 403, "path_denied"),
                (".ssh/config", 403, "path_denied"),
                ("docs/../.env", 403, "path_denied"),
                ("//fileserver/share/a.zip", 400, "invalid_path"),
                ("docs", 400, "not_a_file"),
                ("gone.zip", 404, "not_found"),
            ):
                status, _, body = await get(path)
                assert (status, json.loads(body)["error"]["code"]) == (expected, code), path

            # Without the parameter the preview limits still hold.
            assert (await get("report.html", download="0"))[0] == 413
            assert (await get("bundle.zip", download=""))[0] == 415

    asyncio.run(run())


def test_refuses_unauthenticated_calls(project):
    for query in ({}, {"download": "1"}):
        refused = _read(adapter=ClosedAdapter(), path=str(project / "docs" / "guide.md"), **query)
        assert refused.status == 401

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
