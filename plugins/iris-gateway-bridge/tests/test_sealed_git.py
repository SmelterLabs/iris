"""``sealed_git.py`` against real repositories, through the routes of the Files and Changes tabs.

Each test that says a program does not run also checks that plain git would have run it.
"""

from __future__ import annotations

import importlib
import os
import shutil
import subprocess
import sys
import threading
import time
import types
from pathlib import Path

import pytest

pkg = types.ModuleType("iris_sealed_git_test")
pkg.__path__ = [str(Path(__file__).resolve().parents[1])]
sys.modules[pkg.__name__] = pkg
sealed = importlib.import_module(f"{pkg.__name__}.sealed_git")
git_changes = importlib.import_module(f"{pkg.__name__}.git_changes")
file_tree = importlib.import_module(f"{pkg.__name__}.file_tree")

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")


def git(folder: Path, *args: str, ok: bool = True) -> bytes:
    options = ("user.name=Demo", "user.email=demo@example.com", "core.autocrlf=false")
    command = ("git", *(part for option in options for part in ("-c", option)), *args)
    return subprocess.run(command, cwd=folder, check=ok, capture_output=True).stdout


def commit_repo(root: Path, files: dict[str, str]) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    git(root, "init", "--quiet", "--initial-branch=main")
    for name, content in files.items():
        (root / name).write_text(content, encoding="utf-8", newline="")
    git(root, "add", ".")
    git(root, "commit", "--quiet", "--allow-empty", "-m", "first")
    return root


@pytest.fixture(autouse=True)
def user_config(tmp_path, monkeypatch):
    """A user configuration of git that belongs to the test."""
    path = tmp_path / "user-config"
    path.write_text("", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(path))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    return path


@pytest.fixture
def repo(tmp_path):
    return commit_repo(tmp_path / "demo-app", {"notes.txt": "one\n"})


@pytest.fixture
def marker(tmp_path):
    return tmp_path / "ran"


def leaves(marker: Path) -> str:
    """A shell command that leaves ``marker`` behind."""
    return f"touch '{marker.as_posix()}'"


def plant_filter(root: Path, marker: Path, name: str = "demo") -> None:
    git(root, "config", f"filter.{name}.clean", f"{leaves(marker)}; cat")
    (root / ".git" / "info").mkdir(exist_ok=True)
    (root / ".git" / "info" / "attributes").write_text(f"* filter={name}\n", encoding="utf-8")


def plain_git_runs(root: Path, marker: Path, *args: str) -> bool:
    git(root, *(args or ("status",)), ok=False)
    return marker.exists()


def changed(root: Path) -> list[str]:
    """The changed paths in the Changes tab, after checking that the Files tab marks the same."""
    payload = git_changes.collect_changes(str(root))
    assert payload["status"] == "ok"
    listed = sorted(entry[3:] for entry in payload["porcelain"].split("\x00") if entry)
    marks = file_tree.describe_git_status(str(root))
    assert marks["status"] == "ok"
    assert sorted(entry["path"] for entry in marks["entries"]) == listed
    return listed


def test_no_program_that_a_repository_names_runs(repo, marker):
    plant_filter(repo, marker)
    # The other kind of filter program, from a file that the configuration includes.
    included = f'[filter "demo"]\n\tprocess = "{leaves(marker)}"\n\trequired = true\n'
    (repo / ".git" / "more").write_text(included, encoding="utf-8")
    git(repo, "config", "include.path", "more")
    for key in ("core.fsmonitor", "diff.external", "diff.demo.command", "diff.demo.textconv"):
        git(repo, "config", key, leaves(marker))
    hook = repo / ".git" / "hooks" / "post-index-change"
    hook.parent.mkdir(exist_ok=True)
    hook.write_text(f"#!/bin/sh\n{leaves(marker)}\n", encoding="utf-8", newline="")
    hook.chmod(0o755)
    (repo / "notes.txt").write_text("two\n", encoding="utf-8", newline="")
    (repo / "new.txt").write_text("new\n", encoding="utf-8", newline="")
    index = (repo / ".git" / "index").read_bytes()
    marker.unlink(missing_ok=True)

    assert changed(repo) == ["new.txt", "notes.txt"]
    assert "-one\n+two\n" in git_changes.read_diff(str(repo), "notes.txt")["diff"]
    assert "+new\n" in git_changes.read_diff(str(repo), "new.txt", untracked=True)["diff"]
    assert not marker.exists()
    assert (repo / ".git" / "index").read_bytes() == index
    assert plain_git_runs(repo, marker)


def test_a_filter_added_while_the_changes_are_read_does_not_run(repo, marker):
    with sealed.open_repo(str(repo), sealed.Limits(60)) as opened:
        plant_filter(repo, marker)
        (repo / ".gitattributes").write_text("* filter=demo\n", encoding="utf-8")
        (repo / "notes.txt").write_text("two\n", encoding="utf-8", newline="")
        assert opened.status(str(repo), (), 1000).data.startswith(b" M notes.txt\x00")
        assert opened.diff(("--numstat",), (), 1000)[:2] == (b"1\t1\tnotes.txt\n", 0)
        place = Path(opened._private)
        assert (place / "config").is_file()
    assert not marker.exists()
    assert not place.exists()
    assert plain_git_runs(repo, marker)


