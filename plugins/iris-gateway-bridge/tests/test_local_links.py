"""Links and git files that lead to another computer, for every route that looks into folders.

No test names a share in a link that exists: ``REFUSED_TARGET`` is refused by the same rule, and
nothing in Windows has that name. Not even a test that fails, and lets Windows follow the link,
contacts a server. The spellings of a share are only judged as text."""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import random
import shutil
import subprocess
import sys
import threading
import time
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

REFUSED_TARGET = "\\\\?\\GLOBALROOT\\iris-test\\docs"
SHARES = (
    r"\\127.0.0.1\share\docs",
    "//127.0.0.1/share/docs",
    r"/\127.0.0.1\share\docs",
    r"\/127.0.0.1\share\docs",
    r"\\?\UNC\127.0.0.1\share\docs",
    "//?/UNC/127.0.0.1/share/docs",
    "/??/UNC/127.0.0.1/share/docs",
    r"\??\UNC\127.0.0.1\share\docs",
    r"\\.\UNC\127.0.0.1\share\docs",
    r"\\?\C:\..\UNC\127.0.0.1\share\docs",
    "C:/docs/../../??/UNC/127.0.0.1/share/docs",
)

windows = pytest.mark.skipif(os.name != "nt", reason="only Windows signs in where a link leads")
needs_git = pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")


def _load(name: str):
    """The module inside a package of its own, as the gateway loads it."""
    if "iris_links_test" not in sys.modules:
        package = types.ModuleType("iris_links_test")
        package.__path__ = [str(Path(__file__).resolve().parents[1])]
        sys.modules[package.__name__] = package
    return importlib.import_module(f"iris_links_test.{name}")


ll = _load("local_links")
at = _load("attachments")
fp = _load("file_preview")
ft = _load("file_tree")
fd = _load("folders")
gc = _load("git_changes")
sg = _load("sealed_git")
sf = _load("secret_files")


class OpenAdapter:
    def _check_auth(self, request):
        return None


def _ask(handler, **query):
    response = asyncio.run(handler(OpenAdapter(), SimpleNamespace(query=query)))
    raw = getattr(response, "text", None)
    return response.status, json.loads(raw if isinstance(raw, str) else response.body.decode("utf-8"))


def _link(text, path, folder=False):
    try:
        os.symlink(text, path, target_is_directory=folder)
    except OSError:
        pytest.skip("this account may not create links")


def _junction(folder, path):
    import _winapi

    _winapi.CreateJunction(str(folder), str(path))


@pytest.fixture
def project(tmp_path):
    """A folder with a file, a folder and a link to each, and two links that lead away."""
    root = tmp_path / "demo-app"
    (root / "docs").mkdir(parents=True)
    (root / "notes.md").write_bytes(b"notes")
    _link("notes.md", root / "same.md")
    _link("docs", root / "same-docs", True)
    _link(REFUSED_TARGET, root / "away.md")
    _link(REFUSED_TARGET, root / "away-docs", True)
    return root


# --------------------------------------------------------------------------- the rule


@windows
@pytest.mark.parametrize("text", SHARES)
def test_a_share_is_known_by_its_text_in_every_spelling(text, tmp_path):
    assert ll.names_elsewhere(text)
    with pytest.raises(ll.LeadsAway):
        ll.named_by(str(tmp_path), text)


@windows
def test_a_path_on_this_computer_is_not_taken_for_a_share(tmp_path):
    for text in ("docs", "../docs", "C:\\docs", "C:/docs/..", "/docs", "a//b", str(tmp_path)):
        assert not ll.names_elsewhere(text), text
    assert ll.named_by(str(tmp_path), "../x") == str(tmp_path.parent / "x")
    assert ll.named_by("\\\\?\\" + str(tmp_path), "../x") == str(tmp_path.parent / "x")


def _agrees_with_windows(path) -> bool:
    try:
        real = os.path.realpath(path, strict=True)
    except OSError:
        return False
    ends = ["\\".join([end.drive, *end.names]) for end in ll._follow(str(path))]
    assert ll.exact(real).casefold() in [end.casefold() for end in ends], path
    return True


