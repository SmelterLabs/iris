"""Tests for verified gateway bridge plugin self-update and detached restart worker."""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import http.server
import importlib.util
import io
import json
import os
import socketserver
import sys
import tarfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest


def _load_mod():
    path = Path(__file__).resolve().parents[1] / "bridge_update.py"
    spec = importlib.util.spec_from_file_location("iris_bridge_update_test", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _make_tar_gz(
    entries: list[tuple[str, bytes | None, int | None, str | None]],
    *,
    pax_comment: str | None = None,
) -> bytes:
    """Build a tar.gz in memory. Each entry is ``(name, data, type_override, linkname)``."""
    tar_buf = io.BytesIO()
    with tarfile.open(
        fileobj=tar_buf,
        mode="w",
        format=tarfile.PAX_FORMAT,
        pax_headers={"comment": pax_comment} if pax_comment else None,
    ) as tar:
        for name, data, kind, linkname in entries:
            info = tarfile.TarInfo(name=name)
            if kind is not None:
                info.type = kind
            if linkname is not None:
                info.linkname = linkname
            if data is not None:
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
            else:
                info.size = 0
                tar.addfile(info)
    gz_buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=gz_buf, mtime=0) as gz:
        gz.write(tar_buf.getvalue())
    return gz_buf.getvalue()


def _valid_plugin_files(version: str = "0.15.0", marker: str = "v15") -> dict[str, bytes]:
    return {
        "plugin.yaml": f"name: iris-gateway-bridge\nversion: {version}\n".encode("utf-8"),
        "README.md": b"# Bridge\n",
        "__init__.py": f"MARKER = '{marker}'\ndef register(ctx):\n    pass\n".encode("utf-8"),
        "bridge_info.py": b"def bridge_meta(v=1):\n    return {'version': v}\n",
        "bridge_update.py": b"UPDATED = True\n",
    }


def _make_stable_archive(files: dict[str, bytes]) -> tuple[bytes, str]:
    entries = [(f"iris-gateway-bridge/{name}", data, None, None) for name, data in files.items()]
    blob = _make_tar_gz(entries)
    return blob, hashlib.sha256(blob).hexdigest()


def _make_main_archive(files: dict[str, bytes], commit_sha: str) -> bytes:
    prefix = f"SmelterLabs-iris-{commit_sha[:7]}"
    entries = [
        (f"{prefix}/README.md", b"# Iris\n", None, None),
        (f"{prefix}/plugins/iris-gateway-bridge/tests/test_x.py", b"assert True\n", None, None),
    ]
    for name, data in files.items():
        entries.append((f"{prefix}/plugins/iris-gateway-bridge/{name}", data, None, None))
    return _make_tar_gz(entries, pax_comment=commit_sha)


def _seed_hermes_home(tmp_path: Path, version: str = "0.14.0", marker: str = "v14") -> tuple[Path, Path]:
    home = tmp_path / "hermes-home"
    root_plugin = home / "plugins" / "iris-gateway-bridge"
    root_plugin.mkdir(parents=True)
    for name, data in _valid_plugin_files(version, marker).items():
        (root_plugin / name).write_bytes(data)
    (home / "config.yaml").write_text("plugins:\n  enabled:\n    - iris-gateway-bridge\n", encoding="utf-8")
    return home, root_plugin


# ---------------------------------------------------------------------------
# Request, URL, archive, and version security rules
# ---------------------------------------------------------------------------


def test_refuses_bad_channels_and_unexpected_parameters():
    mod = _load_mod()
    assert mod.parse_start_request({"channel": "stable"}) == ("stable", False)
    assert mod.parse_start_request({"channel": "MAIN", "interrupt": True}) == ("main", True)

    for bad in (
        "not-a-dict",
        {},
        {"channel": "beta"},
        {"channel": ""},
        {"channel": 123},
        {"channel": "stable", "interrupt": "yes"},
        {"channel": "stable", "url": "https://evil.example/a.tar.gz"},
        {"channel": "main", "commit": "a" * 40},
        {"channel": "main", "sha": "a" * 40},
        {"channel": "stable", "repo": "other/iris"},
        {"channel": "stable", "path": "/tmp/x"},
        {"channel": "stable", "command": "echo hi"},
        {"channel": "stable", "files": {"a.py": "x"}},
    ):
        with pytest.raises(mod.UpdateError) as exc:
            mod.parse_start_request(bad)
        assert exc.value.status == 400


