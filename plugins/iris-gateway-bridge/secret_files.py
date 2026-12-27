"""Which files of the gateway host are never shown, and how a file is opened so that this holds.

Every route that answers with what is in a file asks here: the file preview and download, the
media route and the git diff. The desktop app has the same rule for its own computer
(``src-tauri/src/secret_files.rs``). Keep the two alike; a test there compares the lists.

- ``names_secret`` judges the text of a path and touches no disk.
- ``SecretRule`` judges a file on this computer. It adds what only the place of a file can tell:
  the system's own folders, git's storage, and the folders of Hermes and Iris, which keep keys and
  sign-ins beside documents that are shown.
- ``open_checked`` opens a file once and judges the file that was really opened, because a link
  can take the place of a file, or of a folder above it, after its path was checked.
"""

from __future__ import annotations

import os
import stat
import sys
import threading
import time
from typing import Any, Iterator, NamedTuple, Optional

from .local_links import check, is_file, is_link, is_link_status, realpath

# Every list is in lowercase, without the dot of an extension and with ``/`` between folders.

REFUSED_FOLDERS = (".ssh", ".aws", ".gnupg", ".kube", ".docker")
SECRET_NAMES = (
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".netrc", "_netrc", ".npmrc", ".pypirc",
    ".git-credentials", ".pgpass", ".my.cnf", ".vault-token", ".anthropic_oauth.json",
    ".copilot_jwt.json",
)  # fmt: skip
# With everything that is written behind them: copies, and files that are being replaced. The
# "web-" files hold the devices paired with Iris and the code that pairs a new one.
SECRET_NAME_STARTS = (
    ".env", ".op.env", ".claude.json", "web-devices.json", "web-pairing-code.json", "hermes-backup-",
)  # fmt: skip
SECRET_EXTS = ("pem", "key", "pfx", "p12", "kdbx", "keystore", "jks")
# Where other programs save a sign-in: a file, or a folder with everything in it.
SIGN_IN_PLACES = (
    ".azure/accesstokens.json", ".azure/msal_token_cache.bin", ".azure/msal_token_cache.json",
    ".azure/service_principal_entries.bin", ".azure/service_principal_entries.json",
    ".cargo/credentials", ".cargo/credentials.toml", ".claude/.credentials.json",
    ".codex/auth.json", ".config/containers/auth.json", ".config/gcloud", ".config/gh/hosts.yml",
    ".config/git/credentials", ".config/rclone/rclone.conf", ".gemini/oauth_creds.json",
    ".local/share/opencode/auth.json", ".local/state/hermes", ".qwen/oauth_creds.json",
    "appdata/roaming/gcloud", "appdata/roaming/github cli/hosts.yml",
    "appdata/roaming/rclone/rclone.conf",
)  # fmt: skip
# The environment of processes, and the secrets a service manager or a container hands over.
SYSTEM_FOLDERS = (
    "/proc", "/sys", "/etc/hermes", "/run/secrets", "/run/credentials", "/run/s6",
    "/var/run/secrets", "/var/run/credentials", "/var/run/s6",
)  # fmt: skip

# Places in a Hermes home. Everything in these is refused: sign-ins, sessions of chat platforms,
# browser profiles, and Hermes's own copies of all of these.
HERMES_SECRET_FOLDERS = (
    "auth", "backend_migration", "backups", "bot-desktop", "browser-profile", "browser-profiles",
    "browser_auth", "browser_profiles", "chrome-debug", "claude-auth", "credentials",
    "google_chat_user_oauth_pending", "google_chat_user_tokens", "matrix/store", "mcp-tokens",
    "npmrc", "pairing", "platforms/matrix/store", "platforms/pairing",
    "platforms/whatsapp/session", "proxy", "state-snapshots", "vault", "webapp",
    "weixin/accounts", "whatsapp/session",
)  # fmt: skip
# Keys and settings lie directly in these ("" is the home itself), under many names, with copies
# and with files that are being replaced. Only the kinds of file in HERMES_SHOWN_EXTS are shown.
HERMES_SETTINGS_FOLDERS = ("", "cache", "runtime", "shared", "workspace/meetings")
# The same for these, with every folder in them.
HERMES_SETTINGS_TREES = (
    "home/.cache", "home/.config", "home/.local", "matrix", "platforms", "runtimes", "weixin",
    "whatsapp",
)  # fmt: skip
# An extension of Hermes keeps its settings in a file of this name, in a folder of its own.
HERMES_EXTENSION_SETTINGS = "config.json"
HERMES_WORK_FOLDERS = ("home", "workspace")
HERMES_SHOWN_EXTS = (
    # documents
    "md", "markdown", "txt", "html", "htm", "pdf", "csv", "docx", "xlsx", "pptx",
    # scripts and logs
    "py", "js", "ts", "css", "sh", "ps1", "bat", "log",
    # pictures and recordings
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "svg", "mp3", "wav", "ogg", "oga",
    "opus", "m4a", "aac", "flac", "mp4", "mov", "webm", "mkv", "m4v", "ogv",
)  # fmt: skip
# A folder with this file and one of the others is a Hermes home, wherever it is.
HERMES_HOME_FILE = "SOUL.md"
HERMES_HOME_COMPANIONS = ("state.db", "auth.json", "gateway_state.json")
# Often a link to a file that is kept elsewhere, which is refused there as well.
HERMES_LINKED_FILES = (".env", "auth.json", "config.yaml")