@windows
def test_links_made_at_random_lead_where_windows_says(tmp_path):
    pick, compared = random.Random(7), 0
    for turn in range(12):
        root = tmp_path / str(turn)
        root.mkdir()
        folders, links = [root], []
        for name in "abcd":
            folder = pick.choice(folders) / name
            folder.mkdir()
            (folder / "f").write_text("x", encoding="utf-8")
            folders.append(folder)
        for number in range(12):
            target, link = pick.choice(folders), pick.choice(folders) / f"l{number}"
            if pick.random() < 0.3:
                _junction(target, link)
            else:
                depth = len(link.parent.relative_to(root).parts)
                up = "..\\" * max(0, depth + pick.choice((-1, 0, 0, 1)))
                below = "" if target == root else str(target.relative_to(root))
                text = pick.choice(("", ".\\", ".\\\\", "f\\..\\")) + up + below
                _link(text.rstrip("\\") or ".", link, True)
            links.append(link)
            # One that leads above the test's folder is compared, but nothing is made through it.
            if link.is_dir() and link.resolve().is_relative_to(root.resolve()):
                folders.append(link)
        for link in links:
            compared += sum(_agrees_with_windows(link / name) for name in ("", "f", "l0", "l3", "l7/f"))
    assert compared > 100


@windows
def test_a_link_that_leads_away_is_refused_wherever_it_is_on_the_way(project):
    _link("docs\\..\\away.md", project / "again.md")
    _link("..\\away-docs", project / "docs" / "up", True)
    _junction(project / "docs", project / "junction")
    for name in ("away.md", "away-docs", "again.md", "away-docs/x", "docs/up", "junction/up/x", "away.md:part"):
        with pytest.raises(ll.LeadsAway):
            ll.check(str(project / name))
    for name in ("same.md", "same-docs", "junction", "missing/x", "notes.md/x"):
        ll.check(str(project / name))


@windows
def test_a_folder_that_may_not_be_examined_is_passed(tmp_path, monkeypatch):
    (tmp_path / "docs").mkdir()
    lstat = os.lstat

    def refuse(path, *args, **kwargs):
        if str(path).endswith("docs"):
            raise PermissionError(13, "Access is denied")
        return lstat(path, *args, **kwargs)

    monkeypatch.setattr(ll.os, "lstat", refuse)
    ll.check(str(tmp_path / "docs" / "x"))


@windows
def test_a_name_that_ends_in_a_dot_is_not_taken_for_the_link_beside_it(tmp_path):
    with open(ll.exact(str(tmp_path)) + "\\x.", "wb") as handle:
        handle.write(b"plain")
    _link(REFUSED_TARGET, tmp_path / "x", True)
    entries, _ = ft.list_entries(str(tmp_path))
    assert [(e["name"], e["kind"], e["size"]) for e in entries] == [("x", "folder", None), ("x.", "file", 5)]
    os.unlink(ll.exact(str(tmp_path)) + "\\x.")


# --------------------------------------------------------------------------- lists and searches


@windows
def test_the_file_tree_names_a_link_that_leads_away_and_does_not_open_it(project):
    status, body = _ask(ft.handle_tree, path=str(project))
    assert status == 200
    assert [(e["name"], e["kind"], e["size"]) for e in body["entries"]] == [
        ("away-docs", "folder", None),
        ("docs", "folder", None),
        ("same-docs", "folder", None),
        ("away.md", "file", None),
        ("notes.md", "file", 5),
        ("same.md", "file", 5),
    ]
    status, body = _ask(ft.handle_tree, path=str(project / "away-docs"))
    assert status == 400 and "network share" in body["error"]["message"]


@windows
@pytest.mark.parametrize("share", SHARES)
def test_no_route_opens_a_share_in_any_spelling(share, tmp_path, monkeypatch):
    looked_up = []

    def watch(place, name):
        original = getattr(place, name)

        def ask(path, *args, **kwargs):
            if "127.0.0.1" in os.fspath(path):
                looked_up.append((name, path))
                raise FileNotFoundError(path)
            return original(path, *args, **kwargs)

        monkeypatch.setattr(place, name, ask)

    for name in ("stat", "lstat", "scandir"):
        watch(os, name)
    for name in ("realpath", "isdir", "isfile"):
        watch(os.path, name)
    asked = [
        lambda: ft.resolve_folder(share),
        lambda: fp.resolve_target(share),
        lambda: fp.resolve_target("notes.md", share),
        lambda: at.search_files(share),
        lambda: at._validate_media_path(share + "/plot.png"),
        lambda: at.delete_upload(share + "/iris_x", str(tmp_path)),
    ]
    refusals = (ft.TreeError, fp.PreviewError, at.AttachmentError)
    for ask in asked:
        with pytest.raises(refusals):
            ask()
    assert gc.usable_folder(share) is None
    assert not looked_up


