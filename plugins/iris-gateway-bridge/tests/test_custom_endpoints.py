from __future__ import annotations

import asyncio
import contextvars
import copy
import errno
import importlib
import json
import selectors
import socket
import ssl
import sys
import threading
import time
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

pkg = types.ModuleType("iris_custom_endpoint_test")
pkg.__path__ = [str(Path(__file__).resolve().parent.parent)]
sys.modules[pkg.__name__] = pkg
endpoints = importlib.import_module(f"{pkg.__name__}.custom_endpoints")


def test_crud_preserves_other_profile_config_and_never_returns_credentials():
    cfg = {
        "model": {"default": "demo/default"},
        "unrelated": {"token": "${DEMO_TOKEN}"},
        "custom_providers": [{
            "name": "Existing", "base_url": "http://localhost:8080/v1",
            "model": "demo/original", "api_key": "invented-placeholder", "extra_body": {"x": 1},
        }],
    }
    other = copy.deepcopy(cfg)
    calls = []

    def save(updated):
        calls.append(copy.deepcopy(updated))
        cfg.update(updated)

    def call(body):
        return endpoints.execute(body, lambda: cfg, save, lambda: True)

    initial = call({"action": "list"})
    assert "invented-placeholder" not in json.dumps(initial)
    result = call({"action": "save", "id": None, "name": "Offline", "api_url": "http://localhost:8081/v1", "model": "demo/offline"})
    assert len(result["endpoints"]) == 2
    call({"action": "save", "id": "custom:existing", "name": "Existing", "api_url": "http://localhost:8080/v1", "model": "demo/edited"})
    assert cfg["custom_providers"][0]["extra_body"] == {"x": 1}
    assert cfg["custom_providers"][0]["api_key"] == "invented-placeholder"
    with pytest.raises(ValueError):
        call({"action": "save", "id": "custom:existing", "name": "Existing", "api_url": "http://localhost:8082/v1", "model": "demo/edited"})
    assert cfg["custom_providers"][0]["base_url"] == "http://localhost:8080/v1"
    call({"action": "delete", "id": "custom:offline"})
    assert len(cfg["custom_providers"]) == 1
    assert cfg["model"] == other["model"]
    assert cfg["unrelated"] == other["unrelated"]
    assert other["custom_providers"][0]["model"] == "demo/original"
    assert len(calls) == 3


@pytest.mark.parametrize("url", [
    "http://user:placeholder@localhost/v1", "http://localhost/v1?key=x",
    "file:///tmp/demo", "http://localhost/v1#x", "http://localhost:0/v1",
    "http://169.254.169.254/v1", "http://[fe80::1]/v1",
])
def test_unsafe_urls_refused_before_discovery(url):
    with pytest.raises(ValueError):
        endpoints.execute({"action": "discover", "api_url": url}, probe=lambda _: pytest.fail("unexpected probe"))


def test_named_loopback_providers_are_listed_read_only_and_probed():
    cfg = {
        "providers": {
            "lab-local": {"name": "Lab (local)", "api": "http://127.0.0.1:8090/v1", "default_model": "lab-27b",
                          "models": {"lab-27b": {"context_length": 4096}}},
            "lab-alt": {"name": "Lab alt", "api": "http://localhost:8091/v1", "models": {"alt-9b": {}}},
            "remote": {"name": "Remote", "api": "https://models.example.test/v1", "default_model": "remote-x"},
            "no-model": {"name": "No model", "api": "http://127.0.0.1:8092/v1"},
            "broken": "not-a-mapping",
        },
        "custom_providers": [{"name": "Edited", "base_url": "http://localhost:8080/v1", "model": "demo/loaded"}],
    }
    no_write = lambda _: pytest.fail("unexpected write")
    listed = endpoints.execute({"action": "list"}, lambda: cfg, no_write, lambda: True)["endpoints"]
    named = {row["id"]: row for row in listed if row.get("read_only")}
    assert set(named) == {"lab-local", "lab-alt"}
    assert named["lab-local"] == {"id": "lab-local", "name": "Lab (local)", "api_url": "http://127.0.0.1:8090/v1",
                                  "model": "lab-27b", "read_only": True}
    assert named["lab-alt"]["model"] == "alt-9b"
    assert [row["id"] for row in listed if not row.get("read_only")] == ["custom:edited"]

    probed = []
    status = endpoints.execute({"action": "status", "ids": ["lab-local"]}, lambda: cfg, no_write, lambda: True,
                               probe=lambda url: probed.append(url) or ["lab-27b"])
    assert probed == ["http://127.0.0.1:8090/v1"]
    assert status["endpoints"][0]["models"] == ["lab-27b"]

    for body in ({"action": "delete", "id": "lab-local"},
                 {"action": "save", "id": "lab-local", "name": "x", "api_url": "http://127.0.0.1:1/v1", "model": "y"}):
        with pytest.raises(ValueError, match="Hermes configuration"):
            endpoints.execute(body, lambda: cfg, no_write, lambda: True)


