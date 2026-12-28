"""Manage a profile's OpenAI-compatible custom_providers entries and discover model IDs."""

from __future__ import annotations

import asyncio
import contextvars
import errno
import functools
import http.client
import io
import ipaddress
import json
import re
import selectors
import socket
import threading
import time
import types
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit, urlunsplit

from .tool_routes import (
    HermesConfigAccess, _denied, _error, _json, config_lock, stored_config, stored_form)

ROUTE = "/api/iris/model/custom-endpoints"
# One probe in total. A name lookup counts too, but only the system resolver can end it.
PROBE_SECONDS = 10
LOOPBACK_STAGGER_SECONDS = 0.005
HAPPY_EYEBALLS_STAGGER_SECONDS = 0.05
_IN_PROGRESS_ERRNOS = frozenset(
    code
    for name in ("EINPROGRESS", "EWOULDBLOCK", "EAGAIN", "WSAEWOULDBLOCK", "WSAEINPROGRESS")
    if (code := getattr(errno, name, None)) is not None
)
_write_lock = threading.Lock()
# Probes wait for servers the gateway does not control. On their own threads, slow ones
# delay other probes only, not the routes that share asyncio's default executor.
_probe_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="iris-endpoint-probe")


def allowed_ip(ip):
    if getattr(ip, "ipv4_mapped", None):
        ip = ip.ipv4_mapped
    return not (ip.is_link_local or ip.is_multicast or ip.is_unspecified or (ip.is_reserved and not ip.is_loopback))


def clean_url(value):
    if not isinstance(value, str) or len(value) > 2048 or "${" in value or re.search(r"[\s\\\x00-\x1f]", value):
        raise ValueError("Invalid endpoint URL.")
    parts = urlsplit(value)
    if (parts.scheme not in ("http", "https") or not parts.hostname or
            parts.username is not None or parts.password is not None or
            parts.query or parts.fragment or parts.port == 0):
        raise ValueError("Use an HTTP(S) base URL without credentials, query or fragment.")
    # Literal addresses can be checked even when the server is offline. DNS names
    # are checked at connection time, when their resolved addresses are available.
    try:
        literal = ipaddress.ip_address(parts.hostname)
    except ValueError:
        literal = None
    if literal is not None and not allowed_ip(literal):
        raise ValueError("Endpoint address is not supported.")
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), "", ""))


def clean_text(value, limit):
    if not isinstance(value, str) or not value.strip() or len(value) > limit or any(ord(c) < 32 for c in value):
        raise ValueError("Enter a name and model ID.")
    return value.strip()


def slug(name):
    name = name.strip().lower().replace(" ", "-")
    return name if name.startswith("custom:") else "custom:" + name


def public_entry(entry):
    if not isinstance(entry, dict):
        return None
    try:
        name = clean_text(entry.get("name"), 128)
        url = clean_url(entry.get("base_url") or entry.get("url") or entry.get("api"))
        model = entry.get("model")
        models = entry.get("models")
        if not model and isinstance(models, (dict, list)) and models:
            model = next(iter(models))
        model = clean_text(model, 512) if isinstance(model, str) and model.strip() else ""
        identity = clean_text(entry.get("provider_key") or name, 128)
    except ValueError:
        return None
    return {"id": slug(identity), "name": name, "api_url": url, "model": model}


def model_to_store(model, entry):
    """The model ID to save in ``entry``. An environment reference passes only when the owner wrote
    it there: as the entry's model, or first in a list of models when it has none. Not when it is a
    key of a ``models`` mapping, because Hermes fills those with what the endpoint's server reports.
    """
    held = entry.get("model")
    models = entry.get("models")
    if not held and isinstance(models, list) and models:
        held = models[0]
    kept = stored_form(model, [held])
    if kept is None:
        raise ValueError("Enter the model ID itself, not an environment reference.")
    return kept