@windows
def test_the_search_names_a_link_that_leads_away_and_does_not_open_it(project):
    found, _, _ = at.search_files(str(project))
    assert [(e["path"], e["size"]) for e in found] == [
        ("away-docs", None),
        ("docs", None),
        ("same-docs", None),
        ("away.md", None),
        ("notes.md", 5),
        ("same.md", 5),
    ]
    with pytest.raises(at.AttachmentError) as refused:
        at.search_files(str(project / "away-docs"))
    assert refused.value.code == "network_path"


def test_the_search_names_folders_that_hold_keys_and_does_not_enter_them(tmp_path, link_in_place_of):
    root = tmp_path / "demo-app"
    for name in (".ssh", ".aws", ".gnupg", ".kube", ".docker", "docs/.SSH", "docs/ssh"):
        (root / name / "nested").mkdir(parents=True)
        (root / name / "nested" / "demo-key").write_text("invented", encoding="utf-8")
    found, _, _ = at.search_files(str(root), ".ssh", show_hidden=True)
    assert [entry["path"] for entry in found] == [".ssh", "docs/.SSH"]
    found, _, _ = at.search_files(str(root), "demo-key", show_hidden=True)
    assert [entry["path"] for entry in found] == ["docs/ssh/nested/demo-key"]

    link_in_place_of(root / "plain-name", root / ".ssh")
    for name in (".ssh", ".aws/nested", "docs/.SSH", "docs/../.kube", "plain-name", "plain-name/nested"):
        with pytest.raises(at.AttachmentError) as refused:
            at.search_files(f"{root}/{name}", show_hidden=True)
        assert (refused.value.status, refused.value.code) == (403, "path_denied"), name


@windows
def test_the_folder_browser_does_not_open_a_link_that_leads_away(project):
    status, body = _ask(fd.handle_list_dirs, path=str(project))
    assert status == 200
    assert [entry["name"] for entry in body["entries"]] == ["away-docs", "docs", "same-docs"]
    status, body = _ask(fd.handle_list_dirs, path=str(project / "away-docs"))
    assert (status, body["error"]["code"]) == (400, "leads_away")


# --------------------------------------------------------------------------- single files


@windows
def test_a_file_behind_a_link_that_leads_away_is_not_opened(project, tmp_path):
    for path, base in ((str(project / "away.md"), None), ("away.md", str(project)), ("x.md", str(project / "away-docs"))):
        with pytest.raises(fp.PreviewError) as refused:
            fp.resolve_target(path, base)
        assert (refused.value.status, refused.value.code) == (403, "leads_away")
    assert fp.resolve_target("same.md", str(project))[0] == os.path.realpath(project / "notes.md")

    _link(REFUSED_TARGET, project / "away.png")
    with pytest.raises(at.AttachmentError) as refused:
        at._validate_media_path(str(project / "away.png"))
    assert refused.value.status == 403
    _link(REFUSED_TARGET, project / "iris_x.md")
    with pytest.raises(at.AttachmentError):
        at.delete_upload(str(project / "iris_x.md"), str(project))
    assert os.path.lexists(project / "iris_x.md")


@windows
def test_the_rule_for_secret_files_does_not_open_a_link_that_leads_away(tmp_path, no_known_homes):
    """A file of a Hermes folder that is a link counts as there, so the folder stays protected."""
    home = tmp_path / "my-agent"
    home.mkdir()
    (home / ".env").write_text("invented", encoding="utf-8")
    for name in (sf.HERMES_HOME_FILE, sf.HERMES_HOME_COMPANIONS[0]):
        _link(REFUSED_TARGET, home / name)
    assert sf.SecretRule().refuses(str(home / ".env"))
    assert ll.is_file(str(home / sf.HERMES_HOME_FILE))
    assert not ll.is_file(str(home / "missing"))