def test_a_very_long_setting_does_not_bring_the_programs_back(repo, marker):
    plant_filter(repo, marker)
    git(repo, "config", "core.fsmonitor", leaves(marker))
    long = "!" * 2100
    with open(repo / ".git" / "config", "a", encoding="utf-8") as config:
        config.write(f'[filter "z{long}"]\n\tclean = cat\n[diff "z{long}"]\n\tbinary = false\n')
        config.write(f'[core]\n\teol = "{long}{long}"\n')
    (repo / "notes.txt").write_text("two\n", encoding="utf-8", newline="")
    marker.unlink(missing_ok=True)
    assert changed(repo) == ["notes.txt"]
    assert not marker.exists()
    assert plain_git_runs(repo, marker)


# --------------------------------------------------------------------------- submodules


def with_submodule(tmp_path: Path, ignore: str = "") -> tuple[Path, Path]:
    root = tmp_path / "with-submodule"
    lib = commit_repo(root / "lib", {"lib.txt": "one\n"})
    commit_repo(root, {".gitmodules": f'[submodule "demo.lib"]\n\tpath = lib\n\turl = ./lib\n{ignore}'})
    return root, lib


def test_changes_inside_a_submodule_are_listed_and_its_programs_do_not_run(tmp_path, marker):
    root, lib = with_submodule(tmp_path)
    assert changed(root) == []
    plant_filter(lib, marker)
    git(root, "config", "diff.submodule", "diff")
    git(lib, "config", "diff.external", leaves(marker))

    (lib / "lib.txt").write_text("two\n", encoding="utf-8", newline="")
    assert changed(root) == ["lib"]
    inside = git_changes.read_diff(str(root), "lib")
    assert inside["status"] == "empty" and "inside this submodule" in inside["message"]
    (lib / "lib.txt").write_text("one\n", encoding="utf-8", newline="")
    assert changed(root) == []
    (lib / "new.txt").write_text("new\n", encoding="utf-8")
    assert changed(root) == ["lib"]
    assert not marker.exists()

    # Another commit is checked out. Making it runs the filter, which says nothing about reading.
    git(lib, "add", ".")
    git(lib, "commit", "--quiet", "-m", "second")
    marker.unlink(missing_ok=True)
    assert changed(root) == ["lib"]
    assert "+Subproject commit" in git_changes.read_diff(str(root), "lib")["diff"]
    assert not marker.exists()
    (lib / "lib.txt").write_text("two\n", encoding="utf-8", newline="")
    assert plain_git_runs(root, marker)


@pytest.mark.parametrize("in_configuration", [False, True])
@pytest.mark.parametrize(("ignore", "seen"), [
    ("none", [True, True, True]),
    ("untracked", [True, False, True]),
    ("dirty", [False, False, True]),
    ("all", [False, False, False]),
])
def test_the_choice_to_ignore_a_submodule_is_kept(tmp_path, ignore, seen, in_configuration):
    root, lib = with_submodule(tmp_path, f"\tignore = {'all' if in_configuration else ignore}\n")
    if in_configuration:
        git(root, "config", "submodule.demo.lib.ignore", ignore)
    found = []
    (lib / "lib.txt").write_text("two\n", encoding="utf-8", newline="")
    found.append(bool(changed(root)))
    git(lib, "checkout", "--quiet", ".")
    (lib / "new.txt").write_text("new\n", encoding="utf-8")
    found.append(bool(changed(root)))
    (lib / "new.txt").unlink()
    git(lib, "commit", "--quiet", "--allow-empty", "-m", "second")
    found.append(bool(changed(root)))
    assert found == seen


def test_the_choice_counts_as_well_when_its_file_was_deleted(tmp_path):
    root, lib = with_submodule(tmp_path, "\tignore = untracked\n")
    (lib / "new.txt").write_text("new\n", encoding="utf-8")
    (root / ".gitmodules").unlink()
    assert changed(root) == [".gitmodules"]
    git(root, "rm", "--quiet", "--cached", ".gitmodules")
    assert changed(root) == [".gitmodules"]


def test_submodules_inside_submodules_are_read_and_a_broken_one_hides_nothing(tmp_path):
    root = tmp_path / "outer"
    inner = commit_repo(root / "lib" / "inner", {"deep.txt": "one\n"})
    commit_repo(root / "lib", {"lib.txt": "one\n"})
    commit_repo(root, {"notes.txt": "one\n"})
    assert changed(root) == []
    (inner / "deep.txt").write_text("two\n", encoding="utf-8", newline="")
    assert changed(root) == ["lib"]

    (root / "lib" / ".git" / "HEAD").write_text("broken\n", encoding="utf-8")
    (root / "notes.txt").write_text("two\n", encoding="utf-8", newline="")
    assert " M notes.txt\x00" in git_changes.collect_changes(str(root))["porcelain"]