def named_local_rows(cfg):
    """Loopback models declared under Hermes's named ``providers`` mapping, listed read-only.

    Hermes reports these as user-defined providers keyed by their mapping key, so local
    lifecycle commands can bind to them exactly like ``custom_providers`` entries.
    """
    providers = cfg.get("providers")
    if not isinstance(providers, dict):
        return []
    rows = []
    for key, entry in providers.items():
        if not isinstance(key, str) or not isinstance(entry, dict):
            continue
        row = public_entry({
            "name": entry.get("name") or key,
            "base_url": entry.get("api") or entry.get("base_url") or entry.get("url"),
            "model": entry.get("default_model") or entry.get("model"),
            "models": entry.get("models"),
        })
        if row is not None and row["model"] and is_loopback(row["api_url"]):
            rows.append({**row, "id": key.strip(), "read_only": True})
    return rows


def is_loopback(url):
    host = urlsplit(url).hostname
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def limit_timeout(sock, give_up_at):
    """Shorten the socket's timeout so that its next operation ends by the deadline."""
    remaining = give_up_at - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Endpoint took too long.")
    if sock.gettimeout() > remaining:
        sock.settimeout(remaining)


class DeadlineReader(io.RawIOBase):
    """A socket's read side with one deadline for all receives together.

    A socket timeout alone starts again with every receive, so a server that keeps sending
    single bytes would never reach it.
    """

    def __init__(self, sock, give_up_at):
        self._sock = sock
        self._give_up_at = give_up_at
        self._raw = sock.makefile("rb", buffering=0)

    def readable(self):
        return True

    def readinto(self, buffer):
        limit_timeout(self._sock, self._give_up_at)
        return self._raw.readinto(buffer)

    def close(self):
        self._raw.close()
        super().close()


def _connect_addresses(addresses, give_up_at, timeout, source_address=None):
    """Connect to the first reachable validated address (RFC 8305 Happy Eyeballs)."""
    seen = set()
    groups = {}
    for entry in addresses:
        key = (entry[0], entry[4])
        if key not in seen:
            seen.add(key)
            groups.setdefault(entry[0], []).append(entry)
    ordered = []
    queues = list(groups.values())
    while queues:
        remaining = []
        for queue in queues:
            ordered.append(queue.pop(0))
            if queue:
                remaining.append(queue)
        queues = remaining
    now = time.monotonic()
    if not ordered or now >= give_up_at:
        raise OSError("Endpoint is unavailable.")
    deadline = give_up_at if timeout is None else min(give_up_at, now + timeout)

    # Single-address fast path (literal 127.0.0.1, [::1], or single DNS record): no selector.
    if len(ordered) == 1:
        family, kind, protocol, _, sockaddr = ordered[0]
        sock = socket.socket(family, kind, protocol)
        try:
            sock.settimeout(max(0.01, deadline - time.monotonic()))
            if source_address:
                sock.bind(source_address)
            sock.connect(sockaddr)
            limit_timeout(sock, give_up_at)  # Also covers the TLS handshake.
            return sock
        except BaseException:
            sock.close()
            raise

    stagger = (
        LOOPBACK_STAGGER_SECONDS
        if all(ipaddress.ip_address(entry[4][0]).is_loopback for entry in ordered)
        else HAPPY_EYEBALLS_STAGGER_SECONDS
    )
    sel = selectors.DefaultSelector()
    pending = set()
    winner = None

    def start_attempt(entry):
        family, kind, protocol, _, sockaddr = entry
        try:
            sock = socket.socket(family, kind, protocol)
        except OSError:
            return None
        try:
            sock.setblocking(False)
            if source_address:
                sock.bind(source_address)
            err = sock.connect_ex(sockaddr)
            if err == 0:
                return sock
            if err in _IN_PROGRESS_ERRNOS:
                sel.register(sock, selectors.EVENT_WRITE)
                pending.add(sock)
                return None
        except (OSError, ValueError):
            pass
        sock.close()
        return None

    try:
        idx = 0
        next_start = now
        while winner is None:
            now = time.monotonic()
            if now >= deadline:
                break
            while idx < len(ordered) and (not pending or now >= next_start):
                winner = start_attempt(ordered[idx])
                idx += 1
                next_start = now + stagger
                if winner is not None:
                    break
                if not pending:
                    now = time.monotonic()
                    if now >= deadline:
                        break
            if winner is not None or (not pending and idx >= len(ordered)):
                break
            now = time.monotonic()
            wait = deadline - now
            if wait <= 0:
                break
            if idx < len(ordered):
                wait = min(wait, max(0.0, next_start - now))
            for key, _ in sel.select(timeout=wait):
                sock = key.fileobj
                sel.unregister(sock)
                pending.discard(sock)
                try:
                    err = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                except OSError:
                    err = -1
                if err == 0:
                    winner = sock
                    break
                sock.close()
    finally:
        sel.close()
        for sock in pending:
            sock.close()

    if winner is None:
        raise OSError("Endpoint is unavailable.")
    try:
        winner.settimeout(timeout if timeout is not None else max(0.01, give_up_at - time.monotonic()))
        limit_timeout(winner, give_up_at)  # Also covers the TLS handshake.
        return winner
    except BaseException:
        winner.close()
        raise


