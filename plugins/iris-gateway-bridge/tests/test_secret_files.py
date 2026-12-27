from __future__ import annotations

import importlib
import os
import sys
import threading
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest


def _load():
    """The module inside a package of its own, as the gateway loads it."""
    package = ModuleType("iris_secret_files_test")
    package.__path__ = [str(Path(__file__).resolve().parents[1])]
    sys.modules[package.__name__] = package
    return importlib.import_module(f"{package.__name__}.secret_files")


sf = _load()

pytestmark = pytest.mark.usefixtures("no_known_homes")


def write(path: Path, content: bytes = b"invented") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return path


def refuses(path) -> bool:
    return sf.SecretRule().refuses(str(path))


@pytest.mark.parametrize(
    "path",
    [
        "/home/alex/.ssh/config", "/home/alex/.AWS/credentials", "/workspace/demo-app/.env",
        "/workspace/demo-app/.env.local", "/workspace/demo-app/.envrc", "/workspace/demo-app/.ENV",
        "/workspace/demo-app/server.PEM", "/workspace/demo-app/id_ed25519", "/home/alex/_netrc",
        "/home/alex/.pgpass", "/home/alex/.claude.json.backup", "/home/alex/.codex/auth.json",
        "/home/alex/.config/gcloud/legacy/demo.json", "C:\\Users\\alex\\AppData\\Roaming\\GitHub CLI\\hosts.yml",
        "/home/alex/web-devices.json", "/home/alex/web-pairing-code.json.1a2b.tmp",
        "/home/alex/hermes-backup-2030.zip", "/home/alex/.\u017f\u017fh/config",
    ],
)  # fmt: skip
def test_names_that_hold_secrets_are_told_by_the_text_of_a_path(path):
    assert sf.names_secret(path)


@pytest.mark.parametrize(
    "path",
    [
        "/workspace/demo-app/src/env.ts", "/workspace/demo-app/secrets.json", "/workspace/demo-app/auth.json",
        "/workspace/demo-app/config.yaml", "/workspace/demo-app/keys.md", "/workspace/demo-app/.gitignore",
        "/workspace/demo-app/.azure/pipelines/build.yml", "/workspace/demo-app/.claude/settings.json",
        "/workspace/demo-app/.cargo/config.toml", "",
    ],
)  # fmt: skip
def test_ordinary_project_files_are_not_refused(path):
    assert not sf.names_secret(path)


@pytest.mark.skipif(os.name != "nt", reason="only Windows takes these for the same file")
def test_other_spellings_that_windows_takes_for_the_same_file():
    for path in ("C:/demo/.env::$DATA", "C:/demo/.env.", "C:/demo/.ssh. /config", "C:/demo/server.key:x"):
        assert sf.names_secret(path), path


def test_git_storage_is_refused_but_not_the_folder_itself(tmp_path):
    for place in (".git/config", ".git/objects/1a/2b", ".GIT/index", "lib/.git/HEAD"):
        assert refuses(tmp_path / place), place
    assert not refuses(tmp_path / ".git")
    assert not refuses(tmp_path / ".github" / "workflow.yml")


@pytest.mark.skipif(os.name == "nt", reason="Windows has no such folders")
def test_system_folders_are_refused():
    for path in ("/proc/self/environ", "/sys/kernel/notes", "/run/secrets/demo", "/etc/hermes/config.yaml"):
        assert refuses(path), path
    assert not refuses("/process/notes.md")


KEPT_BY_HERMES = (
    "config.yaml", "CONFIG.YAML.bak", ".config_x1y2.tmp", "auth.json", "auth.json.old", "auth.lock", "state.db",
    "proxy_token", "auth/demo.json", "cache/demo_cache.json", "mcp-tokens/demo.json",
    "platforms/pairing/demo.json", "platforms/demo/session/keys.json", "whatsapp/session/a.png",
    "backups/notes.md", "shared/demo_auth.json", "home/.config/demo/hosts.yml",
    "demo-extension/config.json",
)  # fmt: skip
SHOWN_FROM_HERMES = (
    "SOUL.md", "report.html", "chart.py", "attachments/iris_demo.json", "cache/iris-pictures/demo.png",
    "cache/images/demo.png", "memories/MEMORY.md", "skills/demo/config.yaml", "home/demo-app/config.yaml",
    "workspace/demo-app/config.yaml", "workspace/config.json", "shared/notes.md", "platforms/demo/media/photo.jpg", "logs/agent.log",
)  # fmt: skip