def test_a_submodule_path_cannot_lead_out_of_the_repository():
    assert sealed._is_below(b"lib") and sealed._is_below(b"libs/a..b")
    for path in (b"../other", b"lib/../../other", b"/other", b"lib//x", b"."):
        assert not sealed._is_below(path), path
    if os.name == "nt":
        assert not sealed._is_below(b"C:/other") and not sealed._is_below(b"..\\other")


def test_a_renamed_file_beside_a_submodule_keeps_its_origin(tmp_path):
    root, lib = with_submodule(tmp_path)
    (root / "old.txt").write_text("one\ntwo\nthree\n", encoding="utf-8", newline="")
    git(root, "add", ".")
    git(root, "commit", "--quiet", "-m", "second")
    git(root, "mv", "old.txt", "lib.md")
    (lib / "lib.txt").write_text("two\n", encoding="utf-8", newline="")
    porcelain = git_changes.collect_changes(str(root))["porcelain"]
    assert "R  lib.md\x00old.txt\x00" in porcelain and " M lib\x00" in porcelain


# --------------------------------------------------------------------------- where it looks


def test_a_repository_cannot_choose_another_folder_as_its_working_folder(tmp_path, repo):
    elsewhere = tmp_path / "private"
    elsewhere.mkdir()
    (elsewhere / "notes.txt").write_text("private\n", encoding="utf-8")
    git(repo, "config", "core.worktree", str(elsewhere))
    for ask in (
        lambda: git_changes.collect_changes(str(repo)),
        lambda: git_changes.read_diff(str(repo), "notes.txt"),
    ):
        with pytest.raises(git_changes.GitError) as refused:
            ask()
        assert refused.value.code == "git_other_work_tree"
    assert git_changes.read_diff(str(elsewhere), "notes.txt")["status"] == "not_repo"
    assert file_tree.describe_git_status(str(repo))["status"] == "not_a_repo"
    git(repo, "config", "core.worktree", "..")
    assert changed(repo) == []


def test_a_bare_repository_kept_as_files_is_not_used(repo, marker):
    store = repo / "store"
    store.mkdir()
    git(store, "init", "--quiet", "--bare")
    for key, value in (("core.bare", "false"), ("core.worktree", "."), ("core.fsmonitor", leaves(marker))):
        git(store, "config", key, value)
    assert git_changes.collect_changes(str(store))["status"] == "not_repo"
    assert not marker.exists()


def test_a_missing_object_is_not_fetched_through_a_program_of_the_repository(repo, marker):
    blob = git(repo, "rev-parse", "HEAD:notes.txt").decode().strip()
    lost = repo / ".git" / "objects" / blob[:2] / blob[2:]
    lost.chmod(0o666)
    lost.unlink()
    for key, value in (
        ("core.repositoryformatversion", "1"),
        ("extensions.partialClone", "origin"),
        ("remote.origin.promisor", "true"),
        ("remote.origin.url", f"ext::sh -c touch% {marker.as_posix()}"),
        ("protocol.ext.allow", "always"),
    ):
        git(repo, "config", key, value)
    (repo / "notes.txt").write_text("two\n", encoding="utf-8", newline="")
    # Still listed, but without counts: git cannot read what the file was.
    payload = git_changes.collect_changes(str(repo))
    assert (payload["porcelain"], payload["numstat"]) == (" M notes.txt\x00", "")
    with pytest.raises(git_changes.GitError):
        git_changes.read_diff(str(repo), "notes.txt")
    assert not marker.exists()
    assert plain_git_runs(repo, marker, "diff")


def test_git_is_only_taken_from_an_absolute_folder_of_the_search_path(tmp_path, monkeypatch):
    name = "git.exe" if os.name == "nt" else "git"
    here, installed = tmp_path / "here", tmp_path / "installed"
    for folder in (here, installed):
        folder.mkdir()
        (folder / name).write_bytes(b"")
        (folder / name).chmod(0o755)
    monkeypatch.chdir(here)
    monkeypatch.setenv("PATH", os.pathsep.join(["", ".", str(installed)]))
    assert Path(sealed.find_git()) == installed / name
    monkeypatch.setenv("PATH", os.pathsep.join(["", "."]))
    with pytest.raises(sealed.GitFailure) as missing:
        sealed.find_git()
    assert missing.value.kind == sealed.NOT_INSTALLED


# --------------------------------------------------------------------------- what keeps working