def test_status_checks_only_requested_saved_endpoints():
    cfg = {"custom_providers": [
        {"name": "Ready", "base_url": "http://localhost:8080/v1", "model": "demo/loaded"},
        {"name": "Wrong", "base_url": "http://localhost:8081/v1", "model": "demo/not-loaded"},
    ]}
    probed = []
    result = endpoints.execute(
        {"action": "status", "ids": ["custom:wrong"]},
        lambda: cfg, lambda _: pytest.fail("unexpected write"), lambda: True,
        probe=lambda url: probed.append(url) or ["demo/other"],
    )
    assert probed == ["http://localhost:8081/v1"]
    assert result["endpoints"][0]["models"] == ["demo/other"]
    assert result["endpoints"][0]["model"] == "demo/not-loaded"


def test_raw_profile_file_round_trip_preserves_templates_and_refuses_broken_yaml(tmp_path, monkeypatch):
    import yaml

    path = tmp_path / "config.yaml"
    path.write_text("unrelated:\n  token: ${DEMO_TOKEN}\ncustom_providers: []\n", encoding="utf-8")
    cli = types.ModuleType("hermes_cli")
    config = types.ModuleType("hermes_cli.config")
    config.get_config_path = lambda: path
    config._CONFIG_LOCK = threading.RLock()
    config.load_config = lambda: pytest.fail("expanded runtime config must not be loaded")
    config.save_config = lambda data: path.write_text(yaml.safe_dump(data), encoding="utf-8")
    cli.config = config
    monkeypatch.setitem(sys.modules, "hermes_cli", cli)
    monkeypatch.setitem(sys.modules, "hermes_cli.config", config)
    endpoints.execute({"action": "save", "id": None, "name": "Demo", "api_url": "http://localhost:8080", "model": "demo/a"})
    stored = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert stored["unrelated"]["token"] == "${DEMO_TOKEN}"
    assert stored["custom_providers"][0]["base_url"] == "http://localhost:8080/v1"
    path.write_text("custom_providers: [broken", encoding="utf-8")
    with pytest.raises(RuntimeError, match="could not be read") as refused:
        endpoints.execute({"action": "delete", "id": "custom:demo"})
    assert "broken" not in str(refused.value)
    assert path.read_text(encoding="utf-8") == "custom_providers: [broken"


def test_profile_file_reads_with_hermes_yaml_when_pyyaml_is_absent(tmp_path, monkeypatch):
    import yaml as real_yaml

    path = tmp_path / "config.yaml"
    path.write_text("providers:\n  lab-local:\n    base_url: http://127.0.0.1:8001/v1\n    model: demo/a\n", encoding="utf-8")
    cli = types.ModuleType("hermes_cli")
    config = types.ModuleType("hermes_cli.config")
    config.get_config_path = lambda: path
    config._CONFIG_LOCK = threading.RLock()
    config.save_config = lambda data: pytest.fail("list must not save")
    cli.config = config
    hermes_yaml = types.ModuleType("hermes_yaml")
    hermes_yaml.safe_load = real_yaml.safe_load
    monkeypatch.setitem(sys.modules, "hermes_cli", cli)
    monkeypatch.setitem(sys.modules, "hermes_cli.config", config)
    monkeypatch.setitem(sys.modules, "hermes_yaml", hermes_yaml)
    monkeypatch.setitem(sys.modules, "yaml", None)
    listed = endpoints.execute({"action": "list"})["endpoints"]
    assert [row["id"] for row in listed] == ["lab-local"]