def test_refuses_non_https_and_non_official_urls():
    mod = _load_mod()
    assert mod.validate_official_url("https://api.github.com/repos/SmelterLabs/iris/releases/latest")
    assert mod.validate_official_url("https://objects.githubusercontent.com/some/asset")

    for bad in (
        "",
        "http://api.github.com/repos/SmelterLabs/iris/releases/latest",
        "file:///etc/passwd",
        "https://evil.example.test/iris-gateway-bridge.tar.gz",
        "https://user:pass@github.com/SmelterLabs/iris",
        "https://github.com.evil.example/x",
    ):
        with pytest.raises(mod.UpdateError) as exc:
            mod.validate_official_url(bad)
        assert exc.value.code == "unsafe_url"


def test_refuses_unsafe_archives_links_traversal_unexpected_files_and_bad_code():
    mod = _load_mod()
    good = _valid_plugin_files("0.15.0")

    # Symlink
    bad_sym = _make_tar_gz(
        [(f"iris-gateway-bridge/{k}", v, None, None) for k, v in good.items()]
        + [("iris-gateway-bridge/link.py", None, tarfile.SYMTYPE, "/etc/passwd")]
    )
    with pytest.raises(mod.UpdateError) as exc:
        mod.extract_and_verify_archive(bad_sym, channel="stable")
    assert exc.value.code == "unsafe_archive"

    # Hardlink
    bad_lnk = _make_tar_gz(
        [(f"iris-gateway-bridge/{k}", v, None, None) for k, v in good.items()]
        + [("iris-gateway-bridge/hl.py", None, tarfile.LNKTYPE, "iris-gateway-bridge/__init__.py")]
    )
    with pytest.raises(mod.UpdateError) as exc:
        mod.extract_and_verify_archive(bad_lnk, channel="stable")
    assert exc.value.code == "unsafe_archive"

    # Traversal (`..`)
    bad_dotdot = _make_tar_gz([("iris-gateway-bridge/../escape.py", b"x = 1\n", None, None)])
    with pytest.raises(mod.UpdateError) as exc:
        mod.extract_and_verify_archive(bad_dotdot, channel="stable")
    assert exc.value.code == "unsafe_archive"

    # Absolute path
    bad_abs = _make_tar_gz([("/etc/evil.py", b"x = 1\n", None, None)])
    with pytest.raises(mod.UpdateError) as exc:
        mod.extract_and_verify_archive(bad_abs, channel="stable")
    assert exc.value.code == "unsafe_archive"

    # Unexpected file extension / binary
    bad_ext = _make_tar_gz(
        [(f"iris-gateway-bridge/{k}", v, None, None) for k, v in good.items()]
        + [("iris-gateway-bridge/payload.sh", b"#!/bin/sh\n", None, None)]
    )
    with pytest.raises(mod.UpdateError) as exc:
        mod.extract_and_verify_archive(bad_ext, channel="stable")
    assert exc.value.code == "unsafe_archive"

    # Oversize file
    huge = dict(good)
    huge["big.py"] = b"#" + b"a" * (mod.MAX_FILE_BYTES + 10)
    bad_size, _ = _make_stable_archive(huge)
    with pytest.raises(mod.UpdateError) as exc:
        mod.extract_and_verify_archive(bad_size, channel="stable")
    assert exc.value.code == "unsafe_archive"

    # Python syntax error rejected before touching disk
    broken = dict(good)
    broken["__init__.py"] = b"def broken(:\n"
    bad_syntax, _ = _make_stable_archive(broken)
    with pytest.raises(mod.UpdateError) as exc:
        mod.extract_and_verify_archive(bad_syntax, channel="stable")
    assert exc.value.code == "invalid_plugin_code"

    # Checksum mismatch
    blob, _ = _make_stable_archive(good)
    with pytest.raises(mod.UpdateError) as exc:
        mod.extract_and_verify_archive(blob, channel="stable", expected_sha256="0" * 64)
    assert exc.value.code == "checksum_mismatch"

    # Main tarball commit SHA mismatch
    sha = "a" * 40
    main_blob = _make_main_archive(good, sha)
    with pytest.raises(mod.UpdateError) as exc:
        mod.extract_and_verify_archive(main_blob, channel="main", expected_main_sha="b" * 40)
    assert exc.value.code == "commit_mismatch"

    # Valid main tarball passes and excludes tests/
    pkg = mod.extract_and_verify_archive(main_blob, channel="main", expected_main_sha=sha)
    assert pkg.version == "0.15.0"
    assert "test_x.py" not in pkg.files