def test_a_filter_of_the_user_keeps_working(tmp_path, user_config, marker):
    (tmp_path / "work").write_text('[filter "digits"]\n\tclean = tr a-j 0-9\n', encoding="utf-8")
    user_config.write_text(
        '[filter "upper"]\n\tclean = tr a-z A-Z\n\tsmudge = tr A-Z a-z\n\trequired = true\n'
        '[includeIf "gitdir:with-filters/"]\n\tpath = work\n',
        encoding="utf-8",
    )
    attributes = "*.up filter=upper\n*.dig filter=digits\n"
    root = commit_repo(tmp_path / "with-filters", {".gitattributes": attributes, "a.up": "abc\n", "b.dig": "abc\n"})
    git(root, "config", "filter.upper.clean", f"{leaves(marker)}; cat")
    git(root, "config", "filter.digits.process", leaves(marker))
    for name in ("a.up", "b.dig"):
        (root / name).write_text("abc\n", encoding="utf-8", newline="")
    assert changed(root) == []
    (root / "a.up").write_text("abd\n", encoding="utf-8", newline="")
    assert changed(root) == ["a.up"]
    assert "-ABC\n+ABD\n" in git_changes.read_diff(str(root), "a.up")["diff"]
    assert not marker.exists()
    assert plain_git_runs(root, marker)


def test_a_filter_that_cannot_run_twice_at_once_hides_no_changes(tmp_path, user_config):
    """Git LFS fails when two of its processes store the same file at the same moment."""
    lock = (tmp_path / "lock").as_posix()
    clean = f"mkdir '{lock}' && sleep 1 && cat && rmdir '{lock}'"
    user_config.write_text(f'[filter "alone"]\n\tclean = "{clean}"\n\trequired = true\n', encoding="utf-8")
    root = commit_repo(tmp_path / "with-alone", {".gitattributes": "*.bin filter=alone\n", "a.bin": "one\n"})
    # Of the same size, so that ``status`` has to run the filter as well to see a change.
    (root / "a.bin").write_bytes(b"two\n")
    answer = git_changes.collect_changes(str(root))
    assert answer["porcelain"] == " M a.bin\x00"
    assert answer["numstat"] == "1\t1\ta.bin\x00"


def test_the_settings_and_layout_of_a_repository_still_count(tmp_path):
    root = tmp_path / "layout"
    (root / "web").mkdir(parents=True)
    git(root, "init", "--quiet", "--initial-branch=main", "--object-format=sha256")
    (root / "web" / "app.ts").write_bytes(b"one\n")
    (root / "web" / "lines.txt").write_bytes(b"one\r\ntwo\r\n")
    git(root, "-c", "core.autocrlf=true", "add", ".")
    git(root, "commit", "--quiet", "-m", "first")
    git(root, "update-index", "--split-index")
    (root / ".git" / "info").mkdir(exist_ok=True)
    (root / ".git" / "info" / "exclude").write_text("*.log", encoding="utf-8")
    (root / ".git" / "info" / "attributes").write_text("*.ts diff=demo\n", encoding="utf-8")
    ignored = tmp_path / "ignored; #1"
    ignored.write_text("*.tmp\n", encoding="utf-8")
    for key, value in (
        ("core.excludesFile", str(ignored)),
        ("core.autocrlf", "true"),
        ("diff.noprefix", "true"),
        ("diff.demo.binary", "true"),
    ):
        git(root, "config", key, value)
    (root / "web" / "lines.txt").write_bytes(b"one\r\ntwo\r\n")
    (root / "web" / "app.ts").write_bytes(b"two\n")
    for name in ("a.log", "b.tmp", "c.txt"):
        (root / "web" / name).write_text("demo\n", encoding="utf-8")
    assert changed(root) == ["web/app.ts", "web/c.txt"]
    diff = git_changes.read_diff(str(root), "web/app.ts")["diff"]
    assert "diff --git web/app.ts web/app.ts" in diff and "Binary files" in diff
    below = file_tree.describe_git_status(str(root / "web"))["entries"]
    assert sorted(entry["path"] for entry in below) == ["app.ts", "c.txt"]

    git(root, "worktree", "add", "--quiet", "../other")
    other = tmp_path / "other"
    assert changed(other) == []
    (other / "web" / "app.ts").write_bytes(b"two\n")
    assert changed(other) == ["web/app.ts"]
    assert git_changes.collect_changes(str(other))["branch"] == "other"


def test_the_sealed_directory_is_never_listed_as_a_change(repo, monkeypatch):
    inside = repo / "tmp"
    inside.mkdir()
    monkeypatch.setattr(sealed.tempfile, "tempdir", str(inside))
    assert changed(repo) == []
    (inside / "own.txt").write_text("one\n", encoding="utf-8")
    assert "?? tmp/own.txt\x00" == git_changes.collect_changes(str(repo))["porcelain"]


# --------------------------------------------------------------------------- limits


def test_only_the_shared_index_in_use_is_copied_and_within_the_limit(repo):
    git(repo, "update-index", "--split-index")
    for digit in "012":
        with open(repo / ".git" / f"sharedindex.{digit * 40}", "wb") as decoy:
            decoy.truncate(400 * 1024 * 1024)
    with sealed.open_repo(str(repo), sealed.Limits(60)) as opened:
        copied = [path.stat().st_size for path in Path(opened._private).glob("sharedindex.*")]
        assert len(copied) == 1 and copied[0] < 10_000
        assert opened.status(str(repo), (), 1000).data == b""
    with pytest.raises(sealed.GitFailure) as refused:
        with sealed.open_repo(str(repo), sealed.Limits(60, room=copied[0])):
            pass
    assert refused.value.kind == sealed.FAILED