def discover(url):
    """A single bounded, unauthenticated GET, with pinned DNS and no redirects or proxies."""
    give_up_at = time.monotonic() + PROBE_SECONDS
    try:
        parts = urlsplit(clean_url(url))
        port = parts.port or (443 if parts.scheme == "https" else 80)
        addresses = socket.getaddrinfo(parts.hostname, port, type=socket.SOCK_STREAM)
        if any(not allowed_ip(ipaddress.ip_address(address[4][0])) for address in addresses):
            raise ValueError("Endpoint address is not supported.")
        if not addresses:
            return []
        cls = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
        conn = cls(parts.hostname, port, timeout=3)
        # Keep the original host for TLS hostname verification and HTTP Host, but connect
        # to the addresses validated above instead of resolving the name again.
        def connect(_address, timeout, source_address):
            return _connect_addresses(addresses, give_up_at, timeout, source_address)

        # The status line, headers and body are all read through this one file object.
        def respond(sock, *args, **kwargs):
            reader = io.BufferedReader(DeadlineReader(sock, give_up_at))
            return http.client.HTTPResponse(types.SimpleNamespace(makefile=lambda _mode: reader), *args, **kwargs)

        conn._create_connection = connect
        conn.response_class = respond
        try:
            path = parts.path.rstrip("/")
            path = path + "/models" if path else "/v1/models"
            conn.request("GET", path, headers={"Accept": "application/json"})
            response = conn.getresponse()
            if response.status != 200:
                return []
            content = response.read(1024 * 1024 + 1)
            if len(content) > 1024 * 1024:
                return []
            data = json.loads(content)
            rows = data.get("data") if isinstance(data, dict) else None
            if not isinstance(rows, list):
                return []
            return list(dict.fromkeys(
                row["id"] for row in rows if isinstance(row, dict)
                and isinstance(row.get("id"), str) and 0 < len(row["id"]) <= 512
                and not any(ord(c) < 32 for c in row["id"])
            ))[:500]
        finally:
            conn.close()
    except (OSError, ValueError, http.client.HTTPException):
        return []