def test_probe_reads_models_and_never_follows_redirects():
    visited = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            visited.append(self.path)
            if self.path == "/redirect/models":
                self.send_response(302)
                self.send_header("Location", "/v1/models")
                self.end_headers()
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"data":[{"id":"demo/loaded"},{"id":"demo/loaded"},{"id":123}]}')

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base = f"http://127.0.0.1:{server.server_port}"
        assert endpoints.discover(base + "/v1") == ["demo/loaded"]
        assert endpoints.discover(base + "/redirect") == []
        assert visited == ["/v1/models", "/redirect/models"]
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def probe_raw_server(answer, scheme="http"):
    """Probe a loopback server that hands its one connection to `answer(client, stop)`."""
    stop = threading.Event()
    listener = socket.create_server(("127.0.0.1", 0))
    listener.settimeout(5)

    def serve():
        try:
            client, _ = listener.accept()
            with client:
                client.recv(65536)
                answer(client, stop)
        except OSError:
            pass  # The probe hung up, which is what ends a dripping answer.

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    try:
        started = time.monotonic()
        found = endpoints.discover(f"{scheme}://127.0.0.1:{listener.getsockname()[1]}/v1")
        return found, time.monotonic() - started
    finally:
        stop.set()
        thread.join(5)
        listener.close()


@pytest.mark.parametrize(("scheme", "start"), [
    ("http", b"HTTP/1.1 200 OK\r\n\r\n"),
    ("http", b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n"),
    ("http", b"HTTP/1.1 200 OK\r\nX-Demo: "),
    ("http", b"HTTP/1.1 200 "),
    ("https", b"\x16\x03\x03\x40\x00"),
], ids=["body", "sized-body", "header", "status-line", "tls-handshake"])
def test_probe_of_a_dripping_server_ends_at_the_overall_deadline(monkeypatch, scheme, start):
    monkeypatch.setattr(endpoints, "PROBE_SECONDS", 0.5)

    def drip(client, stop):
        client.sendall(start)
        give_up = time.monotonic() + 5
        while time.monotonic() < give_up and not stop.wait(0.05):
            client.sendall(b"1")

    found, seconds = probe_raw_server(drip, scheme)
    assert found == []
    assert 0.3 < seconds < 2.5


def test_probe_accepts_an_answer_that_arrives_in_pieces_before_the_deadline():
    body = b'{"data":[{"id":"demo/slow"}]}'

    def trickle(client, stop):
        client.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % len(body))
        for i in range(0, len(body), 5):
            stop.wait(0.05)
            client.sendall(body[i:i + 5])

    assert probe_raw_server(trickle)[0] == ["demo/slow"]


def test_waiting_probes_leave_the_shared_executor_free(monkeypatch):
    profile = contextvars.ContextVar("profile", default=None)
    release = threading.Event()
    seen = []

    def execute(body):
        seen.append((body["action"], profile.get()))
        if body["action"] != "list":
            release.wait(10)
        return {"endpoints": []}

    monkeypatch.setattr(endpoints, "execute", execute)

    class Adapter:
        def _http_route_table(self):
            return []

        def _check_auth(self, request):
            return None

    class Request:
        def __init__(self, action):
            self.action = action

        async def json(self):
            return {"action": self.action}

    endpoints.install_routes(Adapter)
    handler = Adapter()._http_route_table()[0][2]

    async def scenario():
        profile.set("agent-alpha")
        # More than asyncio's default executor has threads on any computer.
        probes = [asyncio.create_task(handler(Request(action))) for action in ("discover", "status") * 20]
        try:
            await asyncio.sleep(0.1)
            listed = await asyncio.wait_for(handler(Request("list")), 5)
        finally:
            release.set()
        return [listed, *await asyncio.gather(*probes)]

    assert {response.status for response in asyncio.run(scenario())} == {200}
    assert len(seen) == 41
    assert {name for _, name in seen} == {"agent-alpha"}