def test_refuses_downgrade_and_missing_stable_checksum(tmp_path):
    mod = _load_mod()
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0")

    older_blob, older_sha = _make_stable_archive(_valid_plugin_files("0.13.0", "v13"))
    release_json = json.dumps(
        {
            "tag_name": "v0.6.0",
            "assets": [
                {
                    "name": mod.ARCHIVE_ASSET_NAME,
                    "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.6.0/iris-gateway-bridge.tar.gz",
                    "digest": f"sha256:{older_sha}",
                },
                {
                    "name": mod.CHECKSUM_ASSET_NAME,
                    "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.6.0/iris-gateway-bridge.tar.gz.sha256",
                },
            ],
        }
    ).encode("utf-8")

    def fake_fetch(url: str, _max: int) -> bytes:
        if url.endswith("/releases/latest"):
            return release_json
        if url.endswith(".sha256"):
            return f"{older_sha}  {mod.ARCHIVE_ASSET_NAME}\n".encode("utf-8")
        return older_blob

    with pytest.raises(mod.UpdateError) as exc:
        mod.start_bridge_update(
            {"channel": "stable"},
            plugin_dir=root_plugin,
            fetcher=fake_fetch,
            hermes_finder=lambda: "/usr/bin/hermes",
            worker_spawner=lambda _p: 99999,
        )
    assert exc.value.code == "version_downgrade"

    # Missing checksum asset on release -> refused cleanly.
    no_checksum_json = json.dumps({"tag_name": "v0.6.0", "assets": []}).encode("utf-8")
    with pytest.raises(mod.UpdateError) as exc:
        mod.download_verified_package("stable", fetcher=lambda _u, _m: no_checksum_json)
    assert exc.value.code == "release_asset_missing"


def test_http_routes_enforce_auth_and_fail_closed():
    mod = _load_mod()

    class _Req:
        def __init__(self, body=None):
            self._body = body

        async def json(self):
            return self._body

    denied = {"status": 401, "body": "unauthorized"}
    denied_adapter = SimpleNamespace(_check_auth=lambda _r: denied)
    assert asyncio.run(mod.handle_update_status(denied_adapter, _Req())) == denied
    assert asyncio.run(mod.handle_update_start(denied_adapter, _Req({"channel": "stable"}))) == denied
    assert asyncio.run(mod.handle_update_interrupt(denied_adapter, _Req({}))) == denied

    # Missing _check_auth fails closed with 503.
    no_auth = SimpleNamespace(_check_auth=None)
    for coro in (
        mod.handle_update_status(no_auth, _Req()),
        mod.handle_update_start(no_auth, _Req({"channel": "stable"})),
        mod.handle_update_interrupt(no_auth, _Req({})),
    ):
        res = asyncio.run(coro)
        status = res["status"] if isinstance(res, dict) else res.status
        assert status == 503


# ---------------------------------------------------------------------------
# Profile scoping: leaves untouched profiles and config.yaml alone
# ---------------------------------------------------------------------------