def execute(body, load=None, save=None, writable=None, probe=discover):
    """Use Hermes's own profile-context config access; return an allow-listed response."""
    if not isinstance(body, dict):
        raise ValueError("Invalid endpoint request.")
    action = body.get("action")
    if action == "discover":
        return {"models": probe(clean_url(body.get("api_url")))}
    if action not in ("list", "save", "delete", "status"):
        raise ValueError("Unknown endpoint action.")
    lock = _write_lock
    if load is None:
        from hermes_cli import config as hermes_config

        # Runtime load_config expands environment references and merges defaults. Round-trip
        # only the raw user mapping, refusing malformed YAML so an edit cannot erase it.
        load = stored_config
        save = hermes_config.save_config
        writable = HermesConfigAccess().can_write
        lock = config_lock()
    with lock:
        cfg = load()
        entries = cfg.get("custom_providers")
        if entries is None:
            entries = []
        if not isinstance(entries, list):
            raise ValueError("Custom provider configuration is not a list.")
        entries = list(entries)
        rows = [(i, row) for i, entry in enumerate(entries) if (row := public_entry(entry))]
        if len({row["id"] for _, row in rows}) != len(rows):
            raise ValueError("Gateway configuration contains duplicate endpoint identities.")
        custom_ids = {row["id"] for _, row in rows}
        named = [row for row in named_local_rows(cfg) if row["id"] not in custom_ids]
        can_write = bool(writable())
        if action in ("save", "delete"):
            if not can_write:
                raise ValueError("Gateway configuration is read-only.")
            original = body.get("id")
            if any(row["id"] == original for row in named):
                raise ValueError("This provider is defined in the Hermes configuration; edit it there.")
            matches = [
                i for i, entry in enumerate(entries)
                if isinstance(entry, dict) and isinstance(entry.get("provider_key") or entry.get("name"), str)
                and slug(entry.get("provider_key") or entry["name"]) == original
            ]
            if original is not None and (len(matches) != 1 or not any(i in matches for i, _ in rows)):
                raise ValueError("Endpoint changed or no longer exists.")
            if action == "delete":
                if not matches:
                    raise ValueError("Choose an endpoint to delete.")
                entries.pop(matches[0])
            else:
                name = clean_text(body.get("name"), 128)
                url = clean_url(body.get("api_url"))
                if not urlsplit(url).path:
                    url += "/v1"
                model = clean_text(body.get("model"), 512)
                if not re.fullmatch(r"[\w ._:()\[\]-]+", name) or name in (".", ".."):
                    raise ValueError("Use a supported provider name.")
                index = matches[0] if matches else len(entries)
                entry = dict(entries[index]) if matches else {"api_mode": "chat_completions"}
                model = model_to_store(model, entry)
                new_id = slug(entry.get("provider_key") or name)
                if new_id == "custom:":
                    raise ValueError("Enter a provider name.")
                if any(
                    isinstance(other, dict) and isinstance(other.get("provider_key") or other.get("name"), str)
                    and slug(other.get("provider_key") or other["name"]) == new_id and i != index
                    for i, other in enumerate(entries)
                ):
                    raise ValueError("An endpoint with that name already exists.")
                if matches and url != public_entry(entry)["api_url"] and any(
                    entry.get(k) for k in ("api_key", "key_env", "api_key_env", "key_cmd", "extra_headers")
                ):
                    raise ValueError("Change the URL of a credentialed provider on the gateway.")
                entry.update(name=name, base_url=url, model=model)
                if matches:
                    entries[index] = entry
                else:
                    entries.append(entry)
            save({**cfg, "custom_providers": entries})
            stored = load().get("custom_providers", [])
            if stored != entries:
                raise ValueError("Gateway did not save the requested endpoints.")
            rows = [(i, row) for i, entry in enumerate(entries) if (row := public_entry(entry))]
        listed = [row for _, row in rows] + named
        result = {"writable": can_write, "endpoints": listed}
    if action == "status":
        # Avoid probing unrelated profiles or any URL supplied by a picker.
        ids = body.get("ids")
        if not isinstance(ids, list) or len(ids) > 100 or not all(isinstance(v, str) and len(v) <= 256 for v in ids):
            raise ValueError("Invalid endpoint IDs.")
        selected = [row for row in listed if row["id"] in ids]
        with ThreadPoolExecutor(max_workers=8) as pool:
            result["endpoints"] = [
                {**row, "models": found} for row, found in zip(
                    selected, pool.map(probe, (row["api_url"] for row in selected))
                )
            ]
    return result


async def execute_off_loop(body):
    if not isinstance(body, dict) or body.get("action") not in ("discover", "status"):
        return await asyncio.to_thread(execute, body)
    # As asyncio.to_thread does, carry the request's context (its profile scope) to the thread.
    context = contextvars.copy_context()
    return await asyncio.get_running_loop().run_in_executor(_probe_pool, context.run, execute, body)


def install_routes(adapter_cls):
    table = getattr(adapter_cls, "_http_route_table", None)
    if not callable(table) or getattr(table, "_iris_custom_endpoints_patched", False):
        return

    @functools.wraps(table)
    def wrapped(self, *args, **kwargs):
        routes = list(table(self, *args, **kwargs))

        async def handler(request):
            if (denied := _denied(self, request)) is not None:
                return denied
            try:
                body = await request.json()
                result = await execute_off_loop(body)
            except ValueError:
                return _error("Invalid endpoint or configuration change.", 400, "invalid_endpoint")
            except Exception:
                return _error("Custom endpoint request failed.", 500, "endpoint_failed")
            return _json(result)

        if not any(row[:2] == ("POST", ROUTE) for row in routes):
            routes.append(("POST", ROUTE, handler))
        return routes

    wrapped._iris_custom_endpoints_patched = True
    adapter_cls._http_route_table = wrapped