@pytest.mark.parametrize("profile", ["", "profiles/agent-alpha"])
@pytest.mark.parametrize("how", ["variable", "account", "name", "marks", "link"])
def test_keys_of_hermes_are_refused_and_its_documents_are_not(
    tmp_path, monkeypatch, no_known_homes, link_in_place_of, profile, how
):
    home = {"account": no_known_homes / ".hermes", "name": tmp_path / "other" / ".hermes"}.get(how, tmp_path / "data")
    for name in (*KEPT_BY_HERMES, *SHOWN_FROM_HERMES):
        write(home / profile / name)
    if how != "marks":
        for name in ("state.db", "auth.json"):
            (home / name).unlink(missing_ok=True)
    asked = home
    if how == "variable":
        monkeypatch.setenv("HERMES_HOME", str(home))
    elif how == "link":
        # The gateway knows the home by a link; the file is asked for where it really is.
        link_in_place_of(tmp_path / "linked", home)
        monkeypatch.setenv("HERMES_HOME", str(tmp_path / "linked"))
    elif how == "marks":
        write(home / "SOUL.md")
        write(home / "state.db")
    assert [name for name in KEPT_BY_HERMES if not refuses(asked / profile / name)] == []
    assert [name for name in SHOWN_FROM_HERMES if refuses(asked / profile / name)] == []


def test_a_removed_profile_is_refused_whole(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    assert refuses(tmp_path / "profiles" / ".deleted" / "agent-gamma" / "notes.md")


def test_a_project_with_the_same_file_names_is_not_a_home(tmp_path):
    write(tmp_path / "SOUL.md")
    for name in ("config.yaml", "auth/login.ts", "backups/notes.sql", "proxy/main.go"):
        assert not refuses(write(tmp_path / name)), name


def test_the_file_a_home_links_to_is_refused_where_it_really_is(tmp_path, monkeypatch):
    kept = write(tmp_path / "dotfiles" / "hermes.yaml")
    (tmp_path / "home").mkdir()
    try:
        (tmp_path / "home" / "config.yaml").symlink_to(kept)
    except OSError:
        pytest.skip("links need rights this account does not have")
    assert not refuses(kept)
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home"))
    assert refuses(kept)


def test_the_keys_of_iris_are_refused_and_a_project_keeps_its_own_file(tmp_path, monkeypatch):
    folder = tmp_path / "iris-config"
    project = write(tmp_path / "demo-app" / "secrets.json", b'{"stage": "demo"}')
    assert not refuses(project)
    # By what is in it, wherever it is, and by its folder whatever is in it.
    for name in ("secrets.json", "secrets.json.tmp"):
        assert refuses(write(folder / name, b'{\n  "iris:host:host-local": "invented"\n}')), name
        write(folder / name, b"{}")
        assert not refuses(folder / name)
    monkeypatch.setenv("IRIS_CONFIG_PATH", str(folder / "config.json"))
    assert refuses(folder / "secrets.json") and refuses(folder / "secrets.json.tmp")
    assert not refuses(folder / "config.json")
    assert not refuses(project)


def test_an_opened_file_is_judged_by_where_it_really_is(tmp_path, link_in_place_of):
    write(tmp_path / "docs" / "config", b"public")
    write(tmp_path / ".ssh" / "config")
    handle, opened = sf.open_checked(str(tmp_path / "docs" / "config"))
    with handle:
        assert handle.read() == b"public"
        assert os.path.samefile(opened, tmp_path / "docs" / "config")
    link_in_place_of(tmp_path / "docs", tmp_path / ".ssh")
    with pytest.raises(sf.SecretFile):
        sf.open_checked(str(tmp_path / "docs" / "config"))


def test_a_refused_or_nameless_file_is_closed(tmp_path, monkeypatch):
    path = str(write(tmp_path / "notes.md"))
    opened = []
    plain = sf.open_without_waiting
    monkeypatch.setattr(sf, "open_without_waiting", lambda name: opened.append(plain(name)) or opened[-1])

    def unknown(_handle):
        raise OSError("no name")

    for answer, error in ((unknown, OSError), (lambda _handle: "/home/alex/id_rsa", sf.SecretFile)):
        monkeypatch.setattr(sf, "opened_path", answer)
        with pytest.raises(error):
            sf.open_checked(path)
        assert opened[-1].closed


def test_a_folder_is_not_a_file(tmp_path):
    with pytest.raises(sf.NotAFile):
        sf.open_checked(str(tmp_path))


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="no pipes with a name")
@pytest.mark.parametrize("swapped", [False, True])
def test_a_pipe_is_refused_without_waiting_for_a_writer(tmp_path, monkeypatch, swapped):
    pipe = tmp_path / "notes.md"
    os.mkfifo(pipe)
    if swapped:  # it takes the place of a file after that was looked at
        regular = os.stat(write(tmp_path / "other.md"))
        monkeypatch.setattr(sf, "os", SimpleNamespace(**{**vars(os), "stat": lambda _path: regular}))
    raised = []

    def attempt():
        try:
            sf.open_checked(str(pipe))
        except sf.NotAFile as error:
            raised.append(error)

    thread = threading.Thread(target=attempt, daemon=True)
    thread.start()
    thread.join(10)
    assert raised


