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


@pytest.fixture(autouse=True)
def _isolate_hermes_home_env(monkeypatch):
    """Keep tests hermetic regardless of any HERMES_HOME set in the developer or CI shell."""
    monkeypatch.delenv("HERMES_HOME", raising=False)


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
            detach_checker=lambda: (True, None),
            cgroup_unit_fn=lambda: None,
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

    targets = mod.discover_target_plugin_dirs(root_plugin, served_profiles=["default", "alpha"])
    assert targets == [root_plugin, prof_a_plugin]
    assert prof_b_plugin not in targets
    assert not (prof_c / "plugins" / "iris-gateway-bridge").exists()
    assert (home / "config.yaml").read_bytes() == root_cfg_before
    assert (prof_a / "config.yaml").read_bytes() == prof_a_cfg_before

    # Without authoritative served_profiles when enabled profile plugin folders exist -> refuses cleanly!
    with pytest.raises(mod.UpdateError) as exc:
        mod.discover_target_plugin_dirs(root_plugin)
    assert exc.value.code == "ambiguous_targets"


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
        detach_checker=lambda: (True, None),
        cgroup_unit_fn=lambda: None,
        worker_spawner=lambda p: (spawned_states.append(p), os.getpid())[1],
        busy_counter=lambda: (0, 0),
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
        detach_checker=lambda: (True, None),
        cgroup_unit_fn=lambda: None,
        worker_spawner=lambda p: (spawned_states.append(p), os.getpid())[1],
        busy_counter=lambda: (0, 0),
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
        served_profiles=["default", "research"],
        fetcher=fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        detach_checker=lambda: (True, None),
        cgroup_unit_fn=lambda: None,
        worker_spawner=lambda p: (spawned.append(p), os.getpid())[1],
        busy_counter=lambda: (0, 0),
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
            cgroup_unit_fn=lambda: None,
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

    # Disposable fake `hermes` script: refuses while busy.flag exists; once idle, simulates a
    # gateway restart that imports the installed plugin and writes `.iris-update/loaded.json`.
    marker_helper = tmp_path / "record_loaded.py"
    bridge_update_src = Path(__file__).resolve().parents[1] / "bridge_update.py"
    marker_helper.write_text(
        f"import importlib.util, pathlib, sys\n"
        f"spec = importlib.util.spec_from_file_location('bu', r'{bridge_update_src}')\n"
        f"mod = importlib.util.module_from_spec(spec)\n"
        f"sys.modules['bu'] = mod\n"
        f"spec.loader.exec_module(mod)\n"
        f"mod.record_plugin_loaded(pathlib.Path(r'{root_plugin}'))\n",
        encoding="utf-8",
    )
    fake_hermes = tmp_path / ("fake_hermes.cmd" if os.name == "nt" else "fake_hermes.sh")
    if os.name == "nt":
        fake_hermes.write_text(
            f"@echo off\r\n"
            f"if exist \"{busy_flag}\" (\r\n"
            f"  echo Refusing to restart the gateway: 1 live session^(s^) would be interrupted.\r\n"
            f"  exit /b 1\r\n"
            f")\r\n"
            f"\"{sys.executable}\" \"{marker_helper}\" || exit /b 1\r\n"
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
            f"\"{sys.executable}\" \"{marker_helper}\" || exit 1\n"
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
            detach_checker=lambda: (True, None),
            cgroup_unit_fn=lambda: None,
            worker_spawner=lambda p: mod.spawn_detached_worker(
                p, systemd_scope_fn=lambda: None, windows_blocked_fn=lambda: False
            ),
            busy_counter=lambda: (0, 0),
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
            detach_checker=lambda: (True, None),
            cgroup_unit_fn=lambda: None,
            worker_spawner=lambda p: mod.spawn_detached_worker(
                p, systemd_scope_fn=lambda: None, windows_blocked_fn=lambda: False
            ),
            busy_counter=lambda: (0, 0),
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


# ---------------------------------------------------------------------------
# PR review regression tests: background tasks, no swap while waiting,
# plugin load verification, download concurrency lock, service detachment
# ---------------------------------------------------------------------------


def _stable_fetcher(mod, files: dict[str, bytes]):
    archive, sha = _make_stable_archive(files)
    release_json = json.dumps(
        {
            "tag_name": "v0.7.0",
            "assets": [
                {
                    "name": mod.ARCHIVE_ASSET_NAME,
                    "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.7.0/iris-gateway-bridge.tar.gz",
                    "digest": f"sha256:{sha}",
                },
                {
                    "name": mod.CHECKSUM_ASSET_NAME,
                    "browser_download_url": "https://github.com/SmelterLabs/iris/releases/download/v0.7.0/iris-gateway-bridge.tar.gz.sha256",
                },
            ],
        }
    ).encode("utf-8")

    def fetcher(url: str, _max: int) -> bytes:
        if url.endswith("/releases/latest"):
            return release_json
        if url.endswith(".sha256"):
            return f"{sha}  {mod.ARCHIVE_ASSET_NAME}\n".encode("utf-8")
        return archive

    return fetcher


def test_waits_for_background_tasks_without_swapping_live_files(tmp_path):
    """Default wait path waits for running background tasks (even with 0 live chats)
    and NEVER swaps staged files into the live plugin directory while waiting."""
    mod = _load_mod()
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    fetcher = _stable_fetcher(mod, _valid_plugin_files("0.15.0", "v15"))

    spawned: list[Path] = []
    status, resp = mod.start_bridge_update(
        {"channel": "stable", "interrupt": False},
        plugin_dir=root_plugin,
        fetcher=fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        detach_checker=lambda: (True, None),
        cgroup_unit_fn=lambda: None,
        worker_spawner=lambda p: (spawned.append(p), os.getpid())[1],
        busy_counter=lambda: (0, 2),
    )
    assert status == 202
    assert resp["update"]["status"] == "waiting_for_idle"
    assert resp["update"]["background_tasks"] == 2
    assert "2 background tasks" in resp["update"]["message"]
    # Live plugin directory is untouched before the worker even starts.
    assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")

    # Worker observes 2 background tasks for 2 ticks, then 0; hermes restart is NEVER called while busy.
    ticks = [(0, 2), (0, 1), (0, 0)]
    tick_idx = [0]
    restart_calls: list[bool] = []
    now = [0.0]

    def busy_probe() -> tuple[int, int]:
        idx = min(tick_idx[0], len(ticks) - 1)
        return ticks[idx]

    def fake_sleep(secs: float) -> None:
        now[0] += secs
        # Across every waiting tick, live files MUST remain untouched at v14.
        assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
        st = mod.read_update_state(root_plugin)
        assert st is not None and st["status"] == "waiting_for_idle"
        assert st["background_tasks"] in (1, 2)
        if now[0] >= (tick_idx[0] + 1) * 1.0:
            tick_idx[0] += 1

    def fake_restart(_bin: str, interrupt: bool) -> tuple[int, str]:
        restart_calls.append(interrupt)
        # By the time restart runs, the new files must have been swapped in once.
        assert "MARKER = 'v15'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
        return 0, "Restarted."

    result = mod.run_worker(
        spawned[0],
        run_restart=fake_restart,
        check_health=lambda *_a: (True, None),
        busy_probe=busy_probe,
        sleep_fn=fake_sleep,
        clock_fn=lambda: now[0],
        idle_retry_secs=1.0,
    )
    assert restart_calls == [False]
    assert result["status"] == "updated"
    assert "MARKER = 'v15'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")