# Iris keeps its gateway keys in a file of this name. A project can have one of its own, so it is
# told by its folder, or by the way Iris names a key in it.
IRIS_KEYS_NAME = "secrets.json"
IRIS_KEYS_MARK = b'"iris:'
IRIS_KEYS_READ_BYTES = 64 * 1024


class SecretFile(Exception):
    """The file is one that is never shown."""


class NotAFile(Exception):
    """The path leads to something else than a regular file."""


# --------------------------------------------------------------------------- the text of a path


def path_parts(path: str) -> list[str]:
    """The parts of a path in the one form they are compared in: every spelling that the system
    takes for the same name becomes that name."""
    parts = [part for part in path.replace("\\", "/").lower().replace("ſ", "s").split("/") if part]
    if os.name == "nt":
        # "name:stream" is another part of the same file, and a dot or space at the end is dropped.
        parts = [
            part if len(part) == 2 and part[1] == ":" else part.split(":", 1)[0].rstrip(". ") or part
            for part in parts
        ]
    return parts


def in_refused_folder(path: str) -> bool:
    """Whether a path is, or lies in, a folder that usually holds keys."""
    return any(part in REFUSED_FOLDERS for part in path_parts(path))


def _extension(name: str) -> str:
    return os.path.splitext(name)[1][1:]


def _is_in(place: str, folders: "tuple[str, ...]") -> bool:
    return any(place == folder or place.startswith(f"{folder}/") for folder in folders)


def names_secret(path: str) -> bool:
    """Whether a path, by its text alone, is one that usually holds passwords or keys."""
    parts = path_parts(path)
    if not parts:
        return False
    name = parts[-1]
    whole = f"/{'/'.join(parts)}/"
    return (
        any(part in REFUSED_FOLDERS for part in parts)
        or name in SECRET_NAMES
        or name.startswith(SECRET_NAME_STARTS)
        or _extension(name) in SECRET_EXTS
        or any(f"/{place}/" in whole for place in SIGN_IN_PLACES)
    )


# --------------------------------------------------------------------------- files on this computer


def _key(path: str) -> str:
    return "/".join(path_parts(path))


def _is_network_path(path: str) -> bool:
    return path.replace("\\", "/").startswith("//")


def _folders_above(path: str) -> Iterator[str]:
    while (above := os.path.dirname(path)) != path:
        yield above
        path = above


_RACY_CLEAN_NS = 100_000_000  # 100 ms: wider than NTFS (15.6 ms) and Linux coarse mtime ticks
_HERMES_CONSTANTS_MISSING = False
_CACHE_LOCK = threading.Lock()
_WIN_FINAL_PATH: Any = None


class _RootsSnapshot(NamedTuple):
    seed_key: tuple[tuple[str, ...], tuple[str, ...], tuple[str, ...]]
    watches: tuple[tuple[str, Optional[tuple[int, ...]], Optional[str]], ...]
    homes: frozenset[str]
    linked: frozenset[str]
    iris: frozenset[str]


_ROOTS_CACHE: Optional[_RootsSnapshot] = None


