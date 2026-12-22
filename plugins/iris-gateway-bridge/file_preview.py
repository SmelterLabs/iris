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
- Every check is made on the resolved path, so a link cannot lead to a refused file: folders
  and file names that usually hold credentials or keys are refused, as are formats Iris has no
  viewer for.
- The size is checked on the opened file and enforced again while reading. ``max`` can lower
  the limit of a file's class, never raise it.
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import os
import stat
from types import SimpleNamespace
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

ROUTE_PATH = "/api/iris/fs/read"
MAX_PATH_LENGTH = 4096
MAX_TEXT_BYTES = 2 * 1024 * 1024
# A self-contained web page carries its pictures and fonts inside it.
MAX_HTML_BYTES = 25 * 1024 * 1024
MAX_BINARY_BYTES = 25 * 1024 * 1024
READ_CHUNK_BYTES = 65536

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

DENIED_PATH_PARTS = frozenset({".ssh", ".aws", ".gnupg", ".kube", ".docker"})
SECRET_FILE_NAMES = frozenset(
    {"id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".netrc", ".npmrc", ".pypirc", ".git-credentials"}
)
SECRET_FILE_EXTS = frozenset({".pem", ".key", ".pfx", ".p12", ".kdbx", ".keystore", ".jks"})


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


def _is_network_path(text: str) -> bool:
    return text.startswith("\\\\") or text.startswith("//")


def resolve_target(raw_path: Any, raw_base: Any = None) -> tuple[str, str]:
    """Validate a requested path and return ``(resolved path, file name)``."""
    text = _plain_path(raw_path)
    if text is None or _is_network_path(text):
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
        if _is_network_path(base) or not os.path.isabs(base):
            raise PreviewError("The session's project folder is not a valid path.", 400, "invalid_base")
        expanded = os.path.join(base, expanded)
    try:
        real = os.path.realpath(expanded)
    except (OSError, ValueError):
        raise PreviewError("This is not a valid file path.", 400, "invalid_path") from None

    name = os.path.basename(real)
    lower = name.lower()
    parts = {part.lower() for part in real.replace("\\", "/").split("/") if part}
    _, ext = os.path.splitext(lower)
    if (
        parts & DENIED_PATH_PARTS
        or lower == ".env"
        or lower.startswith(".env.")
        or lower in SECRET_FILE_NAMES
        or ext in SECRET_FILE_EXTS
    ):
        raise PreviewError(
            "Iris does not open files that usually hold passwords or keys.", 403, "path_denied"
        )
    return real, name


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


def _open_regular(real: str) -> Any:
    """Open a resolved path for reading; anything but a readable regular file is refused."""
    if os.path.isdir(real):
        raise PreviewError("This path is a folder, not a file.", 400, "not_a_file")
    try:
        handle = open(real, "rb")
    except FileNotFoundError:
        raise PreviewError("This file was not found.", 404, "not_found") from None
    except PermissionError:
        raise PreviewError("The gateway cannot read this file.", 403, "permission_denied") from None
    except IsADirectoryError:
        raise PreviewError("This path is a folder, not a file.", 400, "not_a_file") from None
    except OSError:
        raise PreviewError("This file could not be read.", 500, "read_failed") from None
    if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
        handle.close()
        raise PreviewError("This path is not a regular file.", 400, "not_a_file")
    return handle


def download_target(raw_path: Any, raw_base: Any = None) -> tuple[str, str]:
    """Validate a file that is to be saved. Returns ``(resolved path, file name)``."""
    real, name = resolve_target(raw_path, raw_base)
    _open_regular(real).close()
    return real, name


def read_preview(raw_path: Any, raw_base: Any = None, requested_max: Any = None) -> tuple[bytes, str, str]:
    """Read one validated file. Returns ``(bytes, media type, file name)``."""
    real, name = resolve_target(raw_path, raw_base)
    handle = _open_regular(real)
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
        return await _download(query)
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


async def _download(query: Any) -> Any:
    try:
        from aiohttp import web

        real, name = await asyncio.to_thread(download_target, query.get("path"), query.get("base"))
    except PreviewError as exc:
        return _error(exc.message, exc.status, exc.code)
    except Exception as exc:
        logger.warning("iris-gateway-bridge: file download failed: %s", type(exc).__name__)
        return _error("This file could not be read.", 500, "read_failed")
    # Streams from disk and answers byte ranges. The type is never the file's own.
    return web.FileResponse(real, headers={**_file_headers(name), "Content-Type": DOWNLOAD_MIME})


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