def test_plugin_load_failure_with_healthy_gateway_restores_old_copy(tmp_path):
    """If `/health` returns 200 and new files are on disk, but the new plugin raises on import
    so no post-restart `loaded.json` appears, the worker rolls back to the previous copy."""
    mod = _load_mod()
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    # Pre-existing stale marker from v0.14.0 must not fool verification after restart.
    mod.record_plugin_loaded(root_plugin, loaded_at=time.time() - 60.0)

    class _HealthHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            body = json.dumps({"status": "ok"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    server = _Server(("127.0.0.1", 0), _HealthHandler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    try:
        fetcher = _stable_fetcher(mod, _valid_plugin_files("0.15.0", "v15-raises-on-import"))
        spawned: list[Path] = []
        mod.start_bridge_update(
            {"channel": "stable", "interrupt": True},
            plugin_dir=root_plugin,
            health_url=f"http://127.0.0.1:{port}/health",
            fetcher=fetcher,
            hermes_finder=lambda: "/usr/bin/hermes",
            detach_checker=lambda: (True, None),
            cgroup_unit_fn=lambda: None,
            worker_spawner=lambda p: (spawned.append(p), os.getpid())[1],
            busy_counter=lambda: (0, 0),
        )

        restart_calls = [0]
        now = [0.0]

        def fake_restart(_bin: str, _interrupt: bool) -> tuple[int, str]:
            restart_calls[0] += 1
            if restart_calls[0] == 1:
                # Gateway boots (`/health` stays 200), but v0.15.0 raises on import -> NO loaded.json!
                return 0, "Restarted."
            # Second restart (after rollback): v0.14.0 loads cleanly and writes loaded.json.
            mod.record_plugin_loaded(root_plugin)
            return 0, "Restarted."

        # Note: `check_health=None` exercises the REAL `_default_check_health` against `/health` + `loaded.json`.
        result = mod.run_worker(
            spawned[0],
            run_restart=fake_restart,
            check_health=None,
            busy_probe=lambda: (0, 0),
            sleep_fn=lambda s: now.__setitem__(0, now[0] + s),
            clock_fn=lambda: now[0],
            health_timeout_secs=1.0,
            health_poll_secs=0.5,
        )
        assert restart_calls[0] == 2
        assert result["status"] == "failed_restored"
        assert "did not report loading" in result["message"].lower()
        assert "v0.14.0" in result["message"]
        assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
    finally:
        server.shutdown()


def test_concurrent_start_during_download_spawns_only_one_worker(tmp_path):
    """A second start request arriving while the first is still downloading returns 200
    `already_in_progress: True` and never runs a second download or spawns a second worker."""
    mod = _load_mod()
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    base_fetcher = _stable_fetcher(mod, _valid_plugin_files("0.15.0", "v15"))

    entered_fetch = threading.Event()
    release_fetch = threading.Event()
    fetch_calls = [0]
    spawn_calls = [0]

    def slow_fetcher(url: str, max_bytes: int) -> bytes:
        if url.endswith("/releases/latest"):
            fetch_calls[0] += 1
            entered_fetch.set()
            assert release_fetch.wait(timeout=5.0)
        return base_fetcher(url, max_bytes)

    first_result: list[tuple[int, dict]] = []
    first_error: list[BaseException] = []

    def run_first():
        try:
            first_result.append(
                mod.start_bridge_update(
                    {"channel": "stable"},
                    plugin_dir=root_plugin,
                    fetcher=slow_fetcher,
                    hermes_finder=lambda: "/usr/bin/hermes",
                    detach_checker=lambda: (True, None),
                    cgroup_unit_fn=lambda: None,
                    worker_spawner=lambda _p: (spawn_calls.__setitem__(0, spawn_calls[0] + 1), os.getpid())[1],
                    busy_counter=lambda: (0, 0),
                )
            )
        except BaseException as exc:  # pragma: no cover
            first_error.append(exc)

    t1 = threading.Thread(target=run_first)
    t1.start()
    assert entered_fetch.wait(timeout=5.0)

    # Second concurrent start arrives while first is blocked inside download.
    status2, resp2 = mod.start_bridge_update(
        {"channel": "stable"},
        plugin_dir=root_plugin,
        fetcher=slow_fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        detach_checker=lambda: (True, None),
        cgroup_unit_fn=lambda: None,
        worker_spawner=lambda _p: (spawn_calls.__setitem__(0, spawn_calls[0] + 1), os.getpid())[1],
        busy_counter=lambda: (0, 0),
    )
    assert status2 == 200
    assert resp2["already_in_progress"] is True
    assert resp2["update"]["status"] == "downloading"

    release_fetch.set()
    t1.join(timeout=5.0)
    assert not first_error
    assert len(first_result) == 1
    assert first_result[0][0] == 202
    assert fetch_calls[0] == 1
    assert spawn_calls[0] == 1


def test_systemd_and_windows_job_detach_guards(tmp_path):
    """Under systemd, the worker is launched in a transient `systemd-run --scope` unit;
    when detachment is impossible (missing systemd-run or kill-on-close Windows job), start refuses cleanly."""
    mod = _load_mod()
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    state_path = root_plugin / ".iris-update" / "state.json"
    script_path = Path(__file__).resolve().parents[1] / "bridge_update.py"

    # Detect user and system systemd service scopes from cgroup text.
    assert mod._linux_systemd_service_scope("0::/user.slice/user-1000.slice/user@1000.service/app.slice/hermes-gateway.service\n") == "user"
    assert mod._linux_systemd_service_scope("0::/system.slice/hermes-gateway.service\n") == "system"
    assert mod._linux_systemd_service_scope("0::/user.slice/user-1000.slice/session-1.scope\n") is None

    # User systemd service -> wraps worker command in a transient SERVICE (`systemd-run --user --collect`, NOT `--scope`).
    cmd = mod._build_detached_worker_command(
        state_path,
        script_path,
        systemd_scope_fn=lambda: "user",
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
    )
    assert cmd[:3] == ["/usr/bin/systemd-run", "--user", "--collect"]
    assert "--scope" not in cmd
    assert "--worker" in cmd

    # Missing `systemd-run` inside a systemd service -> refuses cleanly before touching files.
    can_detach, reason = mod._detach_capability(
        systemd_scope_fn=lambda: "user",
        systemd_run_finder=lambda: None,
        windows_blocked_fn=lambda: False,
    )
    assert not can_detach
    assert reason and "systemd-run" in reason

    with pytest.raises(mod.UpdateError) as exc:
        mod.start_bridge_update(
            {"channel": "stable"},
            plugin_dir=root_plugin,
            hermes_finder=lambda: "/usr/bin/hermes",
            detach_checker=lambda: (can_detach, reason),
            cgroup_unit_fn=lambda: None,
        )
    assert exc.value.code == "cannot_restart"
    assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")

    # Windows kill-on-close job blocking breakaway -> refuses cleanly.
    win_ok, win_reason = mod._detach_capability(
        systemd_scope_fn=lambda: None,
        windows_blocked_fn=lambda: True,
    )
    assert not win_ok
    assert win_reason and "Windows service job" in win_reason


def test_startup_reconciliation_restores_or_marks_honestly(tmp_path):
    """When a detached worker dies unexpectedly:
    - if the new plugin actually loaded, mark `updated`;
    - if files were swapped and backups exist, ACTUALLY restore backups before marking `failed_restored`;
    - if files were swapped and backups are missing, mark `failed` honestly (never `failed_restored`)."""
    mod = _load_mod()
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    state_path = mod._state_file(root_plugin)

    # Case A: Dead worker + swapped files + backup present -> ACTUALLY restores backup files.
    mod.backup_plugin_dir(root_plugin)
    (root_plugin / "__init__.py").write_text("MARKER = 'v15-half-written'\n", encoding="utf-8")
    mod._write_json_atomic(
        state_path,
        {
            "job_id": "job-a",
            "status": "restarting",
            "channel": "stable",
            "from_version": "0.14.0",
            "to_version": "0.15.0",
            "to_fingerprint": "f" * 64,
            "root_plugin_dir": str(root_plugin),
            "targets": [str(root_plugin)],
            "swapped": True,
            "started_at": time.time() - 30.0,
            "worker_pid": 999999,
        },
    )
    reconciled_a = mod.reconcile_interrupted_update(
        root_plugin, loaded_version="0.14.0", loaded_fingerprint="0" * 64, force_dead_worker=True
    )
    assert reconciled_a is not None and reconciled_a["status"] == "failed_restored"
    assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")

    # Case B: Dead worker + swapped files + NO backup -> marks `failed`, never falsely `failed_restored`.
    (root_plugin / "__init__.py").write_text("MARKER = 'v15-unbacked'\n", encoding="utf-8")
    mod._write_json_atomic(
        state_path,
        {
            "job_id": "job-b",
            "status": "verifying",
            "channel": "stable",
            "from_version": "0.14.0",
            "to_version": "0.15.0",
            "to_fingerprint": "f" * 64,
            "root_plugin_dir": str(root_plugin),
            "targets": [str(root_plugin)],
            "swapped": True,
            "started_at": time.time() - 30.0,
            "worker_pid": 999999,
        },
    )
    reconciled_b = mod.reconcile_interrupted_update(
        root_plugin, loaded_version="0.14.0", loaded_fingerprint="0" * 64, force_dead_worker=True
    )
    assert reconciled_b is not None and reconciled_b["status"] == "failed"

    # Case C: Dead worker + new plugin actually loaded -> marks `updated` and cleans up.
    mod._write_json_atomic(
        state_path,
        {
            "job_id": "job-c",
            "status": "verifying",
            "channel": "stable",
            "from_version": "0.14.0",
            "to_version": "0.15.0",
            "to_fingerprint": "e" * 64,
            "root_plugin_dir": str(root_plugin),
            "targets": [str(root_plugin)],
            "swapped": True,
            "started_at": time.time() - 30.0,
            "worker_pid": 999999,
        },
    )
    reconciled_c = mod.reconcile_interrupted_update(
        root_plugin, loaded_version="0.15.0", loaded_fingerprint="e" * 64, force_dead_worker=True
    )
    assert reconciled_c is not None and reconciled_c["status"] == "updated"


def test_count_active_background_tasks_resolves_registry_dicts_and_ignores_exited(tmp_path, monkeypatch):
    """Exercise the real `count_active_background_tasks()` against a ProcessRegistry stand-in
    shaped like Hermes's registry (`list_sessions()` returns summary dicts, `get(id)` returns
    process objects with `exited`). Recently finished tasks MUST NOT be counted as running."""
    mod = _load_mod()
    bp = mod._load_sibling_module("background_processes")
    assert bp is not None

    def _make_proc(proc_id: str, *, exited: bool, exit_code=None, completion_reason="exited", pid: int = 4100):
        return SimpleNamespace(
            id=proc_id,
            command="pnpm run dev",
            exited=exited,
            exit_code=exit_code,
            completion_reason=completion_reason,
            pid=pid,
        )

    class _HermesLikeRegistry:
        def __init__(self, procs):
            self._procs = {p.id: p for p in procs}

        def list_sessions(self):
            # Matches Hermes's ProcessRegistry.list_sessions() & test_background_processes.FakeRegistry.
            return [{"session_id": pid, "command": p.command} for pid, p in self._procs.items()]

        def get(self, proc_id):
            return self._procs.get(proc_id)

    # 1 running + 1 exited + 1 killed -> only 1 active.
    reg_mixed = _HermesLikeRegistry(
        [
            _make_proc("proc-run", exited=False),
            _make_proc("proc-done", exited=True, exit_code=0),
            _make_proc("proc-kill", exited=True, exit_code=-15, completion_reason="killed"),
        ]
    )
    monkeypatch.setattr(bp, "load_registry", lambda: reg_mixed)
    assert mod.count_active_background_tasks() == 1

    # Paused (not exited) + exited -> 1 active.
    paused_proc = _make_proc("proc-paused", exited=False, pid=5200)
    bp._paused["proc-paused"] = 5200
    try:
        reg_paused = _HermesLikeRegistry(
            [
                paused_proc,
                _make_proc("proc-done-2", exited=True, exit_code=0),
            ]
        )
        monkeypatch.setattr(bp, "load_registry", lambda: reg_paused)
        assert mod.count_active_background_tasks() == 1
    finally:
        bp._paused.pop("proc-paused", None)

    # Only finished/killed tasks (kept in Hermes's registry for ~30 min) -> 0 active!
    reg_idle = _HermesLikeRegistry(
        [
            _make_proc("proc-done-a", exited=True, exit_code=0),
            _make_proc("proc-kill-b", exited=True, exit_code=-9, completion_reason="killed"),
        ]
    )
    monkeypatch.setattr(bp, "load_registry", lambda: reg_idle)
    assert mod.count_active_background_tasks() == 0

    # End-to-end check: `start_bridge_update` with the REAL counter (no busy_counter injection)
    # on a gateway with only finished tasks does NOT get stuck in `waiting_for_idle`.
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    fetcher = _stable_fetcher(mod, _valid_plugin_files("0.15.0", "v15"))
    status, resp = mod.start_bridge_update(
        {"channel": "stable", "interrupt": False},
        plugin_dir=root_plugin,
        fetcher=fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        detach_checker=lambda: (True, None),
        cgroup_unit_fn=lambda: None,
        worker_spawner=lambda _p: os.getpid(),
    )
    assert status == 202
    assert resp["update"]["status"] == "queued"
    assert resp["update"]["background_tasks"] is None


def test_busy_monitor_survives_restarting_status_and_refusal_waits_without_reswapping(tmp_path, monkeypatch):
    """(1) `_start_busy_monitor` keeps refreshing `busy.json` across `restarting` and stops only
    on a terminal status; (2) after a Hermes live-session refusal, `run_worker` does NOT re-swap
    files into the live plugin directory on subsequent refusal retries and still honors background
    tasks that start while waiting."""
    mod = _load_mod()
    _, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    state_path = mod._state_file(root_plugin)

    # Part 1: Busy monitor stays alive while status is `restarting` -> `waiting_for_idle`, then exits on `updated`.
    bg_live = [0]
    monkeypatch.setattr(mod, "count_running_api_sessions", lambda: 0)
    monkeypatch.setattr(mod, "count_active_background_tasks", lambda: bg_live[0])

    mod._write_json_atomic(
        state_path,
        {"job_id": "job-mon", "status": "restarting", "updated_at": int(time.time())},
    )
    monitor = mod._start_busy_monitor(root_plugin, job_id="job-mon", interval_secs=0.04)
    try:
        time.sleep(0.12)
        assert monitor.is_alive(), "busy monitor must not exit while status is restarting"

        # A background task starts after restart was refused -> monitor still writes it to busy.json.
        bg_live[0] = 1
        mod._write_json_atomic(
            state_path,
            {"job_id": "job-mon", "status": "waiting_for_idle", "updated_at": int(time.time())},
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if mod._read_busy_snapshot(root_plugin) == (0, 1):
                break
            time.sleep(0.03)
        assert mod._read_busy_snapshot(root_plugin) == (0, 1)

        # Terminal status stops the monitor cleanly.
        mod._write_json_atomic(
            state_path,
            {"job_id": "job-mon", "status": "updated", "updated_at": int(time.time())},
        )
        monitor.join(timeout=2.0)
        assert not monitor.is_alive()
    finally:
        mod._write_json_atomic(state_path, {"job_id": "other", "status": "idle"})
        monitor.join(timeout=1.0)

    # Part 2: Worker refused by a live cron/delegation does NOT re-swap files on subsequent retries,
    # and pauses probing while a background task runs.
    state_path.unlink()
    fetcher = _stable_fetcher(mod, _valid_plugin_files("0.15.0", "v15"))
    spawned: list[Path] = []
    mod.start_bridge_update(
        {"channel": "stable", "interrupt": False},
        plugin_dir=root_plugin,
        fetcher=fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        detach_checker=lambda: (True, None),
        cgroup_unit_fn=lambda: None,
        worker_spawner=lambda p: (spawned.append(p), os.getpid())[1],
        busy_counter=lambda: (0, 0),
    )

    swap_count = [0]
    orig_apply = mod.apply_staged_to_target

    def counting_apply(staging, target):
        swap_count[0] += 1
        return orig_apply(staging, target)

    monkeypatch.setattr(mod, "apply_staged_to_target", counting_apply)

    restart_attempt = [0]
    bg_during_wait = [0]
    now = [0.0]

    def fake_restart(_bin: str, _interrupt: bool) -> tuple[int, str]:
        restart_attempt[0] += 1
        # Must NEVER restart while a background task is active.
        assert bg_during_wait[0] == 0
        if restart_attempt[0] == 1:
            # First attempt (initial swap): Hermes refuses for a cron job -> worker restores v14.
            return 1, "Refusing to restart the gateway: 1 live session(s) would be interrupted."
        if restart_attempt[0] == 2:
            # Second attempt (post-refusal probe): live files MUST still be v14 (no re-swap!).
            assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
            assert swap_count[0] == 1
            return 1, "Refusing to restart the gateway: 1 live session(s) would be interrupted."
        if restart_attempt[0] == 3:
            # Third attempt (probe succeeds — cron finished): still v14 before final swap!
            assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
            assert swap_count[0] == 1
            return 0, "Restarted."
        # Fourth attempt: v15 has now been swapped in once for the final load restart.
        assert "MARKER = 'v15'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
        assert swap_count[0] == 2
        return 0, "Restarted."

    sleep_ticks = [0]

    def fake_sleep(secs: float) -> None:
        now[0] += secs
        if now[0] >= (sleep_ticks[0] + 1) * 1.0:
            sleep_ticks[0] += 1
            # Simulate a background task starting during tick 2, then finishing by tick 3.
            bg_during_wait[0] = 1 if sleep_ticks[0] == 2 else 0

    result = mod.run_worker(
        spawned[0],
        run_restart=fake_restart,
        check_health=lambda *_a: (True, None),
        busy_probe=lambda: (0, bg_during_wait[0]),
        sleep_fn=fake_sleep,
        clock_fn=lambda: now[0],
        idle_retry_secs=1.0,
    )
    assert result["status"] == "updated"
    assert restart_attempt[0] == 4
    assert swap_count[0] == 2  # initial attempt + single final swap after idle; ZERO swaps during refusal wait!
    assert "MARKER = 'v15'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# Case 1 & Case 2: custom systemd system/user services, strict ownership,
# PID identity checks, >30 min waits, cancellation, and start-limit rollback
# ---------------------------------------------------------------------------


RECORDED_CASE1_CGROUP = "0::/system.slice/demo-hermes-gateway.service\n"
RECORDED_CASE1_SYSTEMCTL_SHOW = (
    "Id=demo-hermes-gateway.service\n"
    "LoadState=loaded\n"
    "ActiveState=active\n"
    "SubState=running\n"
    "Result=success\n"
    "MainPID=41234\n"
    "Restart=always\n"
    "RestartPreventExitStatus=78\n"
    "RestartForceExitStatus=\n"
    "SuccessExitStatus=\n"
    "NRestarts=0\n"
    "StartLimitBurst=5\n"
    "FragmentPath=/etc/systemd/system/demo-hermes-gateway.service\n"
)

RECORDED_CASE2_ROOT_CGROUP = (
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/custom-root-gw.service\n"
)
RECORDED_CASE2_PROFILE_CGROUP = (
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/custom-profile-gw.service\n"
)
RECORDED_CASE2_PROFILE_SYSTEMCTL_SHOW = (
    "Id=custom-profile-gw.service\n"
    "LoadState=loaded\n"
    "ActiveState=active\n"
    "SubState=running\n"
    "Result=success\n"
    "MainPID=52345\n"
    "Restart=on-failure\n"
    "RestartPreventExitStatus=78\n"
    "RestartForceExitStatus=\n"
    "SuccessExitStatus=\n"
    "NRestarts=0\n"
    "StartLimitBurst=5\n"
    "FragmentPath=/home/demo/.config/systemd/user/custom-profile-gw.service\n"
)


def _fake_proc_stat(pid: int, start_time: int, comm: str = "python3") -> str:
    # /proc/<pid>/stat: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt
    # majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
    fields = ["S"] + ["0"] * 18 + [str(start_time)] + ["0"] * 5
    return f"{pid} ({comm}) " + " ".join(fields) + "\n"


def test_case1_nonroot_system_service_cgroup_and_systemctl_show_updates_cleanly(tmp_path):
    """Case 1: non-root systemd system unit with custom name, Restart=always, KillMode=mixed,
    ExecReload: offers self-update when user manager is running, detaches as a transient user
    service (never `--scope`), never calls `hermes gateway restart`, restarts in-band after
    verifying PID identity, and confirms the new process loaded the updated plugin."""
    mod = _load_mod()
    home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")

    # 1. Recorded cgroup + systemctl show parsing.
    assert mod.parse_systemd_cgroup_unit(RECORDED_CASE1_CGROUP) == ("system", "demo-hermes-gateway.service")
    info_before = mod.parse_systemctl_show_output(
        RECORDED_CASE1_SYSTEMCTL_SHOW,
        unit_name="demo-hermes-gateway.service",
        scope="system",
    )
    assert info_before.main_pid == 41234
    assert mod.unit_restarts_on_exit_75(info_before) is True

    # 2. Capability & restart plan: non-root system service with user manager -> systemd_inband, NOT hermes_cli!
    plan = mod.resolve_restart_plan(
        own_home=home,
        gateway_pid=41234,
        hermes_finder=lambda: "/usr/local/bin/hermes",
        cgroup_unit_fn=lambda: mod.parse_systemd_cgroup_unit(RECORDED_CASE1_CGROUP),
        unit_inspector=lambda u, s: info_before if (u == "demo-hermes-gateway.service" and s == "system") else None,
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        user_manager_checker=lambda: (True, None),
        hermes_unit_recognizer=lambda _u, _s, _h: False,
        euid_fn=lambda: 1000,
    )
    assert plan.can_restart is True
    assert plan.strategy == "systemd_inband"
    assert plan.detach_mode == "systemd_user_service"
    assert plan.unit_name == "demo-hermes-gateway.service"
    assert plan.unit_scope == "system"

    # 3. Detached worker command uses transient user SERVICE (`systemd-run --user --collect`), NOT `--scope`.
    state_path = mod._state_file(root_plugin)
    cmd = mod._build_detached_worker_command(
        state_path,
        Path(__file__).resolve().parents[1] / "bridge_update.py",
        systemd_scope_fn=lambda: "system",
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        euid_fn=lambda: 1000,
        hermes_home=home,
        path_env="/usr/local/bin:/usr/bin",
    )
    assert cmd[:3] == ["/usr/bin/systemd-run", "--user", "--collect"]
    assert "--scope" not in cmd
    assert f"--setenv=HERMES_HOME={home}" in cmd

    # 4. End-to-end start + worker with in-band SIGUSR1 restart (hermes_cli is NEVER invoked).
    v15_files = _valid_plugin_files("0.15.0", "v15-case1")
    fetcher = _stable_fetcher(mod, v15_files)
    spawned: list[Path] = []
    status, resp = mod.start_bridge_update(
        {"channel": "stable", "interrupt": False},
        plugin_dir=root_plugin,
        own_home=home,
        fetcher=fetcher,
        hermes_finder=lambda: None,  # Even without hermes CLI on PATH, Case 1 works in-band!
        cgroup_unit_fn=lambda: ("system", "demo-hermes-gateway.service"),
        unit_inspector=lambda _u, _s: info_before,
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        user_manager_checker=lambda: (True, None),
        hermes_unit_recognizer=lambda _u, _s, _h: False,
        start_time_reader=lambda pid: 987654 if pid == 41234 else None,
        gateway_pid=41234,
        euid_fn=lambda: 1000,
        worker_spawner=lambda p: (spawned.append(p), os.getpid())[1],
        busy_counter=lambda: (1, 0),
    )
    assert status == 202
    assert resp["update"]["status"] == "waiting_for_idle"
    assert resp["update"]["can_cancel"] is True

    # Simulate: busy for 1 tick, then idle -> worker swaps, sends SIGUSR1 to PID 41234,
    # systemd starts replacement PID 49999 which loads v0.15.0 and writes loaded.json.
    unit_state = [info_before]
    signals_sent: list[tuple[int, int]] = []
    busy_ticks = [1, 0]
    tick = [0]
    now = [0.0]

    def fake_busy():
        val = busy_ticks[min(tick[0], len(busy_ticks) - 1)]
        return (val, 0)

    def fake_sleep(secs: float):
        now[0] += secs
        if now[0] >= 1.0:
            tick[0] = 1

    def fake_signal(pid: int, sig: int):
        signals_sent.append((pid, sig))
        # Replacement process starts under the same unit and registers the new plugin.
        unit_state[0] = mod.SystemdUnitInfo(
            unit_name="demo-hermes-gateway.service",
            scope="system",
            main_pid=49999,
            active_state="active",
            sub_state="running",
            load_state="loaded",
            restart_policy="always",
            restart_prevent_exit_status="78",
            restart_force_exit_status="",
            success_exit_status="",
            n_restarts=1,
        )
        # Write fresh loaded.json stamped by the replacement PID 49999.
        marker = mod._loaded_marker_file(root_plugin)
        mod._write_json_atomic(
            marker,
            {
                "version": "0.15.0",
                "fingerprint": mod._BRIDGE_INFO.compute_code_fingerprint(root_plugin),
                "pid": 49999,
                "loaded_at": time.time(),
            },
        )

    def forbidden_hermes_cli(*_args, **_kwargs):
        raise AssertionError("hermes gateway restart must NEVER be called for a custom systemd unit")

    # Pass a fake SIGUSR1 on Windows where signal.SIGUSR1 may not exist.
    had_usr1 = hasattr(mod.signal, "SIGUSR1")
    if not had_usr1:
        mod.signal.SIGUSR1 = 10  # type: ignore[attr-defined]
    try:
        result = mod.run_worker(
            spawned[0],
            run_restart=forbidden_hermes_cli,
            check_health=None,  # Exercises real _default_check_health + unit_inspector + loaded.json!
            busy_probe=fake_busy,
            unit_inspector=lambda _u, _s: unit_state[0],
            start_time_reader=lambda pid: 987654 if pid == 41234 else (999000 if pid == 49999 else None),
            pid_alive_fn=lambda pid: pid in (41234, 49999),
            control_querier=lambda _h, _v, _p: None,
            signal_sender=fake_signal,
            sleep_fn=fake_sleep,
            clock_fn=lambda: now[0],
            idle_retry_secs=1.0,
            health_poll_secs=0.5,
        )
    finally:
        if not had_usr1:
            delattr(mod.signal, "SIGUSR1")

    assert result["status"] == "updated"
    assert len(signals_sent) == 1
    assert signals_sent[0][0] == 41234
    assert "MARKER = 'v15-case1'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")


def test_case1_missing_user_service_manager_refuses_cleanly(tmp_path):
    """When lingering is off / `/run/user/<uid>/bus` is absent, Case 1 refuses cleanly with a clear reason."""
    mod = _load_mod()
    home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    empty_runtime = tmp_path / "no-bus-runtime"
    empty_runtime.mkdir()

    # No bus socket -> systemd_user_bus_env returns None -> user manager unavailable.
    assert mod.systemd_user_bus_env(runtime_dir_override=empty_runtime) is None
    mgr_ok, mgr_reason = mod.systemd_user_manager_available(
        env_provider=lambda: mod.systemd_user_bus_env(runtime_dir_override=empty_runtime),
        use_cache=False,
    )
    assert not mgr_ok
    assert mgr_reason and ("linger" in mgr_reason.lower() or "bus" in mgr_reason.lower())

    info = mod.parse_systemctl_show_output(
        RECORDED_CASE1_SYSTEMCTL_SHOW,
        unit_name="demo-hermes-gateway.service",
        scope="system",
    )
    cap = mod.public_capability_and_state(
        root_plugin,
        own_home=home,
        gateway_pid=41234,
        cgroup_unit_fn=lambda: ("system", "demo-hermes-gateway.service"),
        unit_inspector=lambda _u, _s: info,
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        user_manager_checker=lambda: (mgr_ok, mgr_reason),
        hermes_unit_recognizer=lambda _u, _s, _h: False,
        euid_fn=lambda: 1000,
    )
    assert cap["self_update"] is False
    assert cap["self_update_reason"] == mgr_reason


def test_case2_separate_gateways_under_one_hermes_folder_isolated_and_ambiguous_refused(tmp_path):
    """Case 2: two separate systemd user units under one `.hermes` folder:
    - Gateway A: HERMES_HOME=<home>/.hermes (serves `default` and `served-prof`, NOT `own-gw-prof`)
    - Gateway B: HERMES_HOME=<home>/.hermes/profiles/own-gw-prof (custom user unit, no ExecReload)

    Verifies:
    1. Gateway B NEVER walks up to `<home>/.hermes`, writes ONLY to its own profile folder, and
       keeps its `.iris-update/` state & `loaded.json` inside its own folder.
    2. Gateway A updates ONLY root + `served-prof` and NEVER touches `own-gw-prof`.
    3. When Gateway A cannot confirm which profiles it serves (ambiguous), it refuses and reports manual steps.
    4. When a profile has a separate live gateway PID, Gateway A refuses to touch it even if listed.
    """
    mod = _load_mod()
    root_home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14-root")

    # Profile 1: served by Gateway A.
    served_prof = root_home / "profiles" / "served-prof"
    served_plugin = served_prof / "plugins" / "iris-gateway-bridge"
    served_plugin.mkdir(parents=True)
    for name, data in _valid_plugin_files("0.14.0", "v14-served").items():
        (served_plugin / name).write_bytes(data)

    # Profile 2: has its OWN separate gateway (Gateway B, custom user unit without ExecReload).
    own_gw_prof = root_home / "profiles" / "own-gw-prof"
    own_gw_plugin = own_gw_prof / "plugins" / "iris-gateway-bridge"
    own_gw_plugin.mkdir(parents=True)
    for name, data in _valid_plugin_files("0.14.0", "v14-profile-gw").items():
        (own_gw_plugin / name).write_bytes(data)
    (own_gw_prof / "config.yaml").write_text("gateway:\n  standalone: true\n", encoding="utf-8")

    # 1. Gateway B (HERMES_HOME = own_gw_prof): resolves ONLY its own home & target, never root!
    assert mod.resolve_own_hermes_home(own_gw_plugin, process_home=own_gw_prof) == own_gw_prof
    gw_b_targets = mod.discover_target_plugin_dirs(own_gw_plugin, own_home=own_gw_prof, gateway_pid=52345)
    assert gw_b_targets == [own_gw_plugin]
    assert root_plugin not in gw_b_targets
    assert served_plugin not in gw_b_targets

    # Gateway B's load marker stays strictly inside Gateway B's folder (never clobbers root).
    marker_b = mod.record_plugin_loaded(own_gw_plugin, version="0.14.0", fingerprint="b" * 64)
    assert marker_b is not None and marker_b.parent.parent == own_gw_plugin
    assert not mod._loaded_marker_file(root_plugin).exists()

    # Gateway B's custom user unit (no ExecReload, Restart=on-failure) is self-updatable via systemd_inband.
    assert mod.parse_systemd_cgroup_unit(RECORDED_CASE2_PROFILE_CGROUP) == ("user", "custom-profile-gw.service")
    prof_unit_info = mod.parse_systemctl_show_output(
        RECORDED_CASE2_PROFILE_SYSTEMCTL_SHOW,
        unit_name="custom-profile-gw.service",
        scope="user",
    )
    gw_b_plan = mod.resolve_restart_plan(
        own_home=own_gw_prof,
        gateway_pid=52345,
        hermes_finder=lambda: "/usr/bin/hermes",
        cgroup_unit_fn=lambda: mod.parse_systemd_cgroup_unit(RECORDED_CASE2_PROFILE_CGROUP),
        unit_inspector=lambda _u, _s: prof_unit_info,
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        user_manager_checker=lambda: (True, None),
        hermes_unit_recognizer=lambda _u, _s, _h: False,
        euid_fn=lambda: 1000,
    )
    assert gw_b_plan.can_restart is True
    assert gw_b_plan.strategy == "systemd_inband"
    assert gw_b_plan.unit_name == "custom-profile-gw.service"

    # 2. Gateway A (HERMES_HOME = root_home, serves `served-prof` only via gateway_state.json):
    #    updates root + served-prof, leaves own-gw-prof untouched!
    (root_home / "gateway_state.json").write_text(
        json.dumps({"pid": 11111, "served_profiles": ["default", "served-prof"]}),
        encoding="utf-8",
    )
    gw_a_targets = mod.discover_target_plugin_dirs(root_plugin, own_home=root_home, gateway_pid=11111)
    assert gw_a_targets == [root_plugin, served_plugin]
    assert own_gw_plugin not in gw_a_targets

    # Standalone Gateway A (served_profiles=[]): updates ONLY root, neither profile!
    (root_home / "gateway_state.json").write_text(
        json.dumps({"pid": 11111, "served_profiles": []}),
        encoding="utf-8",
    )
    gw_a_standalone = mod.discover_target_plugin_dirs(root_plugin, own_home=root_home, gateway_pid=11111)
    assert gw_a_standalone == [root_plugin]

    # 3. Ambiguous Gateway A (no gateway_state.json / runner / identify for PID 22222): refuses!
    cap_ambig = mod.public_capability_and_state(
        root_plugin,
        own_home=root_home,
        gateway_pid=22222,
        hermes_finder=lambda: "/usr/bin/hermes",
        cgroup_unit_fn=lambda: None,
    )
    assert cap_ambig["self_update"] is False
    assert "cannot confirm which profiles it serves" in (cap_ambig.get("self_update_reason") or "").lower()

    # 4. Contradictory ownership (profile marked standalone or running another PID is listed in served_profiles): refuses!
    with pytest.raises(mod.UpdateError) as exc:
        mod.discover_target_plugin_dirs(
            root_plugin,
            own_home=root_home,
            served_profiles=["default", "own-gw-prof"],
            gateway_pid=11111,
        )
    assert exc.value.code == "ambiguous_targets"

    # 5. Profile plugin dir with NO process_home while root plugin dir exists -> refuses rather than walking up!
    with pytest.raises(mod.UpdateError) as exc_walk:
        mod.resolve_own_hermes_home(own_gw_plugin, process_home=None)
    assert exc_walk.value.code == "ambiguous_targets"


def test_changed_process_id_refuses_to_signal(tmp_path):
    """Before sending any signal, the worker verifies kernel starttime and systemd MainPID.
    If either changed (PID reuse or external restart), NO signal is sent and files stay untouched."""
    mod = _load_mod()
    home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")

    # Verify /proc/<pid>/stat starttime parser handles spaces and parentheses in comm.
    assert mod.read_process_start_time(41234, proc_stat_reader=lambda _p: _fake_proc_stat(41234, 777888, "py (gw)")) == 777888

    info_orig = mod.parse_systemctl_show_output(
        RECORDED_CASE1_SYSTEMCTL_SHOW,
        unit_name="demo-hermes-gateway.service",
        scope="system",
    )
    fetcher = _stable_fetcher(mod, _valid_plugin_files("0.15.0", "v15"))
    spawned: list[Path] = []
    mod.start_bridge_update(
        {"channel": "stable", "interrupt": True},
        plugin_dir=root_plugin,
        own_home=home,
        fetcher=fetcher,
        cgroup_unit_fn=lambda: ("system", "demo-hermes-gateway.service"),
        unit_inspector=lambda _u, _s: info_orig,
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        user_manager_checker=lambda: (True, None),
        hermes_unit_recognizer=lambda _u, _s, _h: False,
        start_time_reader=lambda _p: 111222,
        gateway_pid=41234,
        euid_fn=lambda: 1000,
        worker_spawner=lambda p: (spawned.append(p), os.getpid())[1],
        busy_counter=lambda: (0, 0),
    )

    signals_sent: list[tuple[int, int]] = []

    # Case A: Same PID 41234, but kernel starttime changed (PID was reused by another process!).
    res_reuse = mod.run_worker(
        spawned[0],
        unit_inspector=lambda _u, _s: info_orig,
        start_time_reader=lambda _p: 999999,  # Different from recorded 111222!
        pid_alive_fn=lambda _p: True,
        control_querier=lambda _h, _v, _p: None,
        signal_sender=lambda pid, sig: signals_sent.append((pid, sig)),
    )
    assert signals_sent == []
    assert res_reuse["status"] == "failed_restored"
    assert "start time changed" in res_reuse["message"].lower()
    assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")

    # Case B: Unit MainPID changed externally to a new PID (e.g., admin restarted unit).
    mod._state_file(root_plugin).unlink()
    spawned.clear()
    mod.start_bridge_update(
        {"channel": "stable", "interrupt": True},
        plugin_dir=root_plugin,
        own_home=home,
        fetcher=fetcher,
        cgroup_unit_fn=lambda: ("system", "demo-hermes-gateway.service"),
        unit_inspector=lambda _u, _s: info_orig,
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        user_manager_checker=lambda: (True, None),
        hermes_unit_recognizer=lambda _u, _s, _h: False,
        start_time_reader=lambda _p: 111222,
        gateway_pid=41234,
        euid_fn=lambda: 1000,
        worker_spawner=lambda p: (spawned.append(p), os.getpid())[1],
        busy_counter=lambda: (0, 0),
    )
    info_moved = mod.SystemdUnitInfo(
        unit_name="demo-hermes-gateway.service",
        scope="system",
        main_pid=55555,
        active_state="active",
        sub_state="running",
        load_state="loaded",
        restart_policy="always",
        restart_prevent_exit_status="78",
        restart_force_exit_status="",
        success_exit_status="",
        n_restarts=1,
    )
    res_moved = mod.run_worker(
        spawned[0],
        unit_inspector=lambda _u, _s: info_moved,
        start_time_reader=lambda _p: 111222,
        pid_alive_fn=lambda _p: True,
        control_querier=lambda _h, _v, _p: None,
        signal_sender=lambda pid, sig: signals_sent.append((pid, sig)),
    )
    assert signals_sent == []
    assert res_moved["status"] == "failed_restored"
    assert "mainpid changed" in res_moved["message"].lower()
    assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")


def test_unit_restart_policy_and_main_pid_guards():
    """Verify systemd Restart= / exit-75 policy, MainPID matching, and canonical Hermes recognition."""
    mod = _load_mod()

    def _info(**kw):
        defaults = dict(
            unit_name="custom-gw.service",
            scope="user",
            main_pid=1000,
            active_state="active",
            sub_state="running",
            load_state="loaded",
            restart_policy="always",
            restart_prevent_exit_status="78",
            restart_force_exit_status="",
            success_exit_status="",
        )
        defaults.update(kw)
        return mod.SystemdUnitInfo(**defaults)

    assert mod.unit_restarts_on_exit_75(_info(restart_policy="always")) is True
    assert mod.unit_restarts_on_exit_75(_info(restart_policy="on-failure")) is True
    assert mod.unit_restarts_on_exit_75(_info(restart_policy="no")) is False
    assert mod.unit_restarts_on_exit_75(_info(restart_policy="on-abnormal")) is False
    assert mod.unit_restarts_on_exit_75(_info(restart_policy="always", restart_prevent_exit_status="75 78")) is False
    assert mod.unit_restarts_on_exit_75(_info(restart_policy="on-failure", success_exit_status="75")) is False
    assert mod.unit_restarts_on_exit_75(_info(restart_policy="no", restart_force_exit_status="75")) is True

    # MainPID mismatch -> refused cleanly.
    plan_wrong_pid = mod.resolve_restart_plan(
        gateway_pid=1000,
        cgroup_unit_fn=lambda: ("user", "custom-gw.service"),
        unit_inspector=lambda _u, _s: _info(main_pid=9999),
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        user_manager_checker=lambda: (True, None),
        hermes_unit_recognizer=lambda _u, _s, _h: False,
    )
    assert plan_wrong_pid.can_restart is False
    assert "MainPID" in (plan_wrong_pid.reason or "")

    # Restart=no -> refused cleanly.
    plan_no_restart = mod.resolve_restart_plan(
        gateway_pid=1000,
        cgroup_unit_fn=lambda: ("user", "custom-gw.service"),
        unit_inspector=lambda _u, _s: _info(restart_policy="no"),
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        user_manager_checker=lambda: (True, None),
        hermes_unit_recognizer=lambda _u, _s, _h: False,
    )
    assert plan_no_restart.can_restart is False
    assert "exit code 75" in (plan_no_restart.reason or "")

    # Canonical Hermes user unit keeps `hermes_cli`.
    plan_canonical = mod.resolve_restart_plan(
        gateway_pid=1000,
        hermes_finder=lambda: "/usr/bin/hermes",
        cgroup_unit_fn=lambda: ("user", "hermes-gateway.service"),
        unit_inspector=lambda _u, _s: _info(unit_name="hermes-gateway.service"),
        systemd_run_finder=lambda: "/usr/bin/systemd-run",
        user_manager_checker=lambda: (True, None),
        hermes_unit_recognizer=lambda _u, _s, _h: True,
        euid_fn=lambda: 1000,
    )
    assert plan_canonical.can_restart is True
    assert plan_canonical.strategy == "hermes_cli"

    # cgroup ending at user@1000.service/session-2.scope is NOT a gateway service unit.
    assert mod.parse_systemd_cgroup_unit("0::/user.slice/user-1000.slice/user@1000.service/session-2.scope\n") is None


def test_wait_longer_than_30_minutes_still_updates_and_cancels_cleanly(tmp_path):
    """A gateway that stays busy for hours (well past the old 30-minute cap, up to >= 24h)
    keeps waiting visibly and still updates when idle; cancelling before swap cleans up cleanly."""
    mod = _load_mod()
    assert mod.IDLE_WAIT_MAX_SECS >= 24 * 60 * 60.0

    # Part 1: Busy for 4 hours (14,400s — 8x the old 30-minute cap), then goes idle -> still updates!
    home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14")
    fetcher = _stable_fetcher(mod, _valid_plugin_files("0.15.0", "v15-after-4h"))
    spawned: list[Path] = []
    mod.start_bridge_update(
        {"channel": "stable", "interrupt": False},
        plugin_dir=root_plugin,
        own_home=home,
        fetcher=fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        detach_checker=lambda: (True, None),
        cgroup_unit_fn=lambda: None,
        worker_spawner=lambda p: (spawned.append(p), os.getpid())[1],
        busy_counter=lambda: (1, 0),
    )

    now = [0.0]
    restarts: list[bool] = []

    def busy_for_4h():
        # Busy for 4 hours (14,400s), idle after that.
        return (1, 0) if now[0] < 4 * 3600.0 else (0, 0)

    def fast_forward_sleep(_secs: float):
        # Advance 10 minutes per waiting tick so 4 hours finishes in milliseconds in tests.
        now[0] += 600.0
        if now[0] < 4 * 3600.0:
            st = mod.read_update_state(root_plugin, own_home=home)
            assert st is not None and st["status"] == "waiting_for_idle"
            assert "MARKER = 'v14'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")

    result = mod.run_worker(
        spawned[0],
        run_restart=lambda _b, intr: (restarts.append(intr), (0, "ok"))[1],
        check_health=lambda *_a: (True, None),
        busy_probe=busy_for_4h,
        sleep_fn=fast_forward_sleep,
        clock_fn=lambda: now[0],
        idle_retry_secs=0.25,
    )
    assert result["status"] == "updated"
    assert restarts == [False]
    assert now[0] >= 4 * 3600.0
    assert "MARKER = 'v15-after-4h'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")

    # Part 2: Cancelling a waiting update stops cleanly, leaves previous copy intact, and enforces HTTP auth.
    home2, plugin2 = _seed_hermes_home(tmp_path / "cancel-case", version="0.14.0", marker="v14-kept")
    spawned2: list[Path] = []
    status2, resp2 = mod.start_bridge_update(
        {"channel": "stable", "interrupt": False},
        plugin_dir=plugin2,
        own_home=home2,
        fetcher=fetcher,
        hermes_finder=lambda: "/usr/bin/hermes",
        detach_checker=lambda: (True, None),
        cgroup_unit_fn=lambda: None,
        worker_spawner=lambda p: (spawned2.append(p), os.getpid())[1],
        busy_counter=lambda: (2, 0),
    )
    assert status2 == 202
    assert resp2["update"]["can_cancel"] is True

    # HTTP cancel route enforces gateway auth & fails closed.
    class _Req:
        async def json(self):
            return {}

    denied = {"status": 401}
    assert asyncio.run(mod.handle_update_cancel(SimpleNamespace(_check_auth=lambda _r: denied), _Req())) == denied
    res_no_auth = asyncio.run(mod.handle_update_cancel(SimpleNamespace(_check_auth=None), _Req()))
    assert (res_no_auth["status"] if isinstance(res_no_auth, dict) else res_no_auth.status) == 503

    cancel_clock = [0.0]
    cancel_triggered = [False]

    def sleep_then_cancel(secs: float):
        cancel_clock[0] += secs
        if not cancel_triggered[0]:
            cancel_triggered[0] = True
            cancel_res = mod.cancel_bridge_update({}, plugin_dir=plugin2, own_home=home2)
            assert cancel_res["update"]["status"] == "waiting_for_idle"

    def must_not_restart(*_a, **_kw):
        raise AssertionError("Cancelled update must never restart the gateway")

    res_cancelled = mod.run_worker(
        spawned2[0],
        run_restart=must_not_restart,
        check_health=lambda *_a: (True, None),
        busy_probe=lambda: (2, 0),
        sleep_fn=sleep_then_cancel,
        clock_fn=lambda: cancel_clock[0],
        idle_retry_secs=0.5,
    )
    assert res_cancelled["status"] == "cancelled"
    assert "MARKER = 'v14-kept'" in (plugin2 / "__init__.py").read_text(encoding="utf-8")
    assert not (mod._state_dir(plugin2) / mod.STAGING_DIR_NAME).exists()
    assert not (mod._state_dir(plugin2) / mod.BACKUP_DIR_NAME).exists()


def test_inband_rollback_respects_start_limit_budget(tmp_path):
    """A failing plugin must never burn systemd's StartLimitBurst:
    - Scenario A (plugin fails to import; gateway stays up without loaded.json): 1 update restart + 1 rollback restart.
    - Scenario B (plugin crashes gateway on boot; unit enters auto-restart): 1 update restart, files restored
      immediately while systemd is in auto-restart, 0 extra signals sent!"""
    mod = _load_mod()
    info_orig = mod.parse_systemctl_show_output(
        RECORDED_CASE1_SYSTEMCTL_SHOW,
        unit_name="demo-hermes-gateway.service",
        scope="system",
    )
    fetcher = _stable_fetcher(mod, _valid_plugin_files("0.15.0", "v15-broken"))

    had_usr1 = hasattr(mod.signal, "SIGUSR1")
    if not had_usr1:
        mod.signal.SIGUSR1 = 10  # type: ignore[attr-defined]
    try:
        # Scenario A: new gateway comes up on PID 60001 without writing loaded.json -> 1 rollback restart -> PID 60002 loads v14.
        home_a, plugin_a = _seed_hermes_home(tmp_path / "rb-import", version="0.14.0", marker="v14-good")
        spawned_a: list[Path] = []
        mod.start_bridge_update(
            {"channel": "stable", "interrupt": True},
            plugin_dir=plugin_a,
            own_home=home_a,
            fetcher=fetcher,
            cgroup_unit_fn=lambda: ("system", "demo-hermes-gateway.service"),
            unit_inspector=lambda _u, _s: info_orig,
            systemd_run_finder=lambda: "/usr/bin/systemd-run",
            user_manager_checker=lambda: (True, None),
            hermes_unit_recognizer=lambda _u, _s, _h: False,
            start_time_reader=lambda pid: 1001 if pid == 41234 else None,
            gateway_pid=41234,
            euid_fn=lambda: 1000,
            worker_spawner=lambda p: (spawned_a.append(p), os.getpid())[1],
            busy_counter=lambda: (0, 0),
        )

        unit_a = [info_orig]
        signals_a: list[int] = []
        now_a = [0.0]

        def signal_a(pid: int, _sig: int):
            signals_a.append(pid)
            if pid == 41234:
                # Restart #1 (update): PID 60001 starts up, but broken plugin writes NO loaded.json!
                unit_a[0] = mod.SystemdUnitInfo(
                    unit_name="demo-hermes-gateway.service",
                    scope="system",
                    main_pid=60001,
                    active_state="active",
                    sub_state="running",
                    load_state="loaded",
                    restart_policy="always",
                    restart_prevent_exit_status="78",
                    restart_force_exit_status="",
                    success_exit_status="",
                    n_restarts=1,
                )
            elif pid == 60001:
                # Restart #2 (rollback): old files already restored on disk; PID 60002 loads v0.14.0 cleanly!
                assert "MARKER = 'v14-good'" in (plugin_a / "__init__.py").read_text(encoding="utf-8")
                unit_a[0] = mod.SystemdUnitInfo(
                    unit_name="demo-hermes-gateway.service",
                    scope="system",
                    main_pid=60002,
                    active_state="active",
                    sub_state="running",
                    load_state="loaded",
                    restart_policy="always",
                    restart_prevent_exit_status="78",
                    restart_force_exit_status="",
                    success_exit_status="",
                    n_restarts=2,
                )
                mod._write_json_atomic(
                    mod._loaded_marker_file(plugin_a),
                    {"version": "0.14.0", "fingerprint": "old", "pid": 60002, "loaded_at": time.time()},
                )

        res_a = mod.run_worker(
            spawned_a[0],
            check_health=None,
            unit_inspector=lambda _u, _s: unit_a[0],
            start_time_reader=lambda pid: {41234: 1001, 60001: 2002, 60002: 3003}.get(pid),
            pid_alive_fn=lambda pid: pid in (41234, 60001, 60002),
            control_querier=lambda _h, _v, _p: None,
            signal_sender=signal_a,
            sleep_fn=lambda s: now_a.__setitem__(0, now_a[0] + s),
            clock_fn=lambda: now_a[0],
            health_timeout_secs=30.0,
            plugin_load_grace_secs=2.0,
            health_poll_secs=1.0,
        )
        assert signals_a == [41234, 60001]  # Exactly 1 update restart + 1 rollback restart!
        assert res_a["status"] == "failed_restored"
        assert "running again" in res_a["message"].lower()
        assert "MARKER = 'v14-good'" in (plugin_a / "__init__.py").read_text(encoding="utf-8")

        # Scenario B: new gateway crashes immediately -> systemd enters activating/auto-restart.
        # Worker restores files immediately and sends ZERO extra signals so systemd's auto-restart loads v14!
        home_b, plugin_b = _seed_hermes_home(tmp_path / "rb-crash", version="0.14.0", marker="v14-crash-safe")
        spawned_b: list[Path] = []
        mod.start_bridge_update(
            {"channel": "stable", "interrupt": True},
            plugin_dir=plugin_b,
            own_home=home_b,
            fetcher=fetcher,
            cgroup_unit_fn=lambda: ("system", "demo-hermes-gateway.service"),
            unit_inspector=lambda _u, _s: info_orig,
            systemd_run_finder=lambda: "/usr/bin/systemd-run",
            user_manager_checker=lambda: (True, None),
            hermes_unit_recognizer=lambda _u, _s, _h: False,
            start_time_reader=lambda pid: 1001 if pid == 41234 else None,
            gateway_pid=41234,
            euid_fn=lambda: 1000,
            worker_spawner=lambda p: (spawned_b.append(p), os.getpid())[1],
            busy_counter=lambda: (0, 0),
        )

        signals_b: list[int] = []
        now_b = [0.0]
        polls_b = [0]

        def inspector_b(_u: str, _s: str):
            polls_b[0] += 1
            if not signals_b:
                return info_orig
            # Poll 1 after signal: PID 70001 briefly appeared.
            if polls_b[0] <= 5:
                return mod.SystemdUnitInfo(
                    unit_name="demo-hermes-gateway.service",
                    scope="system",
                    main_pid=70001,
                    active_state="active",
                    sub_state="running",
                    load_state="loaded",
                    restart_policy="always",
                    restart_prevent_exit_status="78",
                    restart_force_exit_status="",
                    success_exit_status="",
                    n_restarts=1,
                )
            # Next poll: crashed -> systemd entered activating/auto-restart (before rollback finishes).
            if "MARKER = 'v14-crash-safe'" not in (plugin_b / "__init__.py").read_text(encoding="utf-8"):
                return mod.SystemdUnitInfo(
                    unit_name="demo-hermes-gateway.service",
                    scope="system",
                    main_pid=None,
                    active_state="activating",
                    sub_state="auto-restart",
                    load_state="loaded",
                    restart_policy="always",
                    restart_prevent_exit_status="78",
                    restart_force_exit_status="",
                    success_exit_status="",
                    n_restarts=2,
                )
            # Once files are restored, systemd's auto-restart finishes on PID 70002 with v14!
            mod._write_json_atomic(
                mod._loaded_marker_file(plugin_b),
                {"version": "0.14.0", "fingerprint": "old", "pid": 70002, "loaded_at": time.time()},
            )
            return mod.SystemdUnitInfo(
                unit_name="demo-hermes-gateway.service",
                scope="system",
                main_pid=70002,
                active_state="active",
                sub_state="running",
                load_state="loaded",
                restart_policy="always",
                restart_prevent_exit_status="78",
                restart_force_exit_status="",
                success_exit_status="",
                n_restarts=2,
            )

        res_b = mod.run_worker(
            spawned_b[0],
            check_health=None,
            unit_inspector=inspector_b,
            start_time_reader=lambda pid: {41234: 1001, 70001: 2002, 70002: 3003}.get(pid),
            pid_alive_fn=lambda pid: pid in (41234, 70001, 70002),
            control_querier=lambda _h, _v, _p: None,
            signal_sender=lambda pid, _sig: signals_b.append(pid),
            sleep_fn=lambda s: now_b.__setitem__(0, now_b[0] + s),
            clock_fn=lambda: now_b[0],
            health_timeout_secs=30.0,
            plugin_load_grace_secs=20.0,
            health_poll_secs=0.5,
        )
        assert signals_b == [41234]  # ONLY 1 signal sent — 0 extra signals during auto-restart rollback!
        assert res_b["status"] == "failed_restored"
        assert "running again" in res_b["message"].lower()
        assert "MARKER = 'v14-crash-safe'" in (plugin_b / "__init__.py").read_text(encoding="utf-8")
    finally:
        if not had_usr1:
            delattr(mod.signal, "SIGUSR1")


def test_active_work_counts_turns_crons_delegations_and_processes():
    """Verify Hermes control-socket active-work classification handles chats, crons, delegations, and processes."""
    mod = _load_mod()
    counts = mod.classify_active_work_units(
        [
            {"kind": "chat", "session": "s1"},
            {"kind": "cron", "job_id": "j1"},
            {"kind": "delegation", "delegation_id": "d1"},
            {"kind": "notice", "id": "d2"},
            {"kind": "process", "process_id": "p1"},
        ],
        active_agents_total=5,
    )
    assert counts.chats == 1
    assert counts.cron_jobs == 1
    assert counts.delegations == 2
    assert counts.background_tasks == 1
    assert counts.is_busy is True
    phrase = counts.phrase()
    assert "1 running chat" in phrase
    assert "1 scheduled job" in phrase
    assert "2 background delegations" in phrase
    assert "1 background task" in phrase


def test_public_capability_caches_default_probe_for_ttl(tmp_path, monkeypatch):
    """Repeated approvals/status polls reuse the short-TTL capability probe instead of re-running systemctl."""
    mod = _load_mod()
    mod.clear_capability_cache()
    home, plugin_dir = _seed_hermes_home(tmp_path, version="0.14.0")
    monkeypatch.setenv("HERMES_HOME", str(home))

    calls = [0]

    def fake_eval(*_args, **_kwargs):
        calls[0] += 1
        return True, None, None, [plugin_dir]

    monkeypatch.setattr(mod, "evaluate_self_update_capability", fake_eval)

    first = mod.public_capability_and_state(plugin_dir)
    second = mod.public_capability_and_state(plugin_dir)
    assert first["self_update"] is True
    assert second["self_update"] is True
    assert calls[0] == 1  # second poll hit cache

    # Update state on disk is still read fresh even when capability is cached.
    mod._write_json_atomic(
        mod._state_file(plugin_dir),
        {"status": "waiting_for_idle", "message": "Waiting…", "worker_pid": os.getpid()},
    )
    third = mod.public_capability_and_state(plugin_dir)
    assert calls[0] == 1
    assert third["update_state"]["status"] == "waiting_for_idle"

    # Clearing the cache forces a fresh probe on the next call.
    mod.clear_capability_cache()
    fourth = mod.public_capability_and_state(plugin_dir)
    assert fourth["self_update"] is True
    assert calls[0] == 2


def test_hermes_home_mismatch_with_root_plugin_dir_is_refused(tmp_path, monkeypatch):
    """A profile gateway (HERMES_HOME=.../profiles/<name>) loading a root plugin copy must be refused."""
    mod = _load_mod()
    mod.clear_capability_cache()
    root_home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0")
    profile_home = root_home / "profiles" / "beta"
    profile_home.mkdir(parents=True, exist_ok=True)

    # Simulate a profile gateway whose loaded PLUGIN_DIR resolved to the root plugins folder
    # (for example via a shared or symlinked plugins directory).
    monkeypatch.setenv("HERMES_HOME", str(profile_home))

    with pytest.raises(mod.UpdateError) as exc_info:
        mod.resolve_own_hermes_home(root_plugin)
    assert exc_info.value.code == "ambiguous_targets"
    assert "does not match" in exc_info.value.message.lower()

    can, reason, plan, targets = mod.evaluate_self_update_capability(
        root_plugin,
        hermes_finder=lambda: "/usr/bin/hermes",
        cgroup_unit_fn=lambda: None,
    )
    assert can is False
    assert plan is None
    assert targets == []
    assert "does not match" in (reason or "").lower()


def test_disabled_root_with_enabled_served_profile_verifies_profile_load_marker(tmp_path, monkeypatch):
    """When root disables the plugin and only a served profile loads it, state & load marker stay in the profile target."""
    mod = _load_mod()
    mod.clear_capability_cache()
    root_home, root_plugin = _seed_hermes_home(tmp_path, version="0.14.0", marker="v14-root-disabled")
    (root_home / "config.yaml").write_text("plugins:\n  disabled:\n    - iris-gateway-bridge\n", encoding="utf-8")

    alpha_home = root_home / "profiles" / "alpha"
    alpha_plugin = alpha_home / "plugins" / "iris-gateway-bridge"
    alpha_plugin.mkdir(parents=True)
    for name, data in _valid_plugin_files("0.14.0", "v14-alpha").items():
        (alpha_plugin / name).write_bytes(data)
    (alpha_home / "config.yaml").write_text("plugins:\n  enabled:\n    - iris-gateway-bridge\n", encoding="utf-8")
    monkeypatch.setenv("HERMES_HOME", str(root_home))

    # Build v0.15.0 release archive.
    v15_files = _valid_plugin_files("0.15.0", "v15-profile-only")
    fetcher = _stable_fetcher(mod, v15_files)

    # Pre-existing stale marker in alpha_plugin; NO marker in disabled root_plugin.
    mod.record_plugin_loaded(alpha_plugin, version="0.14.0", fingerprint="0" * 64, loaded_at=1000.0)
    assert not mod._loaded_marker_file(root_plugin).exists()

    class _HealthHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"status":"ok"}')

        def log_message(self, *_args):
            pass

    httpd = socketserver.TCPServer(("127.0.0.1", 0), _HealthHandler)
    port = httpd.server_address[1]
    srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    srv_thread.start()
    try:
        spawned: list[Path] = []
        status, resp = mod.start_bridge_update(
            {"channel": "stable", "interrupt": True},
            plugin_dir=alpha_plugin,
            own_home=root_home,
            served_profiles={"alpha"},
            health_url=f"http://127.0.0.1:{port}/health",
            fetcher=fetcher,
            hermes_finder=lambda: "/usr/bin/hermes",
            detach_checker=lambda: (True, None),
            cgroup_unit_fn=lambda: None,
            worker_spawner=lambda state_path: (spawned.append(state_path), os.getpid())[1],
            busy_counter=lambda: (0, 0),
        )
        assert status == 202
        assert len(spawned) == 1
        # State file is stored inside alpha_plugin (the enabled copy), not the disabled root copy.
        assert spawned[0].parent.parent == alpha_plugin
        st_raw = json.loads(spawned[0].read_text(encoding="utf-8"))
        assert st_raw["targets"] == [str(alpha_plugin)]
        assert st_raw["from_version"] == "0.14.0"

        expected_fp = st_raw["to_fingerprint"]

        def fake_restart(_bin: str, _interrupt: bool):
            # Restarted gateway loads ONLY alpha_plugin and writes loaded.json inside alpha_plugin.
            assert not mod._loaded_marker_file(alpha_plugin).exists()  # worker cleared old marker
            mod.record_plugin_loaded(alpha_plugin, version="0.15.0", fingerprint=expected_fp)
            return 0, "restarted"

        res = mod.run_worker(
            spawned[0],
            run_restart=fake_restart,
            check_health=None,
            busy_probe=lambda: (0, 0),
            health_timeout_secs=10.0,
            health_poll_secs=0.05,
        )
        assert res["status"] == "updated", res
        assert "MARKER = 'v15-profile-only'" in (alpha_plugin / "__init__.py").read_text(encoding="utf-8")
        # Disabled root copy was NEVER modified and still has no marker.
        assert "MARKER = 'v14-root-disabled'" in (root_plugin / "__init__.py").read_text(encoding="utf-8")
        assert not mod._loaded_marker_file(root_plugin).exists()

        # Also verify _default_check_health directly accepts a profile target's marker even if
        # root_plugin_dir points at the disabled root folder.
        ok, err = mod._default_check_health(
            None,
            f"http://127.0.0.1:{port}/health",
            "0.15.0",
            expected_fp,
            root_plugin,
            targets=[alpha_plugin],
        )
        assert ok is True, err
    finally:
        httpd.shutdown()
        httpd.server_close()
