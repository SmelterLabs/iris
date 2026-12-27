"""Read-only file previews for the Artifacts tab of Iris, served on the gateway's own listener.

Route (behind the gateway's bearer-token check, mirrored under ``/p/<profile>``):

- ``GET /api/iris/fs/read?path=<file>&base=<absolute folder>&max=<bytes>``
- ``GET /api/iris/fs/read?path=<file>&base=<absolute folder>&download=1``

It answers with the raw bytes of one file on the gateway host, so Iris can show a document, a
page, an image or source code that lives on a computer whose disk it cannot see. With
``download=1`` the file is streamed for the user to save instead: any format and size, with
byte ranges, and the same refusals of credential and key files.

Design rules:

- Read-only, one file per request. Nothing is listed, created, changed, deleted or run.
- The same bearer token as every other gateway route. A request without a usable bearer-token
  check is refused (fail closed).
- ``path`` is absolute, or relative to an absolute ``base`` (the session's project folder). A
  relative path without a base is refused instead of being resolved against whatever folder
  the gateway happens to run in.
- Paths on a network share are refused however they are written, and so are links that lead to
  one, before anything there is opened (``local_links.py``).
- Every check is made on the resolved path, so a link cannot lead to a refused file. Files that
  usually hold credentials or keys are refused (``secret_files.py``), as are formats Iris has no
  viewer for.
- A file is opened once. The path of the opened file is checked again and its bytes are sent
  from that handle, so a link put in place during the request cannot lead to a refused file.
- The size is checked on the opened file and enforced again while reading. ``max`` can lower
  the limit of a file's class, never raise it.
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import os
from types import SimpleNamespace
from typing import Any, AsyncIterator, Callable, Optional

from .local_links import LeadsAway, names_elsewhere, realpath
from .secret_files import NotAFile, SecretFile, SecretRule, open_checked

logger = logging.getLogger(__name__)

ROUTE_PATH = "/api/iris/fs/read"
MAX_PATH_LENGTH = 4096
MAX_TEXT_BYTES = 2 * 1024 * 1024
# A self-contained web page carries its pictures and fonts inside it.
MAX_HTML_BYTES = 25 * 1024 * 1024
MAX_BINARY_BYTES = 25 * 1024 * 1024
READ_CHUNK_BYTES = 65536
DOWNLOAD_CHUNK_BYTES = 256 * 1024

BINARY_MIME_BY_EXT: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
}
HTML_EXTS = frozenset({".html", ".htm"})
TEXT_MIME = "text/plain"
DOWNLOAD_MIME = "application/octet-stream"

# Known binary formats Iris has no viewer for.
UNSUPPORTED_EXTS = frozenset(
    {
        ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar", ".exe", ".dll", ".so",
        ".dylib", ".bin", ".msi", ".dmg", ".iso", ".class", ".jar", ".wasm", ".o", ".obj", ".lib",
        ".a", ".pyc", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp",
        ".epub", ".mp3", ".wav", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".flac", ".mp4", ".m4v",
        ".mov", ".webm", ".mkv", ".ogv", ".avi", ".ttf", ".otf", ".woff", ".woff2", ".psd",
        ".sqlite", ".db", ".tif", ".tiff", ".heic",
    }
)  # fmt: skip


class PreviewError(Exception):
    """A request the route refuses, with the HTTP status and a stable error code."""

    def __init__(self, message: str, status: int, code: str, **details: Any) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.details = details


# --------------------------------------------------------------------------- pure helpers


def _plain_path(raw: Any) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text or len(text) > MAX_PATH_LENGTH or "\x00" in text:
        return None
    return text


def resolve_target(raw_path: Any, raw_base: Any = None, rule: Optional[SecretRule] = None) -> tuple[str, str]:
    """Validate a requested path and return ``(resolved path, file name)``."""
    text = _plain_path(raw_path)
    if text is None or names_elsewhere(text):
        raise PreviewError("This is not a valid file path.", 400, "invalid_path")
    expanded = os.path.expanduser(text)
    if not os.path.isabs(expanded):
        base = _plain_path(raw_base)
        if base is None:
            raise PreviewError(
                "This path is relative and the session has no project folder to look in.",
                400,
                "path_not_absolute",
            )
        base = os.path.expanduser(base)
        if names_elsewhere(base) or not os.path.isabs(base):
            raise PreviewError("The session's project folder is not a valid path.", 400, "invalid_base")
        expanded = os.path.join(base, expanded)
    try:
        real = realpath(expanded)
    except LeadsAway:
        raise PreviewError("This link leads to another computer, so Iris does not open it.", 403, "leads_away") from None
    except (OSError, ValueError):
        raise PreviewError("This is not a valid file path.", 400, "invalid_path") from None
    if (rule or SecretRule()).refuses(real):
        raise _path_denied()
    return real, os.path.basename(real)


def _path_denied() -> PreviewError:
    return PreviewError("Iris does not open files that usually hold passwords or keys.", 403, "path_denied")


def limit_for(name: str, requested: Any = None) -> tuple[int, str]:
    """The byte limit and media type of a file, from its resolved name."""
    _, ext = os.path.splitext(name.lower())
    if ext in UNSUPPORTED_EXTS:
        raise PreviewError("Iris has no viewer for this kind of file.", 415, "unsupported_type")
    mime = BINARY_MIME_BY_EXT.get(ext)
    limit = MAX_BINARY_BYTES if mime else MAX_HTML_BYTES if ext in HTML_EXTS else MAX_TEXT_BYTES
    try:
        asked = int(requested) if requested not in (None, "") else None
    except (TypeError, ValueError):
        asked = None
    if asked is not None and 0 < asked < limit:
        limit = asked
    return limit, mime or TEXT_MIME


def _too_large(limit: int) -> PreviewError:
    # Iris reads ``limit``: a plugin from before web pages had their own limit does not send it.
    return PreviewError(
        f"This file is larger than the {limit} bytes a preview reads.", 413, "too_large", limit=limit
    )


def _open_regular(real: str, rule: Optional[SecretRule] = None) -> Any:
    """Open a resolved path for reading; anything but a readable regular file is refused, and so is
    a file that usually holds keys when a link leads there by now."""
    if os.path.isdir(real):
        raise PreviewError("This path is a folder, not a file.", 400, "not_a_file")
    try:
        return open_checked(real, rule)[0]
    except SecretFile:
        raise _path_denied() from None
    except NotAFile:
        raise PreviewError("This path is not a regular file.", 400, "not_a_file") from None
    except FileNotFoundError:
        raise PreviewError("This file was not found.", 404, "not_found") from None
    except PermissionError:
        raise PreviewError("The gateway cannot read this file.", 403, "permission_denied") from None
    except IsADirectoryError:
        raise PreviewError("This path is a folder, not a file.", 400, "not_a_file") from None
    except OSError:
        raise PreviewError("This file could not be read.", 500, "read_failed") from None


def download_target(raw_path: Any, raw_base: Any = None) -> tuple[Any, str]:
    """Validate and open a file that is to be saved. Returns ``(open file, file name)``."""
    rule = SecretRule()
    real, name = resolve_target(raw_path, raw_base, rule)
    return _open_regular(real, rule), name


def read_preview(raw_path: Any, raw_base: Any = None, requested_max: Any = None) -> tuple[bytes, str, str]:
    """Read one validated file. Returns ``(bytes, media type, file name)``."""
    rule = SecretRule()
    real, name = resolve_target(raw_path, raw_base, rule)
    handle = _open_regular(real, rule)
    try:
        limit, mime = limit_for(name, requested_max)
        if os.fstat(handle.fileno()).st_size > limit:
            raise _too_large(limit)
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = handle.read(min(READ_CHUNK_BYTES, limit + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > limit:
                raise _too_large(limit)
    except PreviewError:
        raise
    except OSError:
        raise PreviewError("This file could not be read.", 500, "read_failed") from None
    finally:
        handle.close()
    return b"".join(chunks), mime, name


# --------------------------------------------------------------------------- HTTP handler


def _json(payload: dict[str, Any], status: int = 200) -> Any:
    try:
        from aiohttp import web

        return web.json_response(payload, status=status)
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(status=status, text=json.dumps(payload), body=json.dumps(payload).encode())


def _error(message: str, status: int, code: str, **details: Any) -> Any:
    return _json({"error": {"message": message, "type": "iris_bridge_error", "code": code, **details}}, status)


def _denied(adapter: Any, request: Any) -> Any:
    """The gateway's own bearer check; refuse when it is missing rather than serve unauthenticated."""
    check = getattr(adapter, "_check_auth", None)
    if not callable(check):
        return _error("Gateway auth check unavailable.", 503, "auth_check_unavailable")
    return check(request)