def test_a_repository_can_only_name_plain_files_of_rules(tmp_path, repo):
    """Git reads the files of rules that the settings name without a limit."""
    (repo / "rules").write_text("*.log\n", encoding="utf-8")
    (repo / "a.log").write_text("demo\n", encoding="utf-8")
    git(repo, "config", "core.excludesFile", "rules")
    assert changed(repo) == ["rules"]
    with open(tmp_path / "large", "wb") as large:
        large.truncate(sealed.MAX_RULES_BYTES + 1)
    unreadable = ("/dev/zero", r"\\192.0.2.1\share\rules", "//192.0.2.1/share/rules")
    for named in (*unreadable, str(tmp_path / "large"), str(tmp_path)):
        git(repo, "config", "core.excludesFile", named)
        git(repo, "config", "core.attributesFile", named)
        with sealed.open_repo(str(repo), sealed.Limits(60)) as opened:
            config = (Path(opened._private) / "config").read_bytes()
        assert b"excludesfile" not in config and b"attributesfile" not in config, named


def git_readers() -> "set[threading.Thread]":
    """The threads that read from git. Each lives as long as git or a program it started does."""
    return {thread for thread in threading.enumerate() if thread.name == "iris-git-read"}


def test_a_program_that_never_ends_is_given_up(tmp_path, repo, user_config):
    release = tmp_path / "release"
    # Ends by itself after a while, should the test not get to release it.
    slow = f"n=0; while [ ! -e '{release.as_posix()}' ] && [ $n -lt 150 ]; do n=$((n+1)); sleep 0.1; done"
    user_config.write_text(f'[filter "slow"]\n\tclean = "{slow}"\n', encoding="utf-8")
    (repo / ".gitattributes").write_text("*.txt filter=slow\n", encoding="utf-8")
    (repo / "notes.txt").write_text("two\n", encoding="utf-8", newline="")
    before = git_readers()
    started = time.monotonic()
    try:
        with pytest.raises(sealed.GitFailure) as given_up:
            with sealed.open_repo(str(repo), sealed.Limits(3)) as opened:
                opened.diff((), (), 1000)
        assert given_up.value.kind == sealed.TIMED_OUT
        assert time.monotonic() - started < 10
    finally:
        # The program can outlive git. It is gone before the next test starts.
        release.touch()
        for thread in git_readers() - before:
            thread.join(10)
    assert not git_readers() - before


def test_a_long_answer_is_cut_and_git_is_stopped(repo):
    for n in range(200):
        (repo / f"new-{n:03}.txt").write_text("new\n", encoding="utf-8")
    before = git_readers()
    with sealed.open_repo(str(repo), sealed.Limits(60)) as opened:
        output = opened.status(str(repo), (), 100)
    assert output.truncated and output.data.endswith(b"\x00") and len(output.data) <= 100
    assert not git_readers() - before


def test_a_change_right_after_staging_is_not_missed(repo):
    staged = (repo / ".git" / "index").stat().st_mtime_ns
    (repo / "notes.txt").write_text("two\n", encoding="utf-8", newline="")
    os.utime(repo / "notes.txt", ns=(staged, staged))
    time.sleep(0.02)
    with sealed.open_repo(str(repo), sealed.Limits(60)) as opened:
        assert (Path(opened._private) / "index").stat().st_mtime_ns == staged
    assert changed(repo) == ["notes.txt"]


def test_a_setting_is_written_so_that_it_stays_one_setting(tmp_path):
    entries = [
        b'core.excludesfile\n~/a "b" \\ c; #d',
        b'diff.a"]\\.b.xfuncname\n^x\n[filter "demo"]\n\tclean = touch ran\r',
        b"diff.demo.binary",
        b"core.eol\n",
    ]
    settings = [sealed._setting(False, entry) for entry in entries]
    assert all(setting.is_kept() for setting in settings)
    file = tmp_path / "config"
    file.write_bytes(b"".join(sealed._config_file_entry(s.key, s.value) for s in settings))
    assert git(tmp_path, "config", "--list", "-z", "--file", str(file)) == b"".join(e + b"\x00" for e in entries)
    assert sealed._setting(True, b"filter.lfs.process\nx").is_kept()
    for key in (
        "filter.lfs.process", "diff.demo.command", "diff.demo.textconv", "diff.external", "core.fsmonitor",
        "core.hookspath", "core.worktree", "core.sshcommand", "include.path", "lfs.extension.demo.clean",
    ):
        assert not sealed._setting(False, f"{key}\nx".encode()).is_kept(), key