def test_targets_only_existing_non_disabled_plugin_folders_and_never_touches_config(tmp_path):
    mod = _load_mod()
    home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0")
    root_cfg_before = (home / "config.yaml").read_bytes()

    # Profile A: has plugin and is enabled -> MUST be updated.
    prof_a = home / "profiles" / "alpha"
    prof_a_plugin = prof_a / "plugins" / "iris-gateway-bridge"
    prof_a_plugin.mkdir(parents=True)
    for name, data in _valid_plugin_files("0.13.0", "v13").items():
        (prof_a_plugin / name).write_bytes(data)
    (prof_a / "config.yaml").write_text("plugins:\n  enabled:\n    - iris-gateway-bridge\n", encoding="utf-8")
    prof_a_cfg_before = (prof_a / "config.yaml").read_bytes()

    # Profile B: has plugin, explicitly disabled -> MUST be left alone.
    prof_b = home / "profiles" / "disabled-prof"
    prof_b_plugin = prof_b / "plugins" / "iris-gateway-bridge"
    prof_b_plugin.mkdir(parents=True)
    for name, data in _valid_plugin_files("0.12.0", "v12").items():
        (prof_b_plugin / name).write_bytes(data)
    (prof_b / "config.yaml").write_text("plugins:\n  disabled: [iris-gateway-bridge]\n", encoding="utf-8")

    # Profile C: no bridge plugin installed -> MUST NOT get one.
    prof_c = home / "profiles" / "no-plugin"
    prof_c.mkdir(parents=True)
    (prof_c / "config.yaml").write_text("model: default\n", encoding="utf-8")

    targets = mod.discover_target_plugin_dirs(root_plugin)
    assert targets == [root_plugin, prof_a_plugin]
    assert prof_b_plugin not in targets
    assert not (prof_c / "plugins" / "iris-gateway-bridge").exists()
    assert (home / "config.yaml").read_bytes() == root_cfg_before
    assert (prof_a / "config.yaml").read_bytes() == prof_a_cfg_before


# ---------------------------------------------------------------------------
# Worker lifecycle: busy gateway, repeated request idempotency, rollback, unrestartable
# ---------------------------------------------------------------------------


def test_busy_gateway_waits_repeated_request_changes_nothing_and_interrupt_proceeds(tmp_path):
    mod = _load_mod()
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    v15_files = _valid_plugin_files("0.15.0", "v15")
    archive, sha = _make_stable_archive(v15_files)
    release_json = json.dumps(
        {
            "tag_name": "v0.7.0",
            "assets": [
                {"name": mod.ARCHIVE_ASSET_NAME, "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.7.0/iris-gateway-bridge.tar.gz"},
                {"name": mod.CHECKSUM_ASSET_NAME, "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.7.0/iris-gateway-bridge.tar.gz.sha256"},
            ],
        }
    ).encode("utf-8")

    def fetcher(url: str, _max: int) -> bytes:
        if url.endswith("/releases/latest"):
            return release_json
        if url.endswith(".sha256"):
            return f"{sha}  {mod.ARCHIVE_ASSET_NAME}\n".encode("utf-8")
        return archive

    spawned_states: list[Path] = []
    status, resp = mod.start_bridge_update(
        {"channel": "stable"},
        plugin_dir=root_plugin,
        fetcher=fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        worker_spawner=lambda p: (spawned_states.append(p), os.getpid())[1],
    )
    assert status == 202
    assert len(spawned_states) == 1
    job_id = resp["update"]["job_id"]

    # Repeated request while active changes nothing and spawns no second worker.
    status2, resp2 = mod.start_bridge_update(
        {"channel": "main", "interrupt": True},
        plugin_dir=root_plugin,
        fetcher=fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        worker_spawner=lambda p: (spawned_states.append(p), os.getpid())[1],
    )
    assert status2 == 200
    assert resp2["already_in_progress"] is True
    assert resp2["update"]["job_id"] == job_id
    assert len(spawned_states) == 1

    # Simulate busy gateway refusing twice, then succeeding after explicit interrupt.
    calls: list[bool] = []
    now = [0.0]

    def fake_restart(_bin: str, interrupt: bool) -> tuple[int, str]:
        calls.append(interrupt)
        if not interrupt:
            return 1, "Refusing to restart the gateway: 2 live session(s) would be interrupted."
        return 0, "Restarted."

    def fake_sleep(secs: float) -> None:
        now[0] += secs
        # On the first waiting cycle, verify disk files were restored to v14 while waiting,
        # then send an explicit interrupt.
        if len(calls) == 1:
            assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
            st = mod.read_update_state(root_plugin)
            assert st is not None and st["status"] == "waiting_for_idle"
            assert st["live_sessions"] == 2
            mod.interrupt_bridge_update({}, plugin_dir=root_plugin)

    result = mod.run_worker(
        spawned_states[0],
        run_restart=fake_restart,
        check_health=lambda *_a: (True, None),
        sleep_fn=fake_sleep,
        clock_fn=lambda: now[0],
        idle_retry_secs=1.0,
    )
    assert calls == [False, True]
    assert result["status"] == "updated"
    assert "MARKER = 'v15'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")


