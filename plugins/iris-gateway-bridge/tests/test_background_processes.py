"""Tests for background process inspection and control (``background_processes.py``).

Everything Hermes provides is an invented stand-in: a registry holding plain objects, a
``psutil`` look-alike that records calls, and a small ``state.db``.
"""

from __future__ import annotations

import importlib.util
import sqlite3
import sys
import threading
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

PKG_DIR = Path(__file__).resolve().parent.parent
PKG_NAME = "iris_gateway_bridge_bgproc_test"
NOW = 10_000.0


def _load(mod_name: str):
    if PKG_NAME not in sys.modules:
        pkg = types.ModuleType(PKG_NAME)
        pkg.__path__ = [str(PKG_DIR)]
        sys.modules[PKG_NAME] = pkg
    full = f"{PKG_NAME}.{mod_name}"
    if full not in sys.modules:
        spec = importlib.util.spec_from_file_location(full, PKG_DIR / f"{mod_name}.py")
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[full] = mod
        spec.loader.exec_module(mod)
    return sys.modules[full]


@pytest.fixture
def bg():
    module = _load("background_processes")
    module._paused.clear()
    yield module
    module._paused.clear()


def make_proc(proc_id: str, **overrides):
    fields = dict(
        id=proc_id,
        command="pnpm run dev",
        session_key="session-a",
        parent_session_id="session-a",
        pid=4100,
        pid_scope="host",
        host_start_time=77,
        wsl_chain=False,
        cwd="/workspace/demo-app",
        started_at=NOW - 90,
        exited=False,
        exited_at=0.0,
        exit_code=None,
        completion_reason="exited",
        detached=False,
        output_buffer="",
        total_output_chars=0,
        _lock=threading.Lock(),
    )
    fields.update(overrides)
    if "total_output_chars" not in overrides:
        fields["total_output_chars"] = len(fields["output_buffer"])
    return SimpleNamespace(**fields)


class FakeRegistry:
    """The slice of Hermes's ``ProcessRegistry`` the bridge relies on."""

    def __init__(self, procs=(), *, kill_result=None, legacy_kill=False):
        self.procs = {p.id: p for p in procs}
        self.kill_calls: list[tuple] = []
        self.kill_result = kill_result
        self.legacy_kill = legacy_kill
        self.read_log_calls = 0
        self.poll_calls = 0
        self.alive_pids: set[int] = {p.pid for p in procs if p.pid}

    def list_sessions(self):
        return [{"session_id": pid, "command": p.command} for pid, p in self.procs.items()]

    def get(self, proc_id):
        if proc_id in self.procs:
            return self.procs[proc_id]
        matches = [p for pid, p in self.procs.items() if pid.startswith(proc_id)]
        return matches[0] if len(matches) == 1 else None

    def _host_pid_is_ours(self, pid, expected_start):
        return pid in self.alive_pids and (expected_start is None or expected_start == 77)

    def kill_process(self, proc_id, **kwargs):
        if self.legacy_kill and kwargs:
            raise TypeError("unexpected keyword argument")
        self.kill_calls.append((proc_id, kwargs))
        if self.kill_result is not None:
            return self.kill_result
        proc = self.procs.get(proc_id)
        if proc is None:
            return {"status": "not_found"}
        proc.exited, proc.exit_code, proc.completion_reason, proc.exited_at = True, -15, "killed", NOW
        return {"status": "killed", "session_id": proc_id}

    # Reading through these would mark a finished process as seen by the agent.
    def read_log(self, *_a, **_kw):
        self.read_log_calls += 1
        raise AssertionError("the bridge must not call the registry's read_log")

    def poll(self, *_a, **_kw):
        self.poll_calls += 1
        raise AssertionError("the bridge must not call the registry's poll")


class FakePsutil:
    """Records suspend/resume per PID; ``children`` maps a root PID to its descendants."""

    def __init__(self, children=None, failing=()):
        self.children_of = children or {}
        self.failing = set(failing)
        self.calls: list[tuple[str, int]] = []

    def pid_exists(self, pid):
        return True

    def Process(self, pid):  # noqa: N802 - mirrors psutil's name
        outer = self

        class _Process:
            def __init__(self, p):
                self.pid = p

            def children(self, recursive=False):
                return [_Process(c) for c in outer.children_of.get(self.pid, [])]

            def suspend(self):
                if self.pid in outer.failing:
                    raise OSError("access denied")
                outer.calls.append(("suspend", self.pid))

            def resume(self):
                if self.pid in outer.failing:
                    raise OSError("access denied")
                outer.calls.append(("resume", self.pid))

        return _Process(pid)


def open_scope(bg):
    return bg.ProfileScope(multiplexed=False, db_path=None)


def make_state_db(tmp_path, rows):
    """``rows``: (id, parent_session_id, end_reason)."""
    path = tmp_path / "state.db"
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, end_reason TEXT)")
    conn.executemany("INSERT INTO sessions VALUES (?, ?, ?)", rows)
    conn.commit()
    conn.close()
    return path


# ── list ────────────────────────────────────────────────────────────────────────────────────


def test_list_without_registry_is_a_structured_unsupported_answer(bg):
    result = bg.list_processes({}, registry=None)
    assert result["supported"] is False
    assert result["reason"] == "process_registry_unavailable"
    assert result["processes"] == []