def _gateway_hermes_home() -> str:
    global _HERMES_CONSTANTS_MISSING
    mod = sys.modules.get("hermes_constants")
    if mod is None:
        if _HERMES_CONSTANTS_MISSING:
            return ""
        try:
            import hermes_constants as mod  # type: ignore[import-not-found]
        except Exception:  # outside a gateway, or a Hermes without it
            _HERMES_CONSTANTS_MISSING = True
            return ""
    try:
        return str(mod.get_hermes_home() or "")
    except Exception:
        return ""


def _seed_hermes_homes() -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Configured Hermes homes and the ``profiles`` folders to scan for named profiles."""
    named = [os.environ.get("HERMES_HOME", ""), os.path.join("~", ".hermes")]
    if local := os.environ.get("LOCALAPPDATA"):
        named.append(os.path.join(local, "hermes"))
    if gw := _gateway_hermes_home():
        named.append(gw)
    seeds: list[str] = []
    profile_dirs: list[str] = []
    for name in filter(None, map(str.strip, named)):
        home = os.path.abspath(os.path.expanduser(name))
        if _is_network_path(home):
            continue
        # The gateway of a named profile runs in ``<main home>/profiles/<name>``.
        above, folder = os.path.split(os.path.dirname(home))
        main = above if folder.lower() == "profiles" else home
        seeds += [home, main]
        profile_dirs.append(os.path.join(main, "profiles"))
    return tuple(dict.fromkeys(seeds)), tuple(dict.fromkeys(profile_dirs))


def _known_hermes_homes() -> list[str]:
    """The Hermes homes of this account, and in each the homes of its named profiles."""
    seeds, profile_dirs = _seed_hermes_homes()
    homes = list(seeds)
    for pdir in profile_dirs:
        try:
            with os.scandir(pdir) as entries:
                homes += [entry.path for entry in entries]
        except OSError:
            pass
    return list(dict.fromkeys(homes))


def _iris_folders() -> list[str]:
    """Where an Iris of this account keeps its files, unless it was started with another place."""
    folders = [os.path.dirname(os.environ.get("IRIS_CONFIG_PATH", "").strip())]
    if os.name == "nt":
        if roaming := os.environ.get("APPDATA"):
            folders.append(os.path.join(roaming, "iris", "Iris", "config"))
    elif sys.platform == "darwin":
        folders.append(os.path.join("~", "Library", "Application Support", "dev.iris.Iris"))
    else:
        folders.append(os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.join("~", ".config"), "iris"))
    return [os.path.abspath(os.path.expanduser(folder)) for folder in folders if folder]


def _both_keys(path: str) -> set[str]:
    """A path as it is written and with its links resolved."""
    if _is_network_path(path):
        return {_key(path)}
    try:
        return {_key(path), _key(realpath(path))}
    except OSError:  # a link to another computer
        return {_key(path)}


def _is_hermes_secret(below: str) -> bool:
    """Whether a place below a Hermes home is one where Hermes keeps, or may keep, keys."""
    parts = below.split("/")
    if parts[0] == "profiles" and len(parts) > 2:
        if parts[1].startswith("."):  # a profile that is being made or was removed
            return True
        parts = parts[2:]
    place = "/".join(parts)
    folder, _, name = place.rpartition("/")
    if name == HERMES_EXTENSION_SETTINGS and "/" not in folder and folder not in HERMES_WORK_FOLDERS:
        return True
    return _is_in(place, HERMES_SECRET_FOLDERS) or (
        (folder in HERMES_SETTINGS_FOLDERS or _is_in(folder, HERMES_SETTINGS_TREES))
        and _extension(name) not in HERMES_SHOWN_EXTS
    )


def holds_iris_keys(data: bytes) -> bool:
    return IRIS_KEYS_MARK in data


def _file_holds_iris_keys(path: str) -> bool:
    try:
        check(path)
        handle = open_without_waiting(path)
    except (OSError, ValueError):
        return False
    with handle:
        try:
            return stat.S_ISREG(os.fstat(handle.fileno()).st_mode) and holds_iris_keys(
                handle.read(IRIS_KEYS_READ_BYTES)
            )
        except OSError:
            return False


def _stat_sig(st: os.stat_result) -> tuple[int, ...]:
    return (
        st.st_dev,
        st.st_ino,
        st.st_mode,
        st.st_size,
        st.st_nlink,
        st.st_mtime_ns,
        st.st_ctime_ns,
        getattr(st, "st_reparse_tag", 0),
    )


def _snapshot_valid(snap: _RootsSnapshot) -> bool:
    for path, expected_sig, expected_link in snap.watches:
        try:
            st = os.lstat(path)
        except OSError:
            if expected_sig is not None:
                return False
            continue
        if expected_sig is None or _stat_sig(st) != expected_sig:
            return False
        if expected_link is not None:
            try:
                if os.readlink(path) != expected_link:
                    return False
            except OSError:
                return False
    return True


def _build_roots_snapshot(
    seed_homes: tuple[str, ...], profile_dirs: tuple[str, ...], iris_folders: tuple[str, ...]
) -> tuple[_RootsSnapshot, bool]:
    now_ns = time.time_ns()
    watched: dict[str, tuple[Optional[tuple[int, ...]], Optional[str]]] = {}
    racy = False

    def watch(path: str) -> bool:
        nonlocal racy
        if path in watched:
            return watched[path][0] is not None
        try:
            st = os.lstat(path)
        except OSError:
            watched[path] = (None, None)
            return False
        if st.st_mtime_ns > now_ns or (now_ns - st.st_mtime_ns) < _RACY_CLEAN_NS:
            racy = True
        link_target: Optional[str] = None
        if is_link_status(st):
            try:
                link_target = os.readlink(path)
            except OSError:
                racy = True
        watched[path] = (_stat_sig(st), link_target)
        return True

    home_keys: set[str] = set()
    linked_keys: set[str] = set()
    iris_keys: set[str] = set()
    all_homes: list[str] = []

    for home in seed_homes:
        watch(home)
        all_homes.append(home)
        home_keys.add(_key(home))
        if not _is_network_path(home):
            try:
                real = realpath(home)
            except OSError:
                pass
            else:
                home_keys.add(_key(real))
                if real != home:
                    watch(real)

    for pdir in profile_dirs:
        if not watch(pdir):
            continue
        try:
            real_pdir: Optional[str] = realpath(pdir)
        except OSError:
            real_pdir = None
        else:
            if real_pdir != pdir:
                watch(real_pdir)
        try:
            with os.scandir(pdir) as entries:
                for entry in entries:
                    epath = entry.path
                    all_homes.append(epath)
                    watch(epath)
                    home_keys.add(_key(epath))
                    if is_link(entry) or real_pdir is None:
                        try:
                            real = realpath(epath)
                        except OSError:
                            pass
                        else:
                            home_keys.add(_key(real))
                            if real != epath:
                                watch(real)
                    else:
                        home_keys.add(_key(os.path.join(real_pdir, entry.name)))
        except OSError:
            pass

    for home in dict.fromkeys(all_homes):
        if watched.get(home, (None, None))[0] is None:
            continue
        for name in HERMES_LINKED_FILES:
            path = os.path.join(home, name)
            if os.path.islink(path):
                watch(path)
                linked_keys |= _both_keys(path)

    for folder in iris_folders:
        watch(folder)
        iris_keys.add(_key(folder))
        if not _is_network_path(folder):
            try:
                real = realpath(folder)
            except OSError:
                pass
            else:
                iris_keys.add(_key(real))
                if real != folder:
                    watch(real)

    snap = _RootsSnapshot(
        seed_key=(seed_homes, profile_dirs, iris_folders),
        watches=tuple((p, sig, lnk) for p, (sig, lnk) in watched.items()),
        homes=frozenset(home_keys),
        linked=frozenset(linked_keys),
        iris=frozenset(iris_keys),
    )
    return snap, racy


def _roots_snapshot() -> _RootsSnapshot:
    global _ROOTS_CACHE
    seed_homes, profile_dirs = _seed_hermes_homes()
    iris_folders = tuple(dict.fromkeys(_iris_folders()))
    seed_key = (seed_homes, profile_dirs, iris_folders)
    snap = _ROOTS_CACHE
    if snap is not None and snap.seed_key == seed_key and _snapshot_valid(snap):
        return snap
    with _CACHE_LOCK:
        snap = _ROOTS_CACHE
        if snap is not None and snap.seed_key == seed_key and _snapshot_valid(snap):
            return snap
        snap, racy = _build_roots_snapshot(seed_homes, profile_dirs, iris_folders)
        _ROOTS_CACHE = None if racy else snap
        return snap


class SecretRule:
    """The rule for files on this computer, as its folders are now. Make one for each request."""

    def __init__(self) -> None:
        snap = _roots_snapshot()
        self._linked: frozenset[str] = snap.linked
        self._known_homes: frozenset[str] = snap.homes
        self._homes: dict[str, bool] = {}
        self._iris: frozenset[str] = snap.iris

    def _is_hermes_home(self, folder: str, key: str) -> bool:
        if key in self._known_homes:
            return True
        known = self._homes.get(key)
        if known is None:
            known = key.rpartition("/")[2] == ".hermes" or (
                not _is_network_path(folder)
                and is_file(os.path.join(folder, HERMES_HOME_FILE))
                and any(is_file(os.path.join(folder, name)) for name in HERMES_HOME_COMPANIONS)
            )
            self._homes[key] = known
        return known

    def refuses(self, path: str) -> bool:
        """Whether an absolute path is one that is never shown. Ask for the path a request leads
        to, and for the one it names when a folder above it could tell more."""
        path = os.path.abspath(path)
        key = _key(path)
        if not key:
            return False
        parts = key.split("/")
        if (
            names_secret(path)
            # Git's own storage holds every file that was ever committed or staged.
            or ".git" in parts[:-1]
            or _is_in(f"/{key}", SYSTEM_FOLDERS)
            or key in self._linked
        ):
            return True
        if parts[-1].startswith(IRIS_KEYS_NAME) and (
            "/".join(parts[:-1]) in self._iris or (not _is_network_path(path) and _file_holds_iris_keys(path))
        ):
            return True
        for folder in _folders_above(path):
            above = _key(folder)
            below = key[len(above) :].lstrip("/")
            if above and below and _is_hermes_secret(below) and self._is_hermes_home(folder, above):
                return True
        return False


# --------------------------------------------------------------------------- opening a file


def open_without_waiting(path: str) -> Any:
    """Open for reading. A pipe that was put in the place of a file would keep a plain ``open``
    waiting for someone to write to it."""

    def opener(name: str, flags: int) -> int:
        return os.open(name, flags | getattr(os, "O_NONBLOCK", 0))

    return open(path, "rb", opener=opener)


def _win_final_path() -> Any:
    global _WIN_FINAL_PATH
    if _WIN_FINAL_PATH is None:
        import ctypes
        from ctypes import wintypes

        fn = ctypes.WinDLL("kernel32", use_last_error=True).GetFinalPathNameByHandleW
        fn.argtypes = (wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD)
        fn.restype = wintypes.DWORD
        _WIN_FINAL_PATH = fn
    return _WIN_FINAL_PATH


def opened_path(handle: Any) -> str:
    """The path of an open file, as the system knows it. ``OSError`` when it cannot tell."""
    if os.name == "nt":
        import ctypes
        import msvcrt

        final_path = _win_final_path()
        buffer = ctypes.create_unicode_buffer(32768)
        # With the drive letter, or without it for a volume that has none.
        for form in (0x0, 0x4):
            if 0 < final_path(msvcrt.get_osfhandle(handle.fileno()), buffer, len(buffer), form) < len(buffer):
                path = buffer.value
                if path.startswith("\\\\?\\UNC\\"):
                    return "\\\\" + path[8:]
                return path.removeprefix("\\\\?\\")
        raise OSError("the system does not name this file")
    import fcntl

    if hasattr(fcntl, "F_GETPATH"):  # macOS
        return os.fsdecode(fcntl.fcntl(handle.fileno(), fcntl.F_GETPATH, bytes(1024)).split(b"\0", 1)[0])
    path = os.readlink(f"/proc/self/fd/{handle.fileno()}")
    # Linux adds a suffix when the file was replaced or removed after it was opened. The name of a
    # file that is still there can end the same way.
    return path if os.fstat(handle.fileno()).st_nlink else path.removesuffix(" (deleted)")


def open_checked(path: str, rule: Optional[SecretRule] = None) -> "tuple[Any, str]":
    """Open a resolved path for reading. Returns the open file and where it really is.

    Read or send the file from this handle only: its path can lead elsewhere a moment later.
    Raises ``SecretFile``, ``NotAFile`` or the ``OSError`` of the system.
    """
    # Before opening: a device can act on being opened.
    if not stat.S_ISREG(os.stat(path).st_mode):
        raise NotAFile
    handle = open_without_waiting(path)
    try:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise NotAFile
        opened = opened_path(handle)
        if (rule or SecretRule()).refuses(opened):
            raise SecretFile
    except BaseException:
        handle.close()
        raise
    return handle, opened