def test_failed_health_check_restores_previous_plugin_across_all_profiles(tmp_path):
    mod = _load_mod()
    home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    prof_plugin = home / "profiles" / "research" / "plugins" / "iris-gateway-bridge"
    prof_plugin.mkdir(parents=True)
    for name, data in _valid_plugin_files("0.13.0", "v13-prof").items():
        (prof_plugin / name).write_bytes(data)

    v15_files = _valid_plugin_files("0.15.0", "v15-bad")
    v15_files["extra_new.py"] = b"EXTRA = 1\n"
    archive, sha = _make_stable_archive(v15_files)
    release_json = json.dumps(
        {
            "tag_name": "v0.7.0",
            "assets": [
                {"name": mod.ARCHIVE_ASSET_NAME, "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.7.0/iris-gateway-bridge.tar.gz"},
                {"name": mod.CHECKSUM_ASSET_NAME, "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.7.0/iris-gateway-bridge.tar.gz.sha256"},
            ],
        }
    ).encode("utf-8")

    def fetcher(url: str, _max: int) -> bytes:
        if url.endswith("/releases/latest"):
            return release_json
        if url.endswith(".sha256"):
            return f"{sha}  {mod.ARCHIVE_ASSET_NAME}\n".encode("utf-8")
        return archive

    spawned: list[Path] = []
    mod.start_bridge_update(
        {"channel": "stable", "interrupt": True},
        plugin_dir=root_plugin,
        fetcher=fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        worker_spawner=lambda p: (spawned.append(p), os.getpid())[1],
    )

    now = [0.0]
    restart_calls: list[bool] = []

    def fake_restart(_bin: str, interrupt: bool) -> tuple[int, str]:
        restart_calls.append(interrupt)
        return 0, "ok"

    def fake_health(_bin, _url, expected_ver, _fp, _dir):
        # New v0.15.0 fails health check; restored v0.13.0/v0.14.0 comes back healthy.
        if expected_ver == "0.15.0":
            return False, "gateway failed to boot"
        return True, None

    result = mod.run_worker(
        spawned[0],
        run_restart=fake_restart,
        check_health=fake_health,
        sleep_fn=lambda s: now.__setitem__(0, now[0] + s),
        clock_fn=lambda: now[0],
        health_timeout_secs=3.0,
        health_poll_secs=1.0,
    )
    assert result["status"] == "failed_restored"
    assert "restored" in result["message"].lower()
    assert len(restart_calls) == 2  # initial restart + rollback restart
    assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
    assert "MARKER = 'v13-prof'" in (prof_plugin / "__init__.py").read_text(encoding="utf-8")
    assert not (root_plugin / "extra_new.py").exists()
    assert not (prof_plugin / "extra_new.py").exists()


def test_unrestartable_gateway_leaves_files_untouched(tmp_path):
    mod = _load_mod()
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")

    # Missing hermes CLI refuses immediately before download or any file write.
    with pytest.raises(mod.UpdateError) as exc:
        mod.start_bridge_update(
            {"channel": "stable"},
            plugin_dir=root_plugin,
            hermes_finder=lambda: None,
        )
    assert exc.value.code == "cannot_restart"
    assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")