async def handle_read_file(adapter: Any, request: Any) -> Any:
    if (denied := _denied(adapter, request)) is not None:
        return denied
    query = getattr(request, "query", None) or {}
    if query.get("download") == "1":
        return await _download(request, query)
    try:
        data, mime, name = await asyncio.to_thread(
            read_preview, query.get("path"), query.get("base"), query.get("max")
        )
    except PreviewError as exc:
        return _error(exc.message, exc.status, exc.code, **exc.details)
    except Exception as exc:
        # The exception text is not forwarded: it can quote paths the caller did not ask about.
        logger.warning("iris-gateway-bridge: file preview failed: %s", type(exc).__name__)
        return _error("This file could not be read.", 500, "read_failed")

    headers = {**_file_headers(name), "X-Iris-File-Size": str(len(data))}
    try:
        from aiohttp import web

        return web.Response(body=data, status=200, content_type=mime, headers=headers)
    except ImportError:  # unit tests without aiohttp
        return SimpleNamespace(status=200, body=data, content_type=mime, headers=headers)


def _file_headers(name: str) -> dict[str, str]:
    safe_name = "".join(ch for ch in name if 32 <= ord(ch) < 127 and ch not in '"\r\n\\') or "file"
    return {
        "X-Iris-File-Name": safe_name,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    }