@pytest.mark.parametrize("names_left, expected", [(1, "/demo/server.key (deleted)"), (0, "/demo/server.key")])
def test_the_mark_linux_puts_on_a_removed_file_is_read_as_one_only_then(monkeypatch, names_left, expected):
    """Runs the Linux way of naming an open file everywhere, with stand-ins for the system."""
    linux = SimpleNamespace(
        name="posix",
        readlink=lambda link: {"/proc/self/fd/7": "/demo/server.key (deleted)"}[link],
        fstat=lambda _descriptor: SimpleNamespace(st_nlink=names_left),
    )
    monkeypatch.setattr(sf, "os", linux)
    monkeypatch.setitem(sys.modules, "fcntl", ModuleType("fcntl"))
    assert sf.opened_path(SimpleNamespace(fileno=lambda: 7)) == expected


def _backdate_tree(root: Path, seconds: float = 10.0) -> None:
    import time

    past = time.time() - seconds
    for dirpath, _dirnames, filenames in os.walk(root, topdown=False):
        for fname in filenames:
            os.utime(os.path.join(dirpath, fname), (past, past))
        os.utime(dirpath, (past, past))


def test_secret_rule_reuses_stat_validated_roots_snapshot_without_rescanning(tmp_path, monkeypatch):
    home = tmp_path / "hermes"
    for idx in range(5):
        write(home / "profiles" / f"agent-{idx}" / "config.yaml")
        write(home / "profiles" / f"agent-{idx}" / "SOUL.md")
    _backdate_tree(home)
    monkeypatch.setenv("HERMES_HOME", str(home))

    # First call populates the stat-validated roots snapshot.
    assert sf.SecretRule().refuses(str(home / "profiles" / "agent-0" / "config.yaml"))
    assert sf._ROOTS_CACHE is not None

    scans = 0
    realpaths = 0
    orig_scandir = os.scandir
    orig_realpath = sf.realpath

    def count_scandir(path="."):
        nonlocal scans
        scans += 1
        return orig_scandir(path)

    def count_realpath(path):
        nonlocal realpaths
        realpaths += 1
        return orig_realpath(path)

    monkeypatch.setattr(os, "scandir", count_scandir)
    monkeypatch.setattr(sf, "realpath", count_realpath)

    for _ in range(5):
        rule = sf.SecretRule()
        assert rule.refuses(str(home / "profiles" / "agent-4" / "config.yaml"))
        assert not rule.refuses(str(home / "profiles" / "agent-4" / "SOUL.md"))

    assert scans == 0
    assert realpaths == 0