def test_disposable_gateway_detached_worker_survives_client_closing(tmp_path):
    """End-to-end test spawning a REAL detached worker subprocess against a disposable gateway."""
    mod = _load_mod()
    home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")

    # Disposable loopback HTTP server acting as the gateway's `/health` endpoint.
    busy_flag = tmp_path / "busy.flag"
    busy_flag.write_text("busy", encoding="utf-8")
    restarted_flag = tmp_path / "restarted.flag"

    class _HealthHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            body = json.dumps({"status": "ok", "restarted": restarted_flag.is_file()}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    server = _Server(("127.0.0.1", 0), _HealthHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    # Disposable fake `hermes` script: refuses while busy.flag exists, succeeds once cleared.
    fake_hermes = tmp_path / ("fake_hermes.cmd" if os.name == "nt" else "fake_hermes.sh")
    if os.name == "nt":
        fake_hermes.write_text(
            f"@echo off\r\n"
            f"if exist \"{busy_flag}\" (\r\n"
            f"  echo Refusing to restart the gateway: 1 live session^(s^) would be interrupted.\r\n"
            f"  exit /b 1\r\n"
            f")\r\n"
            f"echo restarted>\"{restarted_flag}\"\r\n"
            f"exit /b 0\r\n",
            encoding="utf-8",
        )
    else:
        fake_hermes.write_text(
            f"#!/bin/sh\n"
            f"if [ -f \"{busy_flag}\" ]; then\n"
            f"  echo 'Refusing to restart the gateway: 1 live session(s) would be interrupted.'\n"
            f"  exit 1\n"
            f"fi\n"
            f"echo restarted > \"{restarted_flag}\"\n"
            f"exit 0\n",
            encoding="utf-8",
        )
        fake_hermes.chmod(0o755)

    v15_files = _valid_plugin_files("0.15.0", "v15-live")
    archive, sha = _make_stable_archive(v15_files)
    release_json = json.dumps(
        {
            "tag_name": "v0.7.0",
            "assets": [
                {"name": mod.ARCHIVE_ASSET_NAME, "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.7.0/iris-gateway-bridge.tar.gz"},
                {"name": mod.CHECKSUM_ASSET_NAME, "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.7.0/iris-gateway-bridge.tar.gz.sha256"},
            ],
        }
    ).encode("utf-8")

    def fetcher(url: str, _max: int) -> bytes:
        if url.endswith("/releases/latest"):
            return release_json
        if url.endswith(".sha256"):
            return f"{sha}  {mod.ARCHIVE_ASSET_NAME}\n".encode("utf-8")
        return archive

    try:
        status, resp = mod.start_bridge_update(
            {"channel": "stable", "interrupt": False},
            plugin_dir=root_plugin,
            health_url=f"http://127.0.0.1:{port}/health",
            fetcher=fetcher,
            hermes_finder=lambda: str(fake_hermes),
        )
        assert status == 202
        assert resp["update"]["status"] == "queued"

        # Wait until the detached worker transitions to `waiting_for_idle` (simulating Iris closed).
        deadline = time.monotonic() + 15.0
        saw_waiting = False
        while time.monotonic() < deadline:
            st = mod.read_update_state(root_plugin)
            if st and st.get("status") == "waiting_for_idle":
                saw_waiting = True
                break
            time.sleep(0.15)
        assert saw_waiting, f"worker never entered waiting_for_idle: {mod.read_update_state(root_plugin)}"

        # A second request while waiting changes nothing.
        status2, resp2 = mod.start_bridge_update(
            {"channel": "stable"},
            plugin_dir=root_plugin,
            health_url=f"http://127.0.0.1:{port}/health",
            fetcher=fetcher,
            hermes_finder=lambda: str(fake_hermes),
        )
        assert status2 == 200
        assert resp2["already_in_progress"] is True

        # Clear the busy session; the detached worker completes on its own with no client attached.
        busy_flag.unlink()
        deadline = time.monotonic() + 20.0
        final = None
        while time.monotonic() < deadline:
            final = mod.read_update_state(root_plugin)
            if final and final.get("status") == "updated":
                break
            time.sleep(0.2)
        assert final is not None and final.get("status") == "updated", f"final state: {final}"
        assert restarted_flag.is_file()
        assert "MARKER = 'v15-live'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
    finally:
        server.shutdown()