def test_legacy_route_auth_and_native_rpc_use_the_same_operation(monkeypatch):
    rpc = importlib.import_module(f"{pkg.__name__}.plugin_rpc")
    called = []
    monkeypatch.setattr(endpoints, "execute", lambda body: called.append(body) or {"endpoints": []})

    class Adapter:
        def _http_route_table(self):
            return []

        def _check_auth(self, request):
            return None if request.authorized else types.SimpleNamespace(status=401)

    class Request:
        def __init__(self, authorized):
            self.authorized = authorized

        async def json(self):
            return {"action": "list"}

    endpoints.install_routes(Adapter)
    method, path, handler = Adapter()._http_route_table()[0]
    assert (method, path) == ("POST", endpoints.ROUTE)
    assert asyncio.run(handler(Request(False))).status == 401
    assert called == []
    assert asyncio.run(handler(Request(True))).status == 200
    assert rpc.rpc_custom_endpoints({"action": "list"}) == {"endpoints": []}
    assert called == [{"action": "list"}, {"action": "list"}]


def _make_model_server(bind_host, model_id, *, ipv6=False):
    hosts_seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            hosts_seen.append(self.headers.get("Host"))
            body = json.dumps({"data": [{"id": model_id}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    cls = type("ThreadingV6HTTPServer", (ThreadingHTTPServer,), {"address_family": socket.AF_INET6}) if ipv6 else ThreadingHTTPServer
    server = cls((bind_host, 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, hosts_seen


def test_happy_eyeballs_interleaves_families_and_wins_without_blocking_on_stalled_first_address(monkeypatch):
    """Count-based test: races stalled IPv6 against IPv4 without waiting for IPv6 to time out."""
    in_progress = getattr(errno, "WSAEWOULDBLOCK", errno.EINPROGRESS)
    attempts = []
    blocking_connect_calls = []
    created = []

    class FakeSocket:
        def __init__(self, family, kind, protocol):
            self.family = family
            self.kind = kind
            self.protocol = protocol
            self.blocking = True
            self.timeout = None
            self.closed = False
            self.target = None
            created.append(self)

        def setblocking(self, flag):
            self.blocking = flag
            self.timeout = None if flag else 0.0

        def settimeout(self, value):
            self.timeout = value
            self.blocking = value != 0.0

        def gettimeout(self):
            return self.timeout

        def connect(self, sockaddr):
            blocking_connect_calls.append(sockaddr)
            raise TimeoutError("blocking connect must not run on multi-address targets")

        def connect_ex(self, sockaddr):
            self.target = sockaddr
            attempts.append((self.family, sockaddr))
            return in_progress

        def getsockopt(self, level, optname):
            return 0 if self.family == socket.AF_INET else errno.ETIMEDOUT

        def close(self):
            self.closed = True

    class FakeSelector:
        def __init__(self):
            self.registered = []
            self.closed = False

        def register(self, fileobj, events, data=None):
            self.registered.append(fileobj)

        def unregister(self, fileobj):
            self.registered.remove(fileobj)

        def select(self, timeout=None):
            ready = [s for s in self.registered if s.family == socket.AF_INET]
            if ready:
                return [(types.SimpleNamespace(fileobj=ready[0]), selectors.EVENT_WRITE)]
            if timeout:
                time.sleep(min(timeout, 0.01))
            return []

        def close(self):
            self.closed = True

    monkeypatch.setattr(endpoints.socket, "socket", FakeSocket)
    monkeypatch.setattr(endpoints.selectors, "DefaultSelector", FakeSelector)
    monkeypatch.setattr(endpoints, "LOOPBACK_STAGGER_SECONDS", 0.005)
    addresses = [
        (socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("::1", 8080, 0, 0)),
        (socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("::1", 8081, 0, 0)),
        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 8080)),
    ]
    winner = endpoints._connect_addresses(addresses, time.monotonic() + 5, 3)
    assert blocking_connect_calls == []
    # RFC 8305 family interleaving: IPv4 is tried 2nd, before the second IPv6 address.
    assert [family for family, _ in attempts] == [socket.AF_INET6, socket.AF_INET]
    assert winner.family == socket.AF_INET
    assert not winner.closed
    assert winner.gettimeout() is not None and winner.gettimeout() > 0
    losers = [s for s in created if s is not winner]
    assert len(losers) == 1 and losers[0].closed


def test_discover_and_status_ipv4_only_localhost_connect_fast_with_exact_contract(monkeypatch):
    server, thread, hosts_seen = _make_model_server("127.0.0.1", "demo/v4-only")
    real_socket = socket.socket
    caller_tid = threading.get_ident()
    client_sockets = []

    class TrackedSocket(real_socket):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            if threading.get_ident() == caller_tid:
                client_sockets.append(self)

    try:
        url = f"http://localhost:{server.server_port}/v1"
        monkeypatch.setattr(endpoints.socket, "socket", TrackedSocket)
        started = time.monotonic()
        found = endpoints.discover(url)
        elapsed = time.monotonic() - started
        assert found == ["demo/v4-only"]
        assert elapsed < 0.2
        assert hosts_seen[-1] == f"localhost:{server.server_port}"
        assert client_sockets and all(s.fileno() == -1 for s in client_sockets)

        cfg = {"custom_providers": [{"name": "Local V4", "base_url": url, "model": "demo/v4-only"}]}
        status = endpoints.execute(
            {"action": "status", "ids": ["custom:local-v4"]},
            lambda: cfg, lambda _: pytest.fail("unexpected write"), lambda: True,
        )
        assert status == {
            "writable": True,
            "endpoints": [{
                "id": "custom:local-v4",
                "name": "Local V4",
                "api_url": url,
                "model": "demo/v4-only",
                "models": ["demo/v4-only"],
            }],
        }
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def test_discover_ipv6_only_server_via_literal_and_localhost(monkeypatch):
    try:
        server, thread, hosts_seen = _make_model_server("::1", "demo/v6-only", ipv6=True)
    except OSError:
        pytest.skip("IPv6 loopback is unavailable on this host")
    real_socket = socket.socket
    caller_tid = threading.get_ident()
    client_sockets = []

    class TrackedSocket(real_socket):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            if threading.get_ident() == caller_tid:
                client_sockets.append(self)

    try:
        monkeypatch.setattr(endpoints.socket, "socket", TrackedSocket)
        assert endpoints.discover(f"http://[::1]:{server.server_port}/v1") == ["demo/v6-only"]
        assert hosts_seen[-1] == f"[::1]:{server.server_port}"
        v6_addrs = [
            a for a in socket.getaddrinfo("localhost", server.server_port, type=socket.SOCK_STREAM)
            if a[0] == socket.AF_INET6
        ]
        if v6_addrs:
            assert endpoints.discover(f"http://localhost:{server.server_port}/v1") == ["demo/v6-only"]
            assert hosts_seen[-1] == f"localhost:{server.server_port}"
        assert client_sockets and all(s.fileno() == -1 for s in client_sockets)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def test_single_address_fast_path_skips_selector(monkeypatch):
    server, thread, _ = _make_model_server("127.0.0.1", "demo/single")
    selector_calls = []
    real_selector = selectors.DefaultSelector

    def counted_selector():
        selector_calls.append(1)
        return real_selector()

    try:
        monkeypatch.setattr(endpoints.selectors, "DefaultSelector", counted_selector)
        assert endpoints.discover(f"http://127.0.0.1:{server.server_port}/v1") == ["demo/single"]
        assert selector_calls == []
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def test_closed_port_timeout_dns_failure_and_mixed_batch_close_all_sockets(monkeypatch):
    in_progress = getattr(errno, "WSAEWOULDBLOCK", errno.EINPROGRESS)
    timeout_sockets = []

    class HangingSocket:
        def __init__(self, family, kind, protocol):
            self.family = family
            self.closed = False
            timeout_sockets.append(self)

        def setblocking(self, _flag):
            pass

        def connect_ex(self, _sockaddr):
            return in_progress

        def close(self):
            self.closed = True

    class QuietSelector:
        def __init__(self):
            self.closed = False

        def register(self, _sock, _events):
            pass

        def unregister(self, _sock):
            pass

        def select(self, timeout=None):
            if timeout:
                time.sleep(min(timeout, 0.02))
            return []

        def close(self):
            self.closed = True

    with monkeypatch.context() as mp:
        mp.setattr(endpoints.socket, "socket", HangingSocket)
        mp.setattr(endpoints.selectors, "DefaultSelector", QuietSelector)
        mp.setattr(endpoints, "LOOPBACK_STAGGER_SECONDS", 0.01)
        addrs = [
            (socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("::1", 9999, 0, 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 9999)),
        ]
        started = time.monotonic()
        with pytest.raises(OSError, match="unavailable"):
            endpoints._connect_addresses(addrs, started + 5, 0.12)
        elapsed = time.monotonic() - started
        assert 0.08 <= elapsed < 0.8
        assert len(timeout_sockets) == 2 and all(s.closed for s in timeout_sockets)

    # DNS failure returns [] cleanly.
    with monkeypatch.context() as mp:
        def fail_dns(*_args, **_kwargs):
            raise socket.gaierror(11001, "getaddrinfo failed")

        mp.setattr(endpoints.socket, "getaddrinfo", fail_dns)
        assert endpoints.discover("http://nonexistent.invalid:8080/v1") == []

    # Real closed port + reachable IPv4 server in one mixed status batch; zero leaked sockets.
    server, thread, _ = _make_model_server("127.0.0.1", "demo/up")
    probe_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    probe_sock.bind(("127.0.0.1", 0))
    closed_port = probe_sock.getsockname()[1]
    probe_sock.close()
    real_socket = socket.socket
    created_on_probe = []

    class TrackingSocket(real_socket):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            if threading.current_thread().name.startswith("ThreadPoolExecutor") or threading.current_thread() is threading.main_thread():
                created_on_probe.append(self)

    try:
        monkeypatch.setattr(endpoints.socket, "socket", TrackingSocket)
        monkeypatch.setattr(endpoints, "PROBE_SECONDS", 0.6)
        cfg = {"custom_providers": [
            {"name": "Up", "base_url": f"http://localhost:{server.server_port}/v1", "model": "demo/up"},
            {"name": "Down", "base_url": f"http://localhost:{closed_port}/v1", "model": "demo/down"},
        ]}
        result = endpoints.execute(
            {"action": "status", "ids": ["custom:up", "custom:down"]},
            lambda: cfg, lambda _: pytest.fail("unexpected write"), lambda: True,
        )
        by_id = {row["id"]: row["models"] for row in result["endpoints"]}
        assert by_id == {"custom:up": ["demo/up"], "custom:down": []}
        assert created_on_probe and all(s.fileno() == -1 for s in created_on_probe)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def test_https_happy_eyeballs_preserves_sni_hostname_and_blocking_timeout(monkeypatch):
    listener = socket.create_server(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    listener.settimeout(3)
    accepted = []

    def accept_one():
        try:
            c, _ = listener.accept()
            accepted.append(c)
        except OSError:
            pass

    thread = threading.Thread(target=accept_one, daemon=True)
    thread.start()
    wrapped_calls = []

    def fake_getaddrinfo(host, p, type=0):
        return [
            (socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("::1", p, 0, 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", p)),
        ]

    def fake_wrap_socket(self, sock, server_hostname=None, **_kwargs):
        wrapped_calls.append((server_hostname, sock.gettimeout()))
        sock.close()
        raise OSError("stop after verifying SNI")

    try:
        monkeypatch.setattr(endpoints.socket, "getaddrinfo", fake_getaddrinfo)
        monkeypatch.setattr(ssl.SSLContext, "wrap_socket", fake_wrap_socket)
        assert endpoints.discover(f"https://models.example.test:{port}/v1") == []
        assert len(wrapped_calls) == 1
        sni, sock_timeout = wrapped_calls[0]
        assert sni == "models.example.test"
        assert sock_timeout is not None and 0 < sock_timeout <= endpoints.PROBE_SECONDS
    finally:
        for c in accepted:
            c.close()
        listener.close()
        thread.join(3)