def test_the_app_keeps_the_same_settings():
    """The desktop app does the same for its own computer. The two lists must not drift apart."""
    source = Path(__file__).resolve().parents[3] / "src-tauri" / "src" / "sealed_git.rs"
    if not source.is_file():
        pytest.skip("only in a checkout of Iris")
    text = source.read_text(encoding="utf-8")
    listed = text.partition("const KEPT_SETTINGS: &[&str] = &[")[2].partition("];")[0]
    assert {line.strip(' ",\r\n') for line in listed.splitlines() if line.strip()} == {
        key.decode() for key in sealed.KEPT_SETTINGS
    }


@pytest.mark.skipif(os.name == "nt", reason="Windows allows neither such names nor plain links")
def test_odd_names_and_links_on_unix(tmp_path, marker):
    root = commit_repo(tmp_path / ("demo\n" + "0" * 40), {"notes.txt": "one\n"})
    (root / "notes.txt").write_text("two\n", encoding="utf-8")
    assert changed(root) == ["notes.txt"]
    plant_filter(root, marker)
    store = tmp_path / "config\nstore"
    (root / ".git").rename(store)
    (root / ".git").write_text(f"gitdir: {store}\n", encoding="utf-8")
    assert changed(root) == ["notes.txt"]
    assert not marker.exists()

    # An index that is a link could lead to a file without an end.
    (store / "index").rename(tmp_path / "index")
    (store / "index").symlink_to(tmp_path / "index")
    with pytest.raises(git_changes.GitError):
        git_changes.collect_changes(str(root))


# --------------------------------------------------------------------------- launcher, HEAD fast path, spawn counts, concurrency


def _touch_exec(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"stub")
    path.chmod(0o755)
    return path


def _git_subcommand(argv: tuple[str, ...]) -> str:
    """Extract the git subcommand from argv (skipping leading ``-c k=v`` pairs)."""
    idx = 1
    while idx < len(argv):
        if argv[idx] == "-c":
            idx += 2
            continue
        return argv[idx]
    return ""


@pytest.mark.skipif(os.name != "nt", reason="Windows Git for Windows launcher resolution")
def test_find_git_resolves_windows_launcher_safely(tmp_path, monkeypatch):
    git_root = tmp_path / "Git"
    launcher = _touch_exec(git_root / "cmd" / "git.exe")
    real_mingw = _touch_exec(git_root / "mingw64" / "bin" / "git.exe")

    # Resolves Git/cmd/git.exe directly to sibling mingw64/bin/git.exe and skips relative/UNC entries.
    decoy_cwd = tmp_path / "repo-cwd"
    _touch_exec(decoy_cwd / "git.exe")
    (decoy_cwd / "git.cmd").write_text("@echo decoy\r\n", encoding="utf-8")
    monkeypatch.chdir(decoy_cwd)
    monkeypatch.setenv(
        "PATH",
        os.pathsep.join(["", ".", r"\tools", r"\\127.0.0.1\share\bin", "//127.0.0.1/share/bin", f'"{launcher.parent}"']),
    )
    assert Path(sealed.find_git()) == real_mingw

    # Falls back to ucrt64/mingw32 flavors when mingw64 is absent.
    real_mingw.unlink()
    real_ucrt = _touch_exec(git_root / "ucrt64" / "bin" / "git.exe")
    monkeypatch.setenv("PATH", str(launcher.parent))
    assert Path(sealed.find_git()) == real_ucrt

    # Respects an earlier custom git.exe on PATH instead of jumping to Git/cmd.
    custom = _touch_exec(tmp_path / "custom" / "bin" / "git.exe")
    monkeypatch.setenv("PATH", os.pathsep.join([str(custom.parent), str(launcher.parent)]))
    assert Path(sealed.find_git()) == custom

    # Respects an earlier non-.exe wrapper (git.cmd) by not rewriting a later cmd/git.exe launcher.
    wrapper_dir = tmp_path / "wrappers"
    wrapper_dir.mkdir()
    (wrapper_dir / "git.cmd").write_text("@echo wrapper\r\n", encoding="utf-8")
    monkeypatch.setenv("PATH", os.pathsep.join([str(wrapper_dir), str(launcher.parent)]))
    assert Path(sealed.find_git()) == launcher

    # When launcher itself is a symlink (or reparse point), do not rewrite to sibling flavor.
    monkeypatch.setattr(sealed, "is_link_status", lambda _info: True)
    monkeypatch.setenv("PATH", str(launcher.parent) + os.pathsep)
    assert Path(sealed.find_git()) == launcher

    # When check() rejects a link leading away, skip that PATH entry cleanly.
    monkeypatch.undo()
    monkeypatch.setenv("PATH", os.pathsep.join([str(launcher.parent), str(custom.parent)]))
    orig_check = sealed.check

    def block_launcher(path: str) -> None:
        if str(launcher.parent).casefold() in path.casefold():
            raise sealed.LeadsAway("leads away")
        orig_check(path)

    monkeypatch.setattr(sealed, "check", block_launcher)
    assert Path(sealed.find_git()) == custom