def test_list_reports_every_field_for_running_and_finished_processes(bg):
    running = make_proc("proc_aaaaaaaaaaaa", output_buffer="ready\n\x1b[32mlistening on 5173\x1b[0m\n\n")
    done = make_proc(
        "proc_bbbbbbbbbbbb", command="python build.py\n  --release", pid=4200, started_at=NOW - 600,
        exited=True, exited_at=NOW - 500, exit_code=2)
    killed = make_proc(
        "proc_cccccccccccc", pid=4300, started_at=NOW - 300, exited=True, exited_at=NOW - 10,
        exit_code=-15, completion_reason="killed")
    registry = FakeRegistry([done, killed, running])

    result = bg.list_processes({}, registry=registry, scope=open_scope(bg), psutil=FakePsutil(), now=NOW)

    assert result["supported"] is True
    assert result["capabilities"] == {"stop": True, "pause": True, "log": True}
    assert result["truncated"] is False
    # Running first, then finished, most recently exited first.
    assert [p["id"] for p in result["processes"]] == ["proc_aaaaaaaaaaaa", "proc_cccccccccccc", "proc_bbbbbbbbbbbb"]

    first, second, third = result["processes"]
    assert first == {
        "id": "proc_aaaaaaaaaaaa",
        "command": "pnpm run dev",
        "label": "pnpm run dev",
        "session_id": "session-a",
        "session_key": "session-a",
        "cwd": "/workspace/demo-app",
        "status": "running",
        "started_at": NOW - 90,
        "exited_at": None,
        "elapsed_secs": 90,
        "pid": 4100,
        "exit_code": None,
        "completion_reason": None,
        "detached": False,
        "command_redacted": False,
        "persist_on_release": False,
        "last_output_line": "listening on 5173",
        "can_stop": True,
        "can_pause": True,
        "can_resume": False,
    }
    assert (second["status"], second["exit_code"], second["completion_reason"]) == ("killed", -15, "killed")
    assert second["elapsed_secs"] == 290
    assert (third["status"], third["exit_code"], third["elapsed_secs"]) == ("exited", 2, 100)
    assert third["label"] == "python build.py"
    for finished in (second, third):
        assert finished["can_stop"] is False
        assert finished["can_pause"] is False
        assert finished["can_resume"] is False
    assert registry.read_log_calls == registry.poll_calls == 0


def test_list_can_leave_out_finished_processes(bg):
    registry = FakeRegistry([
        make_proc("proc_aaaaaaaaaaaa"),
        make_proc("proc_bbbbbbbbbbbb", exited=True, exited_at=NOW - 5, exit_code=0),
    ])
    result = bg.list_processes({"include_exited": False}, registry=registry, scope=open_scope(bg), now=NOW)
    assert [p["id"] for p in result["processes"]] == ["proc_aaaaaaaaaaaa"]