# --------------------------------------------------------------------------- git


@windows
def test_the_branch_is_read_through_local_git_files_only(tmp_path):
    """The place that is named is a local folder by the name of its device, which Windows opens."""
    metadata, repo = tmp_path / "metadata", tmp_path / "demo-app"
    metadata.mkdir()
    repo.mkdir()
    (metadata / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
    slashes = str(metadata).replace("\\", "/")
    for named, branch in (
        ("../metadata", "main"),
        (slashes, "main"),
        (f"\\\\.\\{metadata}", None),
        (f"//./{slashes}", None),
        (f"/??/{slashes}", None),
    ):
        (repo / ".git").write_text(f"gitdir: {named}\n", encoding="utf-8")
        assert fd.git_info(str(repo))["branch"] == branch, named
    (repo / ".git").unlink()
    _junction(metadata, repo / ".git")
    assert fd.git_info(str(repo))["branch"] == "main"


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs named pipes")
def test_a_pipe_in_the_place_of_a_git_file_does_not_keep_the_request_waiting(tmp_path):
    (tmp_path / ".git").mkdir()
    os.mkfifo(tmp_path / ".git" / "HEAD")
    done = threading.Thread(target=fd.git_info, args=(str(tmp_path),), daemon=True)
    done.start()
    done.join(5)
    assert not done.is_alive()


def _run_git(folder, *args):
    env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    who = ("-c", "user.name=Alex", "-c", "user.email=alex@example.com", "-c", "core.autocrlf=false")
    subprocess.run(("git", *who, *args), cwd=folder, env=env, check=True, capture_output=True, timeout=60)


def _repository(folder):
    folder.mkdir(parents=True)
    _run_git(folder, "init", "--quiet", "--initial-branch=main")
    (folder / "notes.md").write_bytes(b"one\n")
    _run_git(folder, "add", ".")
    _run_git(folder, "commit", "--quiet", "-m", "first")
    (folder / "notes.md").write_bytes(b"two\n")
    return folder


def _is_read(repo) -> bool:
    answers = (
        ft.describe_git_status(str(repo))["status"],
        gc.collect_changes(str(repo))["status"],
        gc.read_diff(str(repo), "notes.md")["status"],
    )
    assert answers in (("ok", "ok", "ok"), ("not_a_repo", "not_repo", "not_repo")), answers
    return answers[0] == "ok"


@windows
@needs_git
def test_git_is_not_started_where_a_file_of_the_repository_leads_away(tmp_path):
    repo = _repository(tmp_path / "demo-app")
    store, config = repo / ".git", (repo / ".git" / "config").read_text(encoding="utf-8")
    quoted = REFUSED_TARGET.replace("\\", "\\\\")
    assert _is_read(repo)

    (store / "more").write_text(f"[include]\n\tpath = {quoted}\n", encoding="utf-8")
    for added, stays in (
        (f"[include]\n\tpath = {quoted}\n", False),
        (f'[INCLUDE]\n\tpath = "{quoted}"\n', False),
        (f'[includeIf "onbranch:other"]\n\tpath = {quoted}\n', False),
        ("[include]\n\tpath = more\n", False),
        ("[include]\n\tpath = missing\n[core]\n\tworktree = ..\n", True),
    ):
        (store / "config").write_text(config + added, encoding="utf-8")
        assert _is_read(repo) is stays, added
    (store / "config").write_text(config, encoding="utf-8")

    borrowed = store / "objects" / "info" / "alternates"
    borrowed.parent.mkdir(exist_ok=True)
    borrowed.write_text(REFUSED_TARGET + "\n", encoding="utf-8")
    assert not _is_read(repo)
    (tmp_path / "other" / "objects").mkdir(parents=True)
    borrowed.write_text("../../../other/objects\n", encoding="utf-8")
    assert _is_read(repo)
    borrowed.unlink()

    for name in ("packed-refs", "objects/ab", "../.gitmodules"):
        link = store / name
        _link(REFUSED_TARGET, link, name.startswith("objects"))
        assert not _is_read(repo), name
        os.rmdir(link) if name.startswith("objects") else link.unlink()
    assert _is_read(repo)


@needs_git
def test_a_linked_worktree_and_a_submodule_are_still_read(tmp_path):
    repo, worktree = _repository(tmp_path / "demo-app"), tmp_path / "docs-site"
    _run_git(repo, "worktree", "add", "--quiet", "-b", "docs", str(worktree))
    (worktree / "notes.md").write_bytes(b"three\n")
    assert _is_read(worktree)

    inner = _repository(tmp_path / "inner")
    _run_git(repo, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", str(inner), "part")
    _run_git(repo, "commit", "--quiet", "-m", "second", "--", "part", ".gitmodules")
    (repo / "part" / "notes.md").write_bytes(b"four\n")

    def changed():
        return [entry[3:] for entry in gc.collect_changes(str(repo))["porcelain"].split("\x00") if entry]

    assert changed() == ["notes.md", "part"]
    if os.name == "nt":  # one that leads away is left out, and the repository around it is still read
        (repo / "part" / ".git").unlink()
        (repo / "part" / ".git").write_text(f"gitdir: {REFUSED_TARGET}\n", encoding="utf-8")
        assert _is_read(repo)
        assert changed() == ["notes.md"]


@needs_git
def test_a_new_link_in_a_repository_is_shown_as_its_own_text(tmp_path):
    repo = _repository(tmp_path / "demo-app")
    _link("notes.md", repo / "same.md")
    shown = gc.read_diff(str(repo), "same.md", untracked=True)["diff"]
    assert shown == (
        "diff --git a/same.md b/same.md\nnew file mode 120000\n--- /dev/null\n+++ b/same.md\n@@ -0,0 +1 @@\n"
        "+notes.md\n\\ No newline at end of file\n"
    )
    if os.name == "nt":
        _link(REFUSED_TARGET, repo / "away", True)
        shown = gc.read_diff(str(repo), "away", untracked=True)["diff"]
        assert "\n+//?/GLOBALROOT/iris-test/docs\n" in shown
        assert gc.read_diff(str(repo), "away/notes.md", untracked=True)["status"] == "missing"


# --------------------------------------------------------------------------- a git that stalls


def test_a_stalled_repository_keeps_no_other_request_waiting():
    release, started = threading.Event(), []

    def stall():
        started.append(threading.current_thread().name)
        release.wait(20)

    async def ask():
        stalled = [asyncio.create_task(sg.in_turn("/workspace/demo-app", stall)) for _ in range(40)]
        await asyncio.sleep(0.2)
        try:
            # Another folder, and the threads that uploads and previews use.
            assert await asyncio.wait_for(sg.in_turn("/workspace/other-app", lambda: "read"), 5) == "read"
            assert await asyncio.wait_for(asyncio.to_thread(lambda: "served"), 5) == "served"
            assert len(started) == 1 and started[0].startswith("iris-git-request")
        finally:
            release.set()
        await asyncio.gather(*stalled)

    asyncio.run(ask())
    assert len(started) == 40


def test_the_git_routes_take_turns(monkeypatch):
    asked = []

    async def in_turn(folder, work):
        asked.append(folder)
        return {"status": "ok"}

    monkeypatch.setattr(gc, "in_turn", in_turn)
    monkeypatch.setattr(ft, "in_turn", in_turn)
    _ask(gc.handle_changes, cwd="one")
    _ask(gc.handle_diff, root="two", path="notes.md")
    _ask(ft.handle_git_status, path="three")
    assert asked == ["one", "two", "three"]


@windows
def test_a_stopped_git_takes_what_it_started_with_it(tmp_path):
    """The ``git`` on the ``PATH`` of Windows is a launcher for the real one."""
    beat = tmp_path / "beat"
    real = f"import time\nwhile True:\n    open({str(beat)!r}, 'a').write('x')\n    time.sleep(0.05)\n"
    launcher = f"import subprocess, sys\nsubprocess.run([sys.executable, '-c', {real!r}])\n"
    process = subprocess.Popen([sys.executable, "-c", launcher])
    try:
        until = time.monotonic() + 20
        while not beat.exists() and time.monotonic() < until:
            time.sleep(0.05)
        assert beat.exists()
    finally:
        sg._stop(process)
    time.sleep(0.3)
    size = beat.stat().st_size
    time.sleep(0.5)
    assert beat.stat().st_size == size