def _requested_part(request: Any, info: os.stat_result, etag: str) -> tuple[int, int, int]:
    """What the headers of a download ask for: ``(status, first byte, number of bytes)``."""

    def named(tags: Any, weak: bool) -> bool:
        return any(tag.value in (etag, "*") and (weak or not tag.is_weak) for tag in tags)

    # A date in a header has no fractions of a second.
    changed = int(info.st_mtime)
    if request.if_match is not None:
        if not named(request.if_match, weak=False):
            return 412, 0, 0
    elif request.if_unmodified_since is not None and changed > request.if_unmodified_since.timestamp():
        return 412, 0, 0
    if request.if_none_match is not None:
        if named(request.if_none_match, weak=True):
            return 304, 0, 0
    elif request.if_modified_since is not None and changed <= request.if_modified_since.timestamp():
        return 304, 0, 0
    if request.if_range is not None and changed > request.if_range.timestamp():
        return 200, 0, info.st_size
    try:
        part = request.http_range
    except ValueError:
        return 416, 0, 0
    if part.start is None:
        return 200, 0, info.st_size
    first, stop, _ = part.indices(info.st_size)
    return (206, first, stop - first) if first < stop else (416, 0, 0)


async def _file_part(handle: Any, first: int, count: int) -> AsyncIterator[bytes]:
    """Read part of an open file in chunks, and close it."""
    try:
        await asyncio.to_thread(handle.seek, first)
        while count:
            chunk = await asyncio.to_thread(handle.read, min(DOWNLOAD_CHUNK_BYTES, count))
            if not chunk:
                raise ConnectionError("The file became shorter while it was sent")
            count -= len(chunk)
            yield chunk
    finally:
        handle.close()


async def _download(request: Any, query: Any) -> Any:
    try:
        from aiohttp import web

        handle, name = await asyncio.to_thread(download_target, query.get("path"), query.get("base"))
    except PreviewError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: file download failed: %s", type(exc).__name__)
        return _error("This file could not be read.", 500, "read_failed")
    # Sent from the handle that was checked. ``web.FileResponse`` would open the path again, which
    # can lead to another file by then. The type is never the file's own.
    body = None
    try:
        info = os.fstat(handle.fileno())
        etag = f"{info.st_mtime_ns:x}-{info.st_size:x}"
        status, first, count = _requested_part(request, info, etag)
        headers = {**_file_headers(name), "Content-Type": DOWNLOAD_MIME}
        if status in (200, 206):
            headers.update({"Accept-Ranges": "bytes", "Content-Length": str(count)})
        if status == 206:
            headers["Content-Range"] = f"bytes {first}-{first + count - 1}/{info.st_size}"
        elif status == 416:
            headers["Content-Range"] = f"bytes */{info.st_size}"
        if count and request.method != "HEAD":
            body = _file_part(handle, first, count)
        response = web.Response(status=status, headers=headers, body=body)
        if status < 400:
            response.etag = etag
            response.last_modified = int(info.st_mtime)
        return response
    finally:
        if body is None:
            handle.close()


ROUTES: tuple[tuple[str, str, Callable[..., Any]], ...] = (("GET", ROUTE_PATH, handle_read_file),)


def _bind(handler: Callable[..., Any], adapter: Any) -> Callable[[Any], Any]:
    async def _route(request: Any) -> Any:
        return await handler(adapter, request)

    _route.__name__ = f"iris_{handler.__name__}"
    return _route


def install_routes(adapter_cls: Any) -> bool:
    """Extend the adapter's route table idempotently. The gateway registers each row natively and
    under ``/p/<profile>``."""
    orig = adapter_cls.__dict__.get("_http_route_table") if adapter_cls is not None else None
    if not callable(orig):
        logger.warning("iris-gateway-bridge: route table layout changed upstream; file preview route skipped")
        return False
    if getattr(orig, "_iris_file_preview_routes_patched", False):
        return True

    @functools.wraps(orig)
    def _wrapped_route_table(self: Any, *args: Any, **kwargs: Any) -> list[tuple]:
        routes = list(orig(self, *args, **kwargs))
        taken = {(row[0], row[1]) for row in routes if len(row) >= 2}
        for method, path, handler in ROUTES:
            if (method, path) not in taken:
                routes.append((method, path, _bind(handler, self)))
        return routes

    _wrapped_route_table._iris_file_preview_routes_patched = True  # type: ignore[attr-defined]
    adapter_cls._http_route_table = _wrapped_route_table
    return True