def test_list_without_psutil_offers_no_pause(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    result = bg.list_processes({}, registry=registry, scope=open_scope(bg), psutil=None, now=NOW)
    assert result["capabilities"]["pause"] is False
    assert result["processes"][0]["can_pause"] is False
    assert result["processes"][0]["can_stop"] is True


@pytest.mark.parametrize(
    "overrides",
    [
        {"pid_scope": "sandbox"},   # the PID lives in a sandbox, not on the host
        {"wsl_chain": True},        # the host PID is only a short-lived launcher
        {"pid": None},
        {"host_start_time": 78},    # the PID now belongs to another process
    ],
)
def test_pause_is_not_offered_without_an_owned_host_process(bg, overrides):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa", **overrides)])
    registry.alive_pids.add(4100)
    result = bg.list_processes({}, registry=registry, scope=open_scope(bg), psutil=FakePsutil(), now=NOW)
    assert result["processes"][0]["can_pause"] is False
    assert result["processes"][0]["can_stop"] is True


def test_list_survives_a_failing_registry_and_odd_entries(bg):
    class Broken:
        def list_sessions(self):
            raise RuntimeError("registry unavailable")

    failed = bg.list_processes({}, registry=Broken(), scope=open_scope(bg))
    assert failed["supported"] is False
    assert failed["reason"] == "process_registry_failed"
    assert failed["processes"] == []

    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa", started_at=0.0, command="", cwd=None, pid=None)])
    registry.list_sessions = lambda: [None, {}, {"session_id": "proc_gone"}, {"session_id": "proc_aaaaaaaaaaaa"}]
    result = bg.list_processes({}, registry=registry, scope=open_scope(bg), now=NOW)
    assert len(result["processes"]) == 1
    item = result["processes"][0]
    assert (item["started_at"], item["elapsed_secs"], item["label"], item["pid"]) == (None, None, "", None)


def test_list_caps_the_number_of_rows(bg, monkeypatch):
    monkeypatch.setattr(bg, "MAX_LISTED", 2)
    registry = FakeRegistry([make_proc(f"proc_{i:012d}", pid=5000 + i) for i in range(4)])
    result = bg.list_processes({}, registry=registry, scope=open_scope(bg), now=NOW)
    assert len(result["processes"]) == 2
    assert result["truncated"] is True


def test_long_commands_are_cut_and_labelled(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa", command="x" * 900)])
    item = bg.list_processes({}, registry=registry, scope=open_scope(bg), now=NOW)["processes"][0]
    assert len(item["command"]) == bg.MAX_COMMAND_CHARS
    assert len(item["label"]) == bg.MAX_LABEL_CHARS
    assert item["label"].endswith("…")


# ── profile scope ───────────────────────────────────────────────────────────────────────────


def test_single_profile_gateway_shows_every_process(bg):
    scope = bg.ProfileScope(multiplexed=False, db_path=None)
    assert scope.owns(make_proc("proc_aaaaaaaaaaaa", session_key="", parent_session_id="")) is True


@pytest.mark.parametrize("multiplexed", [True, None])
def test_multi_profile_gateway_shows_only_this_profiles_processes(bg, tmp_path, multiplexed):
    db_path = make_state_db(tmp_path, [("session-stored", None, None)])
    scope = bg.ProfileScope(multiplexed=multiplexed, db_path=db_path, live_session_ids=["session-live"])
    registry = FakeRegistry([
        make_proc("proc_aaaaaaaaaaaa", session_key="session-live", parent_session_id=""),
        make_proc("proc_bbbbbbbbbbbb", session_key="agent:main:chat", parent_session_id="session-stored"),
        make_proc("proc_cccccccccccc", session_key="session-elsewhere", parent_session_id="session-elsewhere"),
        make_proc("proc_dddddddddddd", session_key="", parent_session_id=""),
    ])
    result = bg.list_processes({}, registry=registry, scope=scope, now=NOW)
    assert [p["id"] for p in result["processes"]] == ["proc_aaaaaaaaaaaa", "proc_bbbbbbbbbbbb"]
    assert result["processes"][1]["session_id"] == "session-stored"

    # Another profile's process cannot be read or controlled either.
    foreign = {"id": "proc_cccccccccccc"}
    assert bg.read_log(foreign, registry=registry, scope=scope)["status"] == "not_found"
    answer = bg.control({**foreign, "action": "stop"}, registry=registry, scope=scope)
    assert (answer["ok"], answer["code"]) == (False, "not_found")
    assert registry.kill_calls == []


def test_scope_without_a_readable_store_hides_unknown_sessions(bg, tmp_path):
    missing = bg.ProfileScope(multiplexed=True, db_path=tmp_path / "absent.db")
    assert missing.owns(make_proc("proc_aaaaaaaaaaaa")) is False

    broken_path = tmp_path / "state.db"
    broken_path.write_text("not a database", encoding="utf-8")
    broken = bg.ProfileScope(multiplexed=True, db_path=broken_path, live_session_ids=["session-a"])
    assert broken.owns(make_proc("proc_aaaaaaaaaaaa")) is True  # live in this profile
    assert broken.owns(make_proc("proc_bbbbbbbbbbbb", session_key="s-x", parent_session_id="s-x")) is False
    assert broken.lineage("s-x") == frozenset({"s-x"})


def test_session_filter_follows_the_compression_lineage(bg, tmp_path):
    db_path = make_state_db(tmp_path, [
        ("root-1", None, "compression"),
        ("root-2", "root-1", "compression"),
        ("root-3", "root-2", None),
        ("fork-1", "root-3", None),       # a fork: its parent did not end by compression
        ("other-1", None, None),
    ])
    scope = bg.ProfileScope(multiplexed=True, db_path=db_path)
    assert scope.lineage("root-3") == frozenset({"root-1", "root-2", "root-3"})
    assert scope.lineage("fork-1") == frozenset({"fork-1"})

    registry = FakeRegistry([
        make_proc("proc_aaaaaaaaaaaa", session_key="root-1", parent_session_id="root-1"),
        make_proc("proc_bbbbbbbbbbbb", session_key="root-3", parent_session_id="root-3", pid=4200),
        make_proc("proc_cccccccccccc", session_key="other-1", parent_session_id="other-1", pid=4300),
    ])
    result = bg.list_processes({"session_id": "root-3"}, registry=registry, scope=scope, now=NOW)
    assert sorted(p["id"] for p in result["processes"]) == ["proc_aaaaaaaaaaaa", "proc_bbbbbbbbbbbb"]
    everything = bg.list_processes({"session_id": "  "}, registry=registry, scope=scope, now=NOW)
    assert len(everything["processes"]) == 3


# ── log ─────────────────────────────────────────────────────────────────────────────────────


def test_log_returns_the_tail_without_consuming_the_agents_notice(bg):
    lines = "".join(f"line {i}\n" for i in range(1, 11))
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa", output_buffer=lines, exited=True, exit_code=0)])

    result = bg.read_log({"id": "proc_aaaaaaaaaaaa", "tail_lines": 3}, registry=registry, scope=open_scope(bg))

    assert result["found"] is True
    assert result["output"] == "line 8\nline 9\nline 10\n"
    assert result["truncated"] is True
    assert result["reset"] is False
    assert result["cursor"] == len(lines)
    assert (result["status"], result["exit_code"]) == ("exited", 0)
    assert result["process"]["id"] == "proc_aaaaaaaaaaaa"
    assert registry.read_log_calls == registry.poll_calls == 0

    whole = bg.read_log({"process_id": "proc_aaaaaaaaaaaa"}, registry=registry, scope=open_scope(bg))
    assert whole["output"] == lines
    assert whole["truncated"] is False


def test_log_strips_terminal_colour_codes(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa", output_buffer="\x1b[31mfailed\x1b[0m: 2 tests\n")])
    result = bg.read_log({"id": "proc_aaaaaaaaaaaa"}, registry=registry, scope=open_scope(bg))
    assert result["output"] == "failed: 2 tests\n"


def test_log_since_cursor_returns_only_new_output(bg):
    proc = make_proc("proc_aaaaaaaaaaaa", output_buffer="one\ntwo\n")
    registry = FakeRegistry([proc])
    first = bg.read_log({"id": proc.id}, registry=registry, scope=open_scope(bg))
    assert first["cursor"] == 8

    proc.output_buffer += "three\n"
    proc.total_output_chars = len(proc.output_buffer)
    delta = bg.read_log({"id": proc.id, "since": first["cursor"]}, registry=registry, scope=open_scope(bg))
    assert (delta["output"], delta["cursor"], delta["reset"], delta["truncated"]) == ("three\n", 14, False, False)

    idle = bg.read_log({"id": proc.id, "since": delta["cursor"]}, registry=registry, scope=open_scope(bg))
    assert (idle["output"], idle["cursor"]) == ("", 14)


def test_log_resets_when_the_cursor_left_the_rolling_buffer(bg):
    # 1000 characters were written in all; the registry kept only the last 12.
    proc = make_proc("proc_aaaaaaaaaaaa", output_buffer="tail a\ntail b", total_output_chars=1000)
    registry = FakeRegistry([proc])

    stale = bg.read_log({"id": proc.id, "since": 100}, registry=registry, scope=open_scope(bg))
    assert (stale["output"], stale["reset"], stale["truncated"], stale["cursor"]) == ("tail a\ntail b", True, True, 1000)

    ahead = bg.read_log({"id": proc.id, "since": 5000}, registry=registry, scope=open_scope(bg))
    assert ahead["reset"] is True

    inside = bg.read_log({"id": proc.id, "since": 994}, registry=registry, scope=open_scope(bg))
    assert (inside["output"], inside["reset"]) == ("tail b", False)


def test_log_is_capped_in_bytes_and_bounds_its_parameters(bg):
    body = ("é" * 99 + "\n") * 100  # 100 lines, 199 bytes each
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa", output_buffer=body)])
    result = bg.read_log(
        {"id": "proc_aaaaaaaaaaaa", "max_bytes": 10, "tail_lines": 10**9}, registry=registry, scope=open_scope(bg))
    assert len(result["output"].encode("utf-8")) <= 1024  # raised to the smallest allowed cap
    assert result["truncated"] is True
    assert result["output"].endswith("é\n")
    assert "�" not in result["output"]

    odd = bg.read_log(
        {"id": "proc_aaaaaaaaaaaa", "tail_lines": True, "max_bytes": "many", "since": -4},
        registry=registry, scope=open_scope(bg))
    assert odd["reset"] is False
    assert len(odd["output"].encode("utf-8")) <= bg.DEFAULT_LOG_BYTES


def test_log_for_a_registry_without_an_output_counter(bg):
    proc = make_proc("proc_aaaaaaaaaaaa", output_buffer="abc\n")
    del proc.total_output_chars
    result = bg.read_log({"id": proc.id}, registry=FakeRegistry([proc]), scope=open_scope(bg))
    assert (result["output"], result["cursor"]) == ("abc\n", 4)


@pytest.mark.parametrize(
    "buf",
    [
        "",
        "single-without-newline",
        "\n",
        "\r",
        "\r\n",
        "a\nb\nc\n",
        "a\nb\nc",
        "a\r\nb\r\nc\r\n",
        "a\rb\rc\r",
        "a\r\n\nb\rc\r\nd",
        "x" * 4095 + "\r\n" + "tail\n",
        "x" * 4096 + "\r\n" + "tail\n",
        "x" * 4097 + "\r\n" + "tail\n",
        "a\u2028b\u2029c\x85d\x0be\x0cf\n",
    ],
)
def test_tail_lines_matches_splitlines_across_line_endings_and_boundaries(bg, buf):
    assert bg._tail_lines(buf, 0) == ("", bool(buf))
    ref_lines = buf.splitlines(keepends=True)
    for count in (1, 2, 3, 10, 500):
        expected = ("".join(ref_lines[-count:]), len(ref_lines) > count)
        assert bg._tail_lines(buf, count) == expected


def test_tail_lines_scans_only_bounded_suffix_of_large_buffer(bg):
    class TrackedStr(str):
        slice_lengths: list[int] = []

        def __getitem__(self, key):
            sub = super().__getitem__(key)
            if isinstance(key, slice):
                TrackedStr.slice_lengths.append(len(sub))
            return sub

    TrackedStr.slice_lengths = []
    line = "[INFO] step completed ok bytes=1024\n"
    buf = TrackedStr(line * 60_000)  # >2 MB
    raw, truncated = bg._tail_lines(buf, 50)
    assert truncated is True
    assert raw == line * 50
    assert TrackedStr.slice_lengths
    assert max(TrackedStr.slice_lengths) <= 16_384


def test_log_degrades_for_missing_process_registry_and_parameters(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    gone = bg.read_log({"id": "proc_zzzzzzzzzzzz"}, registry=registry, scope=open_scope(bg))
    assert (gone["supported"], gone["found"], gone["status"], gone["output"]) == (True, False, "not_found", "")
    assert gone["process"] is None

    # A prefix is not a process id.
    assert bg.read_log({"id": "proc_aaaa"}, registry=registry, scope=open_scope(bg))["found"] is False

    unsupported = bg.read_log({"id": "proc_aaaaaaaaaaaa"}, registry=None)
    assert (unsupported["supported"], unsupported["output"]) == (False, "")

    for bad in ({}, {"id": ""}, {"id": 7}, {"id": "   "}):
        with pytest.raises(ValueError):
            bg.read_log(bad, registry=registry, scope=open_scope(bg))


# ── control ─────────────────────────────────────────────────────────────────────────────────


def test_stop_kills_through_the_registry_and_keeps_the_agents_notice(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    answer = bg.control({"id": "proc_aaaaaaaaaaaa", "action": "stop"}, registry=registry, scope=open_scope(bg))

    assert registry.kill_calls == [("proc_aaaaaaaaaaaa", {"source": "iris.stop", "consume_output": False})]
    assert (answer["ok"], answer["code"], answer["status"], answer["action"]) == (True, "stopped", "killed", "stop")
    assert answer["process"]["exit_code"] == -15
    assert answer["process"]["can_stop"] is False


@pytest.mark.parametrize("alias", ["kill", "terminate", " STOP "])
def test_stop_aliases_and_an_older_kill_signature(bg, alias):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")], legacy_kill=True)
    answer = bg.control({"id": "proc_aaaaaaaaaaaa", "action": alias}, registry=registry, scope=open_scope(bg))
    assert registry.kill_calls == [("proc_aaaaaaaaaaaa", {})]
    assert (answer["ok"], answer["status"]) == (True, "killed")


def test_stop_on_a_process_that_already_exited_does_not_signal_anything(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa", exited=True, exited_at=NOW, exit_code=0)])
    answer = bg.control({"id": "proc_aaaaaaaaaaaa", "action": "stop"}, registry=registry, scope=open_scope(bg))
    assert (answer["ok"], answer["code"], answer["status"]) == (True, "already_exited", "exited")
    assert registry.kill_calls == []

    paused = bg.control(
        {"id": "proc_aaaaaaaaaaaa", "action": "pause"}, registry=registry, scope=open_scope(bg), psutil=FakePsutil())
    assert (paused["ok"], paused["code"], paused["status"]) == (False, "already_exited", "exited")


@pytest.mark.parametrize(
    ("kill_result", "ok", "code", "status"),
    [
        ({"status": "already_exited", "exit_code": 0}, True, "already_exited", "running"),
        ({"status": "error", "error": "Kill incomplete: 1 process(es) still alive (4101); session running"},
         False, "stop_failed", "running"),
        ({"status": "not_found"}, False, "not_found", "not_found"),
        ("unexpected", False, "stop_failed", "running"),
    ],
)
def test_stop_reports_what_the_registry_answered(bg, kill_result, ok, code, status):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")], kill_result=kill_result)
    answer = bg.control({"id": "proc_aaaaaaaaaaaa", "action": "stop"}, registry=registry, scope=open_scope(bg))
    assert (answer["ok"], answer["code"], answer["status"]) == (ok, code, status)
    if code == "stop_failed" and isinstance(kill_result, dict):
        assert "still alive" in answer["message"]


def test_stop_reports_a_raising_registry_and_a_registry_without_kill(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])

    def boom(*_a, **_kw):
        raise RuntimeError("signal refused")

    registry.kill_process = boom
    answer = bg.control({"id": "proc_aaaaaaaaaaaa", "action": "stop"}, registry=registry, scope=open_scope(bg))
    assert (answer["ok"], answer["code"], answer["message"], answer["status"]) == (
        False, "stop_failed", "signal refused", "running")

    registry.kill_process = None
    answer = bg.control({"id": "proc_aaaaaaaaaaaa", "action": "stop"}, registry=registry, scope=open_scope(bg))
    assert (answer["ok"], answer["code"]) == (False, "unsupported")


def test_pause_and_resume_suspend_the_whole_tree_in_a_safe_order(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    psutil = FakePsutil(children={4100: [4101, 4102]})
    scope = open_scope(bg)
    params = {"id": "proc_aaaaaaaaaaaa"}

    paused = bg.control({**params, "action": "pause"}, registry=registry, scope=scope, psutil=psutil)
    assert (paused["ok"], paused["code"], paused["status"]) == (True, "paused", "paused")
    assert (paused["process"]["can_pause"], paused["process"]["can_resume"], paused["process"]["can_stop"]) == (
        False, True, True)
    assert psutil.calls == [("suspend", 4100), ("suspend", 4101), ("suspend", 4102)]

    listed = bg.list_processes({}, registry=registry, scope=scope, psutil=psutil, now=NOW)["processes"][0]
    assert listed["status"] == "paused"
    assert bg.read_log(params, registry=registry, scope=scope, psutil=psutil)["status"] == "paused"

    again = bg.control({**params, "action": "suspend"}, registry=registry, scope=scope, psutil=psutil)
    assert (again["ok"], again["code"]) == (True, "already_paused")
    assert len(psutil.calls) == 3

    psutil.calls.clear()
    resumed = bg.control({**params, "action": "resume"}, registry=registry, scope=scope, psutil=psutil)
    assert (resumed["ok"], resumed["code"], resumed["status"]) == (True, "resumed", "running")
    assert psutil.calls == [("resume", 4102), ("resume", 4101), ("resume", 4100)]

    idle = bg.control({**params, "action": "continue"}, registry=registry, scope=scope, psutil=psutil)
    assert (idle["ok"], idle["code"]) == (True, "not_paused")


def test_pause_is_a_structured_unsupported_answer_where_it_cannot_work(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa"), make_proc("proc_bbbbbbbbbbbb", pid_scope="sandbox", pid=31)])
    scope = open_scope(bg)

    no_psutil = bg.control({"id": "proc_aaaaaaaaaaaa", "action": "pause"}, registry=registry, scope=scope, psutil=None)
    assert (no_psutil["ok"], no_psutil["code"], no_psutil["status"]) == (False, "unsupported", "running")

    psutil = FakePsutil()
    sandboxed = bg.control({"id": "proc_bbbbbbbbbbbb", "action": "pause"}, registry=registry, scope=scope, psutil=psutil)
    assert (sandboxed["ok"], sandboxed["code"]) == (False, "unsupported")

    registry.alive_pids.discard(4100)  # the PID is gone or was reused
    recycled = bg.control({"id": "proc_aaaaaaaaaaaa", "action": "pause"}, registry=registry, scope=scope, psutil=psutil)
    assert (recycled["ok"], recycled["code"]) == (False, "unsupported")
    assert psutil.calls == []


def test_pause_failure_leaves_the_process_running(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    psutil = FakePsutil(failing={4100})
    answer = bg.control(
        {"id": "proc_aaaaaaaaaaaa", "action": "pause"}, registry=registry, scope=open_scope(bg), psutil=psutil)
    assert (answer["ok"], answer["code"], answer["status"]) == (False, "pause_failed", "running")
    assert "access denied" in answer["message"]


def test_a_child_that_cannot_be_suspended_does_not_fail_the_pause(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    psutil = FakePsutil(children={4100: [4101, 4102]}, failing={4101})
    answer = bg.control(
        {"id": "proc_aaaaaaaaaaaa", "action": "pause"}, registry=registry, scope=open_scope(bg), psutil=psutil)
    assert (answer["ok"], answer["status"]) == (True, "paused")
    assert psutil.calls == [("suspend", 4100), ("suspend", 4102)]


def test_stopping_a_paused_process_wakes_it_first(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    psutil = FakePsutil(children={4100: [4101]})
    scope = open_scope(bg)
    bg.control({"id": "proc_aaaaaaaaaaaa", "action": "pause"}, registry=registry, scope=scope, psutil=psutil)
    psutil.calls.clear()

    answer = bg.control({"id": "proc_aaaaaaaaaaaa", "action": "stop"}, registry=registry, scope=scope, psutil=psutil)

    assert psutil.calls == [("resume", 4101), ("resume", 4100)]
    assert len(registry.kill_calls) == 1
    assert (answer["ok"], answer["status"]) == (True, "killed")
    assert bg._paused == {}


def test_a_failed_stop_of_a_paused_process_reports_it_as_running_again(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    psutil = FakePsutil()
    scope = open_scope(bg)
    params = {"id": "proc_aaaaaaaaaaaa"}
    bg.control({**params, "action": "pause"}, registry=registry, scope=scope, psutil=psutil)

    def boom(*_a, **_kw):
        raise RuntimeError("signal refused")

    registry.kill_process = boom
    answer = bg.control({**params, "action": "stop"}, registry=registry, scope=scope, psutil=psutil)

    # The process was woken for the stop, so it is running, not paused.
    assert (answer["ok"], answer["code"], answer["status"]) == (False, "stop_failed", "running")
    assert (answer["process"]["can_pause"], answer["process"]["can_resume"]) == (True, False)
    assert bg._paused == {}


def test_a_failed_stop_keeps_the_paused_mark_when_the_process_could_not_be_woken(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")], kill_result={"status": "error", "error": "still alive"})
    psutil = FakePsutil()
    scope = open_scope(bg)
    params = {"id": "proc_aaaaaaaaaaaa"}
    bg.control({**params, "action": "pause"}, registry=registry, scope=scope, psutil=psutil)
    psutil.failing.add(4100)

    answer = bg.control({**params, "action": "stop"}, registry=registry, scope=scope, psutil=psutil)

    assert (answer["ok"], answer["code"], answer["status"]) == (False, "stop_failed", "paused")


def test_stopping_a_paused_process_never_wakes_a_recycled_pid(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    psutil = FakePsutil(children={4100: [4101]})
    scope = open_scope(bg)
    bg.control({"id": "proc_aaaaaaaaaaaa", "action": "pause"}, registry=registry, scope=scope, psutil=psutil)
    psutil.calls.clear()
    registry.alive_pids.discard(4100)  # the process is gone; its PID may be another program now

    bg.control({"id": "proc_aaaaaaaaaaaa", "action": "stop"}, registry=registry, scope=scope, psutil=psutil)

    assert psutil.calls == []
    assert len(registry.kill_calls) == 1  # Hermes's own kill has the same guard
    assert bg._paused == {}


def test_paused_mark_is_dropped_when_the_process_exits_or_changes_pid(bg):
    proc = make_proc("proc_aaaaaaaaaaaa")
    registry = FakeRegistry([proc])
    scope = open_scope(bg)
    psutil = FakePsutil()
    bg.control({"id": proc.id, "action": "pause"}, registry=registry, scope=scope, psutil=psutil)

    proc.exited, proc.exit_code = True, 0
    listed = bg.list_processes({}, registry=registry, scope=scope, psutil=psutil, now=NOW)["processes"][0]
    assert listed["status"] == "exited"
    assert bg._paused == {}

    proc.exited, proc.exit_code = False, None
    bg._paused[proc.id] = 9999  # a mark left for a different PID
    assert bg.list_processes({}, registry=registry, scope=scope, psutil=psutil, now=NOW)["processes"][0]["status"] == "running"
    assert bg._paused == {}


def test_control_validates_its_parameters_and_degrades_without_a_registry(bg):
    registry = FakeRegistry([make_proc("proc_aaaaaaaaaaaa")])
    scope = open_scope(bg)
    for bad in (
        {"action": "stop"},
        {"id": "proc_aaaaaaaaaaaa"},
        {"id": "proc_aaaaaaaaaaaa", "action": "restart"},
        {"id": "proc_aaaaaaaaaaaa", "action": None},
    ):
        with pytest.raises(ValueError):
            bg.control(bad, registry=registry, scope=scope)
    assert registry.kill_calls == []

    # A prefix must not stop a process the caller did not name in full.
    prefix = bg.control({"id": "proc_aaaa", "action": "stop"}, registry=registry, scope=scope)
    assert (prefix["ok"], prefix["code"], prefix["process"]) == (False, "not_found", None)
    assert registry.kill_calls == []

    unsupported = bg.control({"id": "proc_aaaaaaaaaaaa", "action": "stop"}, registry=None)
    assert (unsupported["supported"], unsupported["ok"], unsupported["code"]) == (False, False, "unsupported")


# ── Hermes seams and the RPC layer ──────────────────────────────────────────────────────────


def test_load_registry_finds_either_module_location(bg, monkeypatch):
    for name in ("terminal_backends", "terminal_backends.process_registry", "tools", "tools.process_registry"):
        monkeypatch.delitem(sys.modules, name, raising=False)
    monkeypatch.setattr(sys, "path", [])
    monkeypatch.setattr(sys, "meta_path", [])
    assert bg.load_registry() is None

    registry = FakeRegistry()
    legacy_pkg = types.ModuleType("tools")
    legacy_pkg.__path__ = []
    legacy = types.ModuleType("tools.process_registry")
    legacy.process_registry = registry
    monkeypatch.setitem(sys.modules, "tools", legacy_pkg)
    monkeypatch.setitem(sys.modules, "tools.process_registry", legacy)
    assert bg.load_registry() is registry

    # A module that is there but holds no usable registry is the same as none.
    legacy.process_registry = object()
    assert bg.load_registry() is None


def test_hermes_home_and_multiplex_fall_back_without_hermes(bg, monkeypatch, tmp_path):
    for name in ("hermes_constants", "agent", "agent.secret_scope"):
        monkeypatch.delitem(sys.modules, name, raising=False)
    monkeypatch.setattr(sys, "path", [])
    monkeypatch.setattr(sys, "meta_path", [])
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    assert bg.hermes_home() == tmp_path
    assert bg.multiplex_active() is None

    constants = types.ModuleType("hermes_constants")
    constants.get_hermes_home = lambda: tmp_path / "profiles" / "agent-alpha"
    monkeypatch.setitem(sys.modules, "hermes_constants", constants)
    assert bg.hermes_home() == tmp_path / "profiles" / "agent-alpha"

    agent_pkg = types.ModuleType("agent")
    agent_pkg.__path__ = []
    secret_scope = types.ModuleType("agent.secret_scope")
    secret_scope.is_multiplex_active = lambda: False
    monkeypatch.setitem(sys.modules, "agent", agent_pkg)
    monkeypatch.setitem(sys.modules, "agent.secret_scope", secret_scope)
    assert bg.multiplex_active() is False


def test_hermes_redaction_is_applied_to_commands_and_output(bg, monkeypatch):
    agent_pkg = types.ModuleType("agent")
    agent_pkg.__path__ = []
    redact = types.ModuleType("agent.redact")
    redact.redact_sensitive_text = lambda text, **_kw: text.replace("example-token", "***")
    redact.redact_terminal_output = lambda text, _command, **_kw: text.replace("example-token", "***")
    monkeypatch.setitem(sys.modules, "agent", agent_pkg)
    monkeypatch.setitem(sys.modules, "agent.redact", redact)

    proc = make_proc(
        "proc_aaaaaaaaaaaa", command="deploy --token example-token", output_buffer="using example-token\n")
    registry = FakeRegistry([proc])
    item = bg.list_processes({}, registry=registry, scope=open_scope(bg), now=NOW)["processes"][0]
    assert item["command"] == "deploy --token ***"
    assert item["label"] == "deploy --token ***"
    assert item["last_output_line"] == "using ***"
    assert item["command_redacted"] is True
    assert bg.read_log({"id": proc.id}, registry=registry, scope=open_scope(bg))["output"] == "using ***\n"


def test_list_reports_redaction_and_persist_on_release(bg):
    plain = make_proc("proc_aaaaaaaaaaaa", persist_on_release=True)
    legacy = make_proc("proc_bbbbbbbbbbbb", pid=4200)  # a Hermes without the attribute
    registry = FakeRegistry([plain, legacy])
    rows = {p["id"]: p for p in bg.list_processes({}, registry=registry, scope=open_scope(bg), now=NOW)["processes"]}
    assert rows[plain.id]["persist_on_release"] is True
    assert rows[plain.id]["command_redacted"] is False
    assert rows[legacy.id]["persist_on_release"] is False


def test_rpc_handlers_are_registered_and_scope_by_live_sessions(bg, monkeypatch, tmp_path):
    plugin_rpc = _load("plugin_rpc")
    names = [name for name, _ in plugin_rpc.RPC_METHODS]
    for expected in ("background_processes_list", "background_process_log", "background_process_control"):
        assert expected in names

    registry = FakeRegistry([
        make_proc("proc_aaaaaaaaaaaa", session_key="session-live", parent_session_id="session-live"),
        make_proc("proc_bbbbbbbbbbbb", session_key="session-elsewhere", parent_session_id="session-elsewhere", pid=4200),
    ])
    psutil = FakePsutil()
    monkeypatch.setattr(bg, "load_registry", lambda: registry)
    monkeypatch.setattr(bg, "load_psutil", lambda: psutil)
    monkeypatch.setattr(bg, "multiplex_active", lambda: True)
    monkeypatch.setattr(bg, "hermes_home", lambda: tmp_path)
    monkeypatch.setattr(
        plugin_rpc, "_active_authority", lambda: SimpleNamespace(sessions={"session-live": object()}))

    listed = plugin_rpc.rpc_background_processes_list({}, session_id=None)
    assert [p["id"] for p in listed["processes"]] == ["proc_aaaaaaaaaaaa"]

    log = plugin_rpc.rpc_background_process_log({"id": "proc_aaaaaaaaaaaa"})
    assert log["found"] is True
    assert plugin_rpc.rpc_background_process_log({"id": "proc_bbbbbbbbbbbb"})["found"] is False

    paused = plugin_rpc.rpc_background_process_control({"id": "proc_aaaaaaaaaaaa", "action": "pause"})
    assert paused["status"] == "paused"
    stopped = plugin_rpc.rpc_background_process_control({"id": "proc_aaaaaaaaaaaa", "action": "stop"})
    assert (stopped["ok"], stopped["status"]) == (True, "killed")
    refused = plugin_rpc.rpc_background_process_control({"id": "proc_bbbbbbbbbbbb", "action": "stop"})
    assert refused["code"] == "not_found"
    assert [call[0] for call in registry.kill_calls] == ["proc_aaaaaaaaaaaa"]


def test_rpc_handlers_degrade_without_a_registry_or_an_authority(bg, monkeypatch):
    plugin_rpc = _load("plugin_rpc")
    monkeypatch.setattr(bg, "load_registry", lambda: None)
    monkeypatch.setattr(plugin_rpc, "_active_authority", lambda: None)

    assert plugin_rpc.rpc_background_processes_list({}) == {
        "bridge": {"version": 1},
        "supported": False,
        "reason": "process_registry_unavailable",
        "message": "This Hermes version does not expose its background process registry.",
        "processes": [],
    }
    assert plugin_rpc.rpc_background_process_log({"id": "proc_aaaaaaaaaaaa"})["supported"] is False
    control = plugin_rpc.rpc_background_process_control({"id": "proc_aaaaaaaaaaaa", "action": "stop"})
    assert (control["supported"], control["ok"]) == (False, False)
    with pytest.raises(ValueError):
        plugin_rpc.rpc_background_process_control({"id": "proc_aaaaaaaaaaaa", "action": "launch"})


def test_label_honors_explicit_label_and_leading_comment_labels(bg):
    labeled = make_proc("proc_1", command="# Showcase preview server\npython serve_showcase.py --port 8789")
    assert bg.describe(FakeRegistry([labeled]), labeled, now=NOW)["label"] == "Showcase preview server"

    explicit = make_proc("proc_2", command="python serve_showcase.py --port 8789")
    explicit.label = "Custom preview server"
    assert bg.describe(FakeRegistry([explicit]), explicit, now=NOW)["label"] == "Custom preview server"

    # Shebangs, dividers, pragmas, and comment-only strings are not treated as human titles.
    shebang = make_proc("proc_3", command="#!/usr/bin/env bash\npython serve_showcase.py")
    assert bg.describe(FakeRegistry([shebang]), shebang, now=NOW)["label"] == "#!/usr/bin/env bash"
    pragma = make_proc("proc_4", command="# noqa: E501\npython serve_showcase.py")
    assert bg.describe(FakeRegistry([pragma]), pragma, now=NOW)["label"] == "# noqa: E501"