def test_find_git_posix_mode_skips_windows_launcher_rewrite(tmp_path, monkeypatch):
    cmd_dir = tmp_path / "Git" / "cmd"
    posix_git = _touch_exec(cmd_dir / "git")
    _touch_exec(tmp_path / "Git" / "mingw64" / "bin" / "git.exe")
    monkeypatch.setattr(sealed.os, "name", "posix")
    monkeypatch.setenv("PATH", os.pathsep.join(["", ".", str(cmd_dir)]))
    assert os.path.normcase(sealed.find_git()) == os.path.normcase(str(posix_git))


def test_branch_fast_path_handles_edge_cases_and_fallbacks(tmp_path, monkeypatch):
    # 1. Slashed branch, packed-refs, unborn branch, detached HEAD, linked worktree.
    slashed = commit_repo(tmp_path / "slashed", {"notes.txt": "one\n"})
    git(slashed, "checkout", "--quiet", "-b", "feat/sub/topic-1")
    git(slashed, "pack-refs", "--all")
    unborn = tmp_path / "unborn"
    unborn.mkdir()
    git(unborn, "init", "--quiet", "--initial-branch=main")
    detached = commit_repo(tmp_path / "detached", {"notes.txt": "one\n"})
    git(detached, "checkout", "--quiet", "--detach", "HEAD")
    wt = tmp_path / "worktree-branch"
    git(slashed, "worktree", "add", "--quiet", "-b", "wt/branch", str(wt))

    spawned: list[str] = []
    orig_popen = sealed.subprocess.Popen

    def spy_popen(cmd, *args, **kwargs):
        spawned.append(_git_subcommand(tuple(cmd)))
        return orig_popen(cmd, *args, **kwargs)

    monkeypatch.setattr(sealed.subprocess, "Popen", spy_popen)
    for root, expected in (
        (slashed, "feat/sub/topic-1"),
        (unborn, "main"),
        (detached, None),
        (wt, "wt/branch"),
    ):
        spawned.clear()
        payload = git_changes.collect_changes(str(root))
        assert payload["status"] == "ok"
        assert payload["branch"] == expected, (root.name, payload["branch"])
        assert "symbolic-ref" not in spawned, (root.name, spawned)

    # 2. Fallback conditions: reftable, non-files refstorage, malformed/non-heads HEAD, symlinked HEAD.
    git_dir = slashed / ".git"
    assert sealed._read_head_branch(str(git_dir), str(git_dir), []) == "feat/sub/topic-1"

    # Non-files extensions.refstorage forces fallback.
    reftable_setting = [sealed.Setting(False, b"extensions.refstorage", b"reftable")]
    assert sealed._read_head_branch(str(git_dir), str(git_dir), reftable_setting) is None

    # Presence of a reftable folder forces fallback.
    fake_git_dir = tmp_path / "fake-git"
    fake_git_dir.mkdir()
    (fake_git_dir / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    assert sealed._read_head_branch(str(fake_git_dir), str(fake_git_dir), []) == "main"
    (fake_git_dir / "reftable").mkdir()
    assert sealed._read_head_branch(str(fake_git_dir), str(fake_git_dir), []) is None
    (fake_git_dir / "reftable").rmdir()

    # Malformed / non-heads / wrong-length OID HEAD forces fallback.
    for bad_head in (
        "ref: refs/tags/v1\n",
        "ref: refs/heads/bad..name\n",
        "ref: refs/heads/bad name\n",
        "ref: refs/heads/bad.lock\n",
        "ref: refs/heads/foo.lock/bar\n",
        "ref: refs/heads/@\n",
        "ref: refs/heads/main \n",
        "ref: refs/heads/main\n\n",
        "ref: refs/heads/main\x00extra\n",
        "ref: refs/heads/main\nextra\n",
        "not-an-oid\n",
    ):
        (fake_git_dir / "HEAD").write_text(bad_head, encoding="utf-8")
        assert sealed._read_head_branch(str(fake_git_dir), str(fake_git_dir), []) is None, bad_head

    # Symlinked HEAD forces fallback to git symbolic-ref (and repo.branch() still succeeds).
    (fake_git_dir / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    monkeypatch.setattr(sealed, "is_link_status", lambda _info: True)
    assert sealed._read_head_branch(str(fake_git_dir), str(fake_git_dir), []) is None
    spawned.clear()
    payload = git_changes.collect_changes(str(slashed))
    assert payload["status"] == "ok" and payload["branch"] == "feat/sub/topic-1"
    assert "symbolic-ref" in spawned


def test_spawn_count_is_reduced_for_changes_diff_and_status(tmp_path, monkeypatch):
    """Count-based regression gate: holds deduplicated ls-files, HEAD fast path, and check-ignore."""
    (tmp_path / "demo-app" / "src").mkdir(parents=True)
    root = commit_repo(tmp_path / "demo-app", {"src/app.ts": "one\n", ".gitignore": "ignored_dir/\nnode_modules/\n"})
    (root / "src" / "app.ts").write_text("two\n", encoding="utf-8")
    for idx in range(4):
        leaf = root / f"untracked_{idx}" / "mid" / "leaf"
        leaf.mkdir(parents=True)
        (leaf / f"f{idx}.txt").write_text("new\n", encoding="utf-8")
    (root / "ignored_dir" / "a" / "b").mkdir(parents=True)
    (root / "ignored_dir" / "a" / "b" / "x.txt").write_text("ignored\n", encoding="utf-8")

    spawned: list[str] = []
    orig_popen = sealed.subprocess.Popen

    def spy_popen(cmd, *args, **kwargs):
        spawned.append(_git_subcommand(tuple(cmd)))
        return orig_popen(cmd, *args, **kwargs)

    monkeypatch.setattr(sealed.subprocess, "Popen", spy_popen)

    # 1. collect_changes: <= 6 spawns on Windows (was 11), <= 5 on POSIX (was 6).
    spawned.clear()
    changes = git_changes.collect_changes(str(root))
    assert changes["status"] == "ok" and changes["branch"] == "main"
    assert "symbolic-ref" not in spawned
    assert spawned.count("ls-files") <= 1, spawned
    assert spawned.count("check-ignore") == 0, spawned
    assert len(spawned) <= (6 if os.name == "nt" else 5), spawned

    # 2. read_diff: <= 5 spawns on Windows (was 8), <= 3 on POSIX.
    spawned.clear()
    diff = git_changes.read_diff(str(root), "src/app.ts")
    assert diff["status"] == "ok" and "+two" in diff["diff"]
    assert len(spawned) <= (5 if os.name == "nt" else 3), spawned

    # 3. describe_git_status (root and subfolder): <= 5 spawns on Windows (was 9), <= 4 on POSIX.
    for target in (root, root / "src"):
        spawned.clear()
        status = file_tree.describe_git_status(str(target))
        assert status["status"] == "ok"
        assert spawned.count("ls-files") <= 1, spawned
        assert len(spawned) <= (5 if os.name == "nt" else 4), spawned

    # 4. Large ignored tree (> _FAST_SCAN_LIMIT dirs) + deep untracked dirs: at most 1 check-ignore.
    if os.name == "nt":
        nm = root / "node_modules"
        for idx in range(sealed._FAST_SCAN_LIMIT + 20):
            (nm / f"pkg_{idx:03d}").mkdir(parents=True)
        spawned.clear()
        assert file_tree.describe_git_status(str(root))["status"] == "ok"
        assert spawned.count("check-ignore") == 1, spawned

    # 5. Non-repo folder: only 1 rev-parse spawn (never overlaps config --list).
    plain = tmp_path / "not-a-repo"
    plain.mkdir()
    spawned.clear()
    assert git_changes.collect_changes(str(plain))["status"] == "not_repo"
    assert spawned == ["rev-parse"], spawned


def test_hostile_config_and_concurrent_calls_stay_sealed(repo, marker):
    plant_filter(repo, marker)
    for key in ("core.fsmonitor", "core.sshCommand", "diff.external", "filter.demo.process"):
        git(repo, "config", key, leaves(marker))
    (repo / "notes.txt").write_text("two\n", encoding="utf-8", newline="")
    marker.unlink(missing_ok=True)

    from concurrent.futures import ThreadPoolExecutor

    def run_all(_idx: int):
        c = git_changes.collect_changes(str(repo))
        d = git_changes.read_diff(str(repo), "notes.txt")
        s = file_tree.describe_git_status(str(repo))
        return c, d, s

    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(run_all, range(6)))
    first = results[0]
    for res in results[1:]:
        assert res == first
    assert first[0]["status"] == "ok" and first[0]["branch"] == "main"
    assert "+two" in first[1]["diff"]
    assert first[2]["status"] == "ok"
    assert not marker.exists()


def test_untracked_line_counting_deduplicates_parent_checks_safely(tmp_path, monkeypatch):
    root = commit_repo(tmp_path / "demo-app", {"README.md": "# Demo\n"})
    for sub in ("alpha", "beta"):
        (root / sub).mkdir()
        for idx in range(5):
            (root / sub / f"f{idx}.txt").write_text("a\nb\n", encoding="utf-8")

    checked: list[str] = []
    orig_check = git_changes.check

    def spy_check(path: str) -> None:
        checked.append(path)
        orig_check(path)

    monkeypatch.setattr(git_changes, "check", spy_check)
    payload = git_changes.collect_changes(str(root))
    assert payload["status"] == "ok"
    assert len(payload["untracked_lines"]) == 10
    assert all(count == 2 for count in payload["untracked_lines"].values())
    # 1 check in usable_folder + 2 unique parent dirs (alpha, beta), not 10 per-file checks.
    parent_checks = [p for p in checked if os.path.basename(p) in ("alpha", "beta")]
    assert len(parent_checks) == 2, parent_checks