def test_secret_rule_cache_invalidates_immediately_on_env_profile_and_marker_changes(
    tmp_path, monkeypatch, link_in_place_of
):
    home_a = tmp_path / "home-a"
    home_b = tmp_path / "home-b"
    write(home_a / "profiles" / "agent-alpha" / "config.yaml")
    write(home_b / "config.yaml")
    _backdate_tree(home_a)
    _backdate_tree(home_b)

    # Warm cache on home_a; home_b is not yet protected.
    monkeypatch.setenv("HERMES_HOME", str(home_a))
    assert refuses(home_a / "profiles" / "agent-alpha" / "config.yaml")
    assert not refuses(home_b / "config.yaml")

    # Switching HERMES_HOME immediately reflects the new protected root.
    monkeypatch.setenv("HERMES_HOME", str(home_b))
    assert refuses(home_b / "config.yaml")

    # Switching HOME / USERPROFILE immediately protects <new home>/.hermes.
    acct_b = tmp_path / "acct-b"
    write(acct_b / ".hermes" / "config.yaml")
    monkeypatch.delenv("HERMES_HOME", raising=False)
    monkeypatch.setenv("HOME", str(acct_b))
    monkeypatch.setenv("USERPROFILE", str(acct_b))
    assert refuses(acct_b / ".hermes" / "config.yaml")

    # Adding a linked profile under a cached HERMES_HOME invalidates with 0 ms staleness.
    monkeypatch.setenv("HERMES_HOME", str(home_a))
    assert refuses(home_a / "profiles" / "agent-alpha" / "config.yaml")
    outside_a = tmp_path / "outside-a"
    write(outside_a / "config.yaml")
    assert not refuses(outside_a / "config.yaml")
    link_in_place_of(home_a / "profiles" / "linked-a", outside_a)
    assert refuses(outside_a / "config.yaml")

    # Second rapid profile inside the same mtime tick is caught by the racy-clean guard.
    outside_b = tmp_path / "outside-b"
    write(outside_b / "config.yaml")
    link_in_place_of(home_a / "profiles" / "linked-b", outside_b)
    assert refuses(outside_b / "config.yaml")

    # Dynamic SOUL.md + state.db markers in an ordinary folder are never cached across calls.
    workspace = tmp_path / "demo-app"
    cfg = write(workspace / "config.yaml")
    assert not refuses(cfg)
    write(workspace / sf.HERMES_HOME_FILE)
    write(workspace / sf.HERMES_HOME_COMPANIONS[0])
    assert refuses(cfg)


def test_secret_rule_is_thread_safe_under_concurrent_checks(tmp_path, monkeypatch):
    import concurrent.futures

    home = tmp_path / "hermes"
    for idx in range(4):
        write(home / "profiles" / f"agent-{idx}" / "config.yaml")
    _backdate_tree(home)
    monkeypatch.setenv("HERMES_HOME", str(home))

    allowed = str(write(tmp_path / "demo-app" / "notes.md"))
    secret = str(home / "profiles" / "agent-0" / "config.yaml")
    errors: list[str] = []

    def worker(worker_id: int) -> None:
        for step in range(25):
            rule = sf.SecretRule()
            if rule.refuses(allowed):
                errors.append(f"allowed refused in worker {worker_id} step {step}")
            if not rule.refuses(secret):
                errors.append(f"secret allowed in worker {worker_id} step {step}")
            if worker_id == 0 and step == 10:
                write(home / "profiles" / "agent-new" / "config.yaml")

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        list(pool.map(worker, range(12)))
    assert errors == []
    assert refuses(home / "profiles" / "agent-new" / "config.yaml")
