"""``git status`` and ``git diff`` for a folder whose git settings the gateway does not trust.

A repository's own configuration comes with the repository, and it can name programs that git
starts while it only compares files: filters (``filter.<name>.clean``), hooks, a file-system
monitor, the command that fetches a missing object. Switching them off by name is not enough: the
configuration can change before git reads it again, and git forgets long ``-c`` options.

So these commands never open it. They get a git directory of the plugin's own (``GIT_DIR``), made
for one reading and deleted afterwards. It holds the id of the last commit, a copy of the index and
of the ignore and attribute rules, and a configuration with the settings listed in
``KEPT_SETTINGS``, none of which names a program. Objects and files are read where they are.

- Filters from the user's own git configuration, such as Git LFS, keep working.
- Git would look into a submodule with the submodule's own configuration. It is told not to, and
  every submodule is looked at here in the same way as the repository around it.
- The working folder is the one that holds ``.git``, whatever ``core.worktree`` says.
- One reading has one time limit and one limit for everything it copies, submodules included.
- Requests for one folder take turns, on a few threads that only git uses. A repository in which
  git stalls keeps neither the gateway's other routes nor other folders waiting for long.
- Git is started from an absolute folder of ``PATH``, never from the folder the gateway runs in.
- On Windows git is not started for a repository whose own files lead to another computer: a link,
  the ``.git`` file of a worktree, an included configuration, a borrowed object store. It would
  open them, and that signs in there (``_leads_away``).

The desktop app does the same for its own computer (``src-tauri/src/sealed_git.rs``). Keep the two
alike.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import stat
import subprocess
import tempfile
import threading
import time
import uuid
import weakref
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from typing import IO, Any, Callable, Iterator, NamedTuple, Optional

from .local_links import LeadsAway, check, is_link, is_link_status, look, named_by, names_elsewhere, realpath
from .secret_files import open_without_waiting

# Settings that shape what ``status`` and ``diff`` report and name no program. They are all that is
# taken over from a repository's own configuration.
KEPT_SETTINGS = frozenset(
    b"""
    core.abbrev core.attributesfile core.autocrlf core.bigfilethreshold core.checkstat core.eol
    core.excludesfile core.filemode core.ignorecase core.ignorestat core.longpaths
    core.precomposeunicode core.protecthfs core.protectntfs core.sparsecheckout
    core.sparsecheckoutcone core.symlinks core.trustctime
    diff.algorithm diff.context diff.dstprefix diff.indentheuristic diff.interhunkcontext
    diff.mnemonicprefix diff.noprefix diff.renamelimit diff.renames diff.srcprefix
    diff.suppressblankempty
    index.sparse sparse.expectfilesoutsideofpatterns
    status.renamelimit status.renames status.showuntrackedfiles
    """.split()
)
# The same for a named diff driver: the last part of ``diff.<driver>.<setting>``.
KEPT_DRIVER_SETTINGS = frozenset({b"algorithm", b"binary", b"funcname", b"xfuncname"})

# Variables that would tell git to use another repository than the one around the folder.
REPOSITORY_VARIABLES = (
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_DIR",
    "GIT_INDEX_FILE",
    "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_WORK_TREE",
)

# Most that is copied out of git directories for one reading. An index needs about 100 bytes for
# each file of the repository.
MAX_COPIED_BYTES = 512 * 1024 * 1024
MAX_SETTINGS_BYTES = 4 * 1024 * 1024
MAX_SHORT_ANSWER_BYTES = 256 * 1024
# Largest file of ignore or attribute rules that a repository's settings may name.
MAX_RULES_BYTES = 16 * 1024 * 1024
MAX_SUBMODULE_LIST_BYTES = 4 * 1024 * 1024
MAX_FOLDERS_BYTES = 16 * 1024 * 1024
READ_CHUNK_BYTES = 65536
# Submodules of the asked repository that are read at the same time.
SUBMODULES_AT_ONCE = 8
# How deep submodules inside submodules are followed. Links can make them endless.
MAX_SUBMODULE_DEPTH = 10
# How long to wait for a stopped git to be gone.
STOP_SECONDS = 5
# Requests that read a repository at the same time.
REQUESTS_AT_ONCE = 8

# What git opens in a git directory to answer the commands used here.
GIT_DIR_NAMES = (
    "HEAD", "commondir", "config", "config.worktree", "index", "info", "info/attributes",
    "info/exclude", "info/grafts", "info/sparse-checkout", "objects", "packed-refs", "refs",
    "reftable", "shallow",
)  # fmt: skip
# Links from one reference to the next, object stores that borrow from another, and files that
# include one another: git follows no more than this either.
MAX_CHAIN = 10
# How deep git keeps files in an object store, as in ``objects/info/commit-graphs``.
MAX_STORE_DEPTH = 3

OBJECT_ID = re.compile(rb"[0-9a-f]{40}|[0-9a-f]{64}")
SHARED_INDEX = re.compile(r"sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})")
# A prepared index or commit can hold any text as a path: one that starts at a drive or at the top
# of one, or that goes up again.
LEAVES_THE_FOLDER = re.compile(rb"^(?:.|[\xc2-\xff][\x80-\xbf]{1,3}):|(?:^|/)[. ]*(?:/|$)", re.DOTALL)
# Windows opens a folder of another name for these.
CHANGED_BY_WINDOWS = re.compile(r"[\x00-\x1f\"*:<>?|]|[. ](?:/|$)")


class GitFailure(Exception):
    """Why there is no answer. ``kind`` is one of the constants below."""

    def __init__(self, kind: str) -> None:
        super().__init__(kind)
        self.kind = kind


NOT_INSTALLED = "not_installed"
TIMED_OUT = "timed_out"
# The folder is not in a working folder of a repository.
NOT_REPO = "not_repo"
# Git refuses the repository because its folder belongs to another user.
OTHER_OWNER = "other_owner"
# The repository's settings name another folder as its working folder.
OTHER_WORK_TREE = "other_work_tree"
FAILED = "failed"


class Output(NamedTuple):
    data: bytes
    code: Optional[int]
    # There was more than could be read, within the size limit or within the time.
    truncated: bool


# Reads a command's output: the bytes that are kept, and whether there was more.
Read = Callable[[IO[bytes]], "tuple[bytes, bool]"]


class Limits:
    """What one reading may use, shared by everything that belongs to it."""

    def __init__(self, seconds: float, room: int = MAX_COPIED_BYTES) -> None:
        self._deadline = time.monotonic() + seconds
        self._room = room
        self._lock = threading.Lock()

    def time_left(self) -> float:
        return max(0.0, self._deadline - time.monotonic())

    def take_room(self, size: int) -> bool:
        """Take ``size`` off what may still be copied. ``False`` when that is more than is left."""
        with self._lock:
            fits = size <= self._room
            self._room = self._room - size if fits else 0
            return fits


# Not the threads of the event loop: those also serve uploads, previews and folder lists.
_workers = ThreadPoolExecutor(REQUESTS_AT_ONCE, thread_name_prefix="iris-git-request")
# Whose turn it is, for each folder that is being asked about.
_turns: "weakref.WeakValueDictionary[tuple[int, str], asyncio.Semaphore]" = weakref.WeakValueDictionary()


async def in_turn(folder: Any, work: "Callable[[], Any]") -> Any:
    """Do blocking git work for a request that names ``folder``, once those before it are done."""
    loop = asyncio.get_running_loop()
    key = (id(loop), os.path.normcase(folder.strip()) if isinstance(folder, str) else "")
    turn = _turns.get(key)
    if turn is None:
        turn = _turns[key] = asyncio.Semaphore(1)
    async with turn:
        return await loop.run_in_executor(_workers, work)


def find_git() -> str:
    """The installed git, from the absolute folders of ``PATH``.

    Started by its bare name, git would be looked for in the folder the gateway runs in first on
    Windows. An empty or relative entry of ``PATH`` leads to that folder too, so both are skipped.
    """
    name = "git.exe" if os.name == "nt" else "git"
    for entry in os.environ.get("PATH", os.defpath).split(os.pathsep):
        folder = entry.strip('"') if os.name == "nt" else entry
        # "\\tools" is relative too: it means the current drive.
        if not os.path.isabs(folder) or (os.name == "nt" and not os.path.splitdrive(folder)[0]):
            continue
        program = os.path.join(folder, name)
        if os.path.isfile(program) and os.access(program, os.X_OK):
            return program
    raise GitFailure(NOT_INSTALLED)


def _run(
    folder: str,
    args: "tuple[str, ...]",
    limits: Limits,
    read: Read,
    variables: "Optional[dict[str, str]]" = None,
    with_errors: bool = False,
    given: Optional[IO[bytes]] = None,
) -> "tuple[Output, bytes]":
    """Run git in ``folder``, set up to read only: no prompt, no index refresh written back, no
    missing object fetched, no bare repository picked up inside another one, paths taken literally.

    Without ``variables`` it still reads the configuration of the repository ``folder`` is in, so
    that is only good for commands that run nothing: ``rev-parse``, ``symbolic-ref`` and
    ``config --list``.
    """
    if limits.time_left() <= 0:
        raise GitFailure(TIMED_OUT)
    options = ("core.quotepath=false", "core.fsmonitor=false", "color.ui=false", "safe.bareRepository=explicit")
    env = {name: value for name, value in os.environ.items() if name.upper() not in REPOSITORY_VARIABLES}
    env.update(
        GIT_TERMINAL_PROMPT="0",
        GIT_OPTIONAL_LOCKS="0",
        GIT_LITERAL_PATHSPECS="1",
        GIT_NO_LAZY_FETCH="1",
        GIT_ALLOW_PROTOCOL="",
    )
    env.update(variables or {})
    try:
        process = subprocess.Popen(
            (find_git(), *(part for option in options for part in ("-c", option)), *args),
            cwd=folder,
            env=env,
            stdin=given if given is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE if with_errors else subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except FileNotFoundError:
        raise GitFailure(NOT_INSTALLED) from None
    except (OSError, ValueError):
        raise GitFailure(FAILED) from None

    # The output is read on a thread of its own, so that the time limit holds whatever git does.
    answer: "list[tuple[bytes, bool]]" = []

    def reader() -> None:
        try:
            answer.append(read(process.stdout))
        except (OSError, ValueError):
            pass

    thread = threading.Thread(target=reader, name="iris-git-read", daemon=True)
    thread.start()
    thread.join(limits.time_left())
    try:
        if thread.is_alive():
            raise GitFailure(TIMED_OUT)
        if not answer:
            raise GitFailure(FAILED)
        data, truncated = answer[0]
        if truncated:
            _stop(process)
        try:
            code = process.wait(max(limits.time_left(), 0.01))
        except subprocess.TimeoutExpired:
            raise GitFailure(TIMED_OUT) from None
        errors = process.stderr.read(MAX_SHORT_ANSWER_BYTES) if process.stderr is not None else b""
        return Output(data, None if truncated else code, truncated), errors
    finally:
        if process.poll() is None:
            _stop(process)
        if not thread.is_alive():
            process.stdout.close()
        if process.stderr is not None:
            process.stderr.close()


def _stop(process: "subprocess.Popen[bytes]") -> None:
    """End git. The ``git`` on the ``PATH`` of Windows is usually a launcher, and ending only that
    would leave the real one running."""
    if os.name == "nt":
        taskkill = os.path.join(os.environ.get("SystemRoot", "C:\\Windows"), "System32", "taskkill.exe")
        try:
            subprocess.run(
                (taskkill, "/PID", str(process.pid), "/T", "/F"),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=STOP_SECONDS,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            pass
    try:
        process.kill()
    except OSError:
        pass  # it is ending already
    try:
        process.wait(STOP_SECONDS)
    except subprocess.TimeoutExpired:
        pass


def _up_to(limit: int) -> Read:
    """Read at most ``limit`` bytes."""

    def read(stream: IO[bytes]) -> "tuple[bytes, bool]":
        chunks, total = [], 0
        while total <= limit and (chunk := stream.read(min(READ_CHUNK_BYTES, limit + 1 - total))):
            chunks.append(chunk)
            total += len(chunk)
        return b"".join(chunks)[:limit], total > limit

    return read


def _submodule_paths(stream: IO[bytes]) -> "tuple[bytes, bool]":
    """The submodules in the output of ``git ls-files -v --stage -z``: the mark of each, and its
    path."""
    paths, total, rest = [], 0, b""
    while chunk := stream.read(READ_CHUNK_BYTES):
        *records, rest = (rest + chunk).split(b"\x00")
        for record in records:
            if record[1:].startswith(b" 160000 "):
                paths.append(record[:1] + record.partition(b"\t")[2])
                total += len(paths[-1])
        # No path is as long as the second limit: the index was made to fill the memory.
        if total > MAX_SUBMODULE_LIST_BYTES or len(rest) > MAX_SHORT_ANSWER_BYTES:
            return b"\x00".join(paths), True
    return b"\x00".join(paths), False


def _folders_named(stream: IO[bytes]) -> "tuple[bytes, bool]":
    """The folders of the paths that git lists with ``-z``. For a path that does not stay below the
    working folder this gives one that starts with ``/``."""
    folders: "dict[bytes, None]" = {}
    total, rest = 0, b""
    while chunk := stream.read(READ_CHUNK_BYTES):
        *paths, rest = (rest + chunk).split(b"\x00")
        for path in paths:
            path = path.replace(b"\\", b"/")
            folder = b"/" + path if LEAVES_THE_FOLDER.search(path) else path.rpartition(b"/")[0]
            if folder not in folders:
                folders[folder] = None
                total += len(folder)
        if total > MAX_FOLDERS_BYTES or len(rest) > MAX_SHORT_ANSWER_BYTES:
            return b"", True
    return b"\x00".join(folders), False


# --- The files in which git keeps a path. Read here only, and the way git reads them: what is read
# in another way can be judged harmless and still lead git somewhere else.


def read_path_file(path: str) -> Optional[bytes]:
    """A file of git that holds paths: ``.git``, ``commondir``, ``alternates``, a reference. ``None``
    when there is none. ``OSError`` when it leads to another computer, or cannot be read to its end
    here, as git would."""
    check(path)
    try:
        if not stat.S_ISREG(os.stat(path).st_mode):
            return None
    except (OSError, ValueError):
        return None
    with open_without_waiting(path) as handle:
        text = handle.read(MAX_SHORT_ANSWER_BYTES + 1)
    if len(text) > MAX_SHORT_ANSWER_BYTES:
        raise LeadsAway
    # To git the text ends at the first zero byte.
    return text.rstrip(b"\r\n").partition(b"\x00")[0]


def _named(folder: str, text: bytes) -> str:
    try:
        return named_by(folder, os.fsdecode(text))
    except ValueError:  # not text
        raise LeadsAway from None


def git_dir_at(top: str) -> Optional[str]:
    """The git directory that the ``.git`` in a folder is, or names. ``OSError`` when it leads to
    another computer."""
    marker = os.path.join(top, ".git")
    check(marker)
    if os.path.isdir(marker):
        return marker
    text = read_path_file(marker)
    # Git takes exactly one space here, and anything after it as part of the path.
    named = text[len(b"gitdir: ") :] if text and text.startswith(b"gitdir: ") else None
    return _named(top, named) if named else None


def _common_dir_of(git_dir: str) -> Optional[str]:
    """The directory that a linked worktree shares with its repository."""
    named = read_path_file(os.path.join(git_dir, "commondir"))
    return None if named is None else _named(git_dir, named)


def _same(one: str, other: str) -> bool:
    try:
        return os.path.samefile(one, other)
    except OSError:
        return False


def _work_tree_of(folder: str, git_dir: str) -> Optional[str]:
    """The folder around ``folder`` whose ``.git`` (a folder, or a file that names one) is
    ``git_dir``.

    Git is not asked, because its answer follows ``core.worktree``: a repository could name any
    folder of this computer there and have its files listed and shown.
    """
    real, store = os.path.realpath(folder), os.path.realpath(git_dir)
    if real == store or real.startswith(store + os.sep):
        return None
    # As it was given first, so that the answer reads like the question; then without links.
    starts = (real,) if os.pardir in folder.replace("\\", "/").split("/") else (folder, real)
    for top in starts:
        while True:
            try:
                named = git_dir_at(top)
            except OSError:
                named = None
            if named is not None and _same(named, git_dir):
                return top
            parent = os.path.dirname(top)
            if parent == top:
                break
            top = parent
    return None


class Setting(NamedTuple):
    """One line of ``git config --list``. A value of ``None`` (no "=") is read as "true"."""

    # It comes from the system's or the user's own configuration, not from the repository.
    users_own: bool
    key: bytes
    value: Optional[bytes]

    def is_kept(self) -> bool:
        """Whether it is taken over. Only the user may name filter programs, such as Git LFS."""
        return (
            self.key in KEPT_SETTINGS
            or (self.users_own and self.key.startswith(b"filter."))
            or (
                self.key.startswith(b"diff.")
                and self.key.count(b".") > 1
                and self.key.rpartition(b".")[2] in KEPT_DRIVER_SETTINGS
            )
        )


def _setting(users_own: bool, entry: bytes) -> Setting:
    key, has_value, value = entry.partition(b"\n")
    return Setting(users_own, key, value if has_value else None)


def _last_value(settings: "list[Setting]", key: bytes) -> Optional[bytes]:
    """The value of the last setting with this key, which is the one that counts."""
    for setting in reversed(settings):
        if setting.key == key:
            return b"true" if setting.value is None else setting.value
    return None


def _config_file_entry(key: bytes, value: Optional[bytes]) -> bytes:
    """A setting as text of a configuration file, quoted so that it stays this one setting."""

    def quoted(text: bytes) -> bytes:
        return b'"' + text.replace(b"\\", b"\\\\").replace(b'"', b'\\"').replace(b"\n", b"\\n") + b'"'

    section, _, rest = key.partition(b".")
    subsection, has_subsection, name = rest.rpartition(b".")
    head = section + (b" " + quoted(subsection) if has_subsection else b"")
    return b"[" + head + b"]\n\t" + name + (b"" if value is None else b" = " + quoted(value)) + b"\n"


def _copy(source: str, target: str, limits: Limits, may_be_link: bool = False) -> None:
    """Copy a file of a git directory if it is there. The copy keeps the file's time, because git
    compares the time of the index with those of the files it lists."""
    try:
        info = os.stat(source) if may_be_link else os.lstat(source)
    except (FileNotFoundError, NotADirectoryError):
        return
    if not stat.S_ISREG(info.st_mode) or not limits.take_room(info.st_size):
        raise GitFailure(FAILED)
    left = info.st_size
    with open(source, "rb") as original, open(target, "xb") as copy:
        while left > 0 and (block := original.read(min(left, 1024 * 1024))):
            copy.write(block)
            left -= len(block)
    os.utime(target, ns=(info.st_atime_ns, info.st_mtime_ns))


class SealedRepo:
    """A repository as seen through a git directory of the plugin's own. See ``open_repo``."""

    def __init__(
        self, limits: Limits, top: str, head: bytes, objects: str, settings: "list[Setting]", private: str
    ) -> None:
        # The working folder: the one that holds ``.git``.
        self.top = top
        self._limits = limits
        # The commit that is checked out; empty before the first one.
        self._head = head
        self._settings = settings
        self._private = private
        self._listed: "dict[str, Output]" = {}
        self._variables = {"GIT_DIR": private, "GIT_WORK_TREE": top, "GIT_OBJECT_DIRECTORY": objects}

    def _fill(self, git_dir: str, common_dir: str, shared_index: Optional[str]) -> None:
        """Every file gets a fixed name, or that of a shared index, and the configuration is
        written last, so that nothing copied from the repository can take its place."""

        def inside(*parts: str) -> str:
            return os.path.join(self._private, *parts)

        os.mkdir(inside("refs"))
        os.mkdir(inside("info"))
        with open(inside("HEAD"), "xb") as handle:
            handle.write((self._head or b"ref: refs/heads/none") + b"\n")
        for home, name in ((common_dir, "exclude"), (common_dir, "attributes"), (git_dir, "sparse-checkout")):
            _copy(os.path.join(home, "info", name), inside("info", name), self._limits, may_be_link=True)
        # The user's folder for temporary files can lie inside the repository.
        with open(inside("info", "exclude"), "ab") as handle:
            handle.write(b"\niris-git-" + b"[0-9a-f]" * 32 + b"/\n")
        for name in ("index", *((shared_index,) if shared_index else ())):
            _copy(os.path.join(git_dir, name), inside(name), self._limits)

        # Version 1 is what lets this file say that objects are named with SHA-256.
        config = b"[core]\n\trepositoryformatversion = 1\n\tbare = false\n"
        if _last_value(self._settings, b"extensions.objectformat") == b"sha256":
            config += b"[extensions]\n\tobjectformat = sha256\n"
        config += b"".join(_config_file_entry(s.key, s.value) for s in self._settings if s.is_kept() and self._can_be_read(s))
        # The user's own settings may point at a folder of hooks inside the repository. An empty
        # place in here also keeps Git LFS from writing its hooks into the repository.
        config += _config_file_entry(b"core.hookspath", os.fsencode(inside("hooks")))
        with open(inside("config"), "xb") as handle:
            handle.write(config)

    def _can_be_read(self, setting: Setting) -> bool:
        """Whether git may be given a setting that names a file. Git reads such a file to its end,
        and a repository could name a device or a pipe, which has none, or a file on another
        computer."""
        if setting.users_own or setting.key not in (b"core.attributesfile", b"core.excludesfile"):
            return True
        named = os.fsdecode(setting.value or b"")
        if names_elsewhere(named):
            return False
        try:
            file = os.path.join(self.top, os.path.expanduser(named))
            check(file)
            info = os.stat(file)
        except (OSError, ValueError):
            return False
        return stat.S_ISREG(info.st_mode) and info.st_size <= MAX_RULES_BYTES

    def _read(self, folder: str, args: "tuple[str, ...]", read: Read) -> Output:
        return _run(folder, args, self._limits, read, self._variables)[0]

    def branch(self) -> str:
        """The name of the checked-out branch; empty on a detached head."""
        args = ("symbolic-ref", "--short", "--quiet", "HEAD")
        answer, _ = _run(self.top, args, self._limits, _up_to(MAX_SHORT_ANSWER_BYTES))
        return answer.data.decode("utf-8", errors="replace").strip() if answer.code == 0 else ""

    def prefix(self, folder: str) -> str:
        """The path of ``folder`` below the working folder, as git names it: empty or ending in
        ``/``."""
        below = os.path.relpath(os.path.realpath(folder), os.path.realpath(self.top))
        return "" if below == os.curdir else below.replace(os.sep, "/") + "/"

    def _base(self) -> str:
        """What a diff is taken against: the last commit, or the empty tree before the first one."""
        if self._head:
            return "HEAD"
        # With nothing on its input, this prints the id of the empty tree.
        answer = self._read(self.top, ("hash-object", "-t", "tree", "--stdin"), _up_to(MAX_SHORT_ANSWER_BYTES))
        tree = answer.data.strip()
        if answer.code != 0 or not OBJECT_ID.fullmatch(tree):
            raise GitFailure(FAILED)
        return tree.decode("ascii")

    def status(self, folder: str, options: "tuple[str, ...]", limit: int) -> Output:
        """``git status --porcelain=v1 -z`` in ``folder``, a folder of the repository. Of an answer
        that was cut, the last entry is left out."""
        output, in_time = self._status_at(folder, options, limit, 0)
        return output._replace(truncated=output.truncated or not in_time)

    def _status_at(
        self, folder: str, options: "tuple[str, ...]", limit: int, depth: int
    ) -> "tuple[Output, bool]":
        """The second value is ``False`` when the time ran out while submodules were looked at."""
        listed = self._submodules(folder)
        args = ("status", "--porcelain=v1", "-z", "--ignore-submodules=dirty", *options)
        output = self._read(folder, args, _up_to(limit))
        if output.truncated:
            return output._replace(data=output.data[: output.data.rfind(b"\x00") + 1]), True
        if output.code != 0:
            raise GitFailure(FAILED)
        data, in_time = self._with_submodules(listed, output.data, depth)
        return output._replace(data=data), in_time

    def _submodules(self, folder: str) -> Output:
        """The submodules in ``folder``. See ``_submodule_paths``."""
        if folder not in self._listed:
            args = ("ls-files", "-v", "--stage", "--full-name", "-z")
            self._listed[folder] = self._read(folder, args, _submodule_paths)
        return self._listed[folder]

    def _check_work_tree(self) -> None:
        """Raise ``OSError`` when git would be led to another computer in the working folder.

        Git goes through every folder that the index or the last commit names, looks for a
        repository in every other one, and reads the settings of each submodule. It does so for
        folders behind a junction too. Symbolic links it only follows on the way to a named file.
        """
        named = [self._read(self.top, ("ls-files", "--full-name", "-z"), _folders_named)]
        if self._head:
            only_there = ("diff-index", "--cached", "--no-renames", "--ignore-submodules=all", "--name-only", "-z")
            named.append(self._read(self.top, (*only_there, "HEAD"), _folders_named))
        folders = {""}
        for answer in named:
            if answer.truncated or answer.code != 0:
                raise GitFailure(FAILED)
            for path in filter(None, answer.data.split(b"\x00")):
                if path.startswith(b"/"):
                    raise LeadsAway
                folder = path.decode("utf-8")  # git gives other bytes a name of its own making
                while folder and folder not in folders:
                    folders.add(folder)
                    folder = folder.rpartition("/")[0]

        # Folders to look into, and how many junctions lead there.
        ahead = [("", 0)]
        not_entered = set()
        for folder in sorted(filter(None, folders)):  # each after the one it is in
            self._keep_time()
            path = os.path.join(self.top, folder)
            if CHANGED_BY_WINDOWS.search(folder):
                check(os.path.join(path, "x"))
            try:
                info = os.lstat(path)
            except OSError:
                continue
            if is_link_status(info):
                check(path)
            if folder.rpartition("/")[0] in not_entered or stat.S_ISLNK(info.st_mode):
                not_entered.add(folder)
            elif stat.S_ISDIR(info.st_mode) or is_link_status(info):
                ahead.append((folder, 0))

        while ahead:
            found: "dict[str, int]" = {}
            for folder, junctions in ahead:
                self._keep_time()
                try:
                    entries = os.scandir(os.path.join(self.top, folder))
                except OSError:  # git cannot list it either
                    continue
                with entries:
                    for entry in entries:
                        if entry.is_symlink() or entry.name.lower() == ".git":
                            continue
                        behind = junctions
                        if is_link(entry):
                            behind += 1
                            check(entry.path)
                            if behind > MAX_CHAIN:
                                raise LeadsAway
                        elif not entry.is_dir(follow_symlinks=False):
                            continue
                        name = f"{folder}/{entry.name}" if folder else entry.name
                        if name not in folders:
                            if os.path.lexists(os.path.join(entry.path, ".git")):
                                _check_repository(entry.path, self._limits, False)
                                listed = self._submodules(self.top).data.split(b"\x00")
                                if any(submodule[1:] == os.fsencode(name) for submodule in listed):
                                    continue
                            found[name] = behind
            ahead = [(name, found[name]) for name in found.keys() - self._ignored(list(found))]

    def _keep_time(self) -> None:
        if self._limits.time_left() <= 0:
            raise GitFailure(TIMED_OUT)

    def _ignored(self, folders: "list[str]") -> "set[str]":
        """Those that git leaves out. It does not look into them."""
        if not folders:
            return set()
        with tempfile.TemporaryFile(dir=self._private) as asked:
            asked.write(b"\x00".join(os.fsencode(folder) for folder in folders))
            asked.seek(0)
            args = ("check-ignore", "-z", "--stdin")
            # This command takes no other paths than literal ones, and fails when told to.
            variables = {**self._variables, "GIT_LITERAL_PATHSPECS": "0"}
            answer, _ = _run(self.top, args, self._limits, _up_to(MAX_FOLDERS_BYTES), variables, given=asked)
        return {os.fsdecode(folder) for folder in answer.data.split(b"\x00")} if answer.code == 0 else set()

    def _with_submodules(self, listed: Output, porcelain: bytes, depth: int) -> "tuple[bytes, bool]":
        """Add what ``git status`` was told to leave out: the submodules in which files were
        changed."""
        # Without the mark "H", git does not look into it (``skip-worktree``, ``assume-unchanged``)
        # or always reports it (unmerged).
        paths = [entry[1:] for entry in listed.data.split(b"\x00") if entry[:1] == b"H"]
        if not paths or depth >= MAX_SUBMODULE_DEPTH:
            return porcelain, True
        choices = self._submodule_choices()
        default = _last_value(self._settings, b"diff.ignoresubmodules") or b"none"
        records = _records(porcelain)
        unsaid: "list[tuple[bytes, str, bool]]" = []
        for path in paths:
            ignore = choices.get(path, default)
            said = records.get(path)
            if ignore == b"all":
                # Only what is staged is still shown.
                if said is not None:
                    records[path] = b"" if said[:1] == b" " else said[:1] + b" " + said[2:]
                continue
            inside = os.path.join(self.top, os.fsdecode(path))
            if (
                # Listed already with another commit checked out: there is nothing to add.
                (said is None or said[1:2] == b" ")
                and ignore != b"dirty"
                and _is_below(path)
                and os.path.lexists(os.path.join(inside, ".git"))
            ):
                unsaid.append((path, inside, ignore != b"untracked"))

        def look(submodule: "tuple[bytes, str, bool]") -> Optional[bool]:
            """``None`` when the time ran out."""
            try:
                return self._is_changed(submodule[1], submodule[2], depth)
            except GitFailure as failure:
                # One that git cannot read is left without a mark.
                return None if failure.kind == TIMED_OUT else False
            except OSError:
                return False

        # The first level is read side by side. Deeper ones go one at a time, so that nested
        # submodules cannot multiply the number of git processes.
        if depth == 0 and len(unsaid) > 1:
            with ThreadPoolExecutor(SUBMODULES_AT_ONCE, thread_name_prefix="iris-git") as pool:
                answers = list(pool.map(look, unsaid))
        else:
            answers = [look(submodule) for submodule in unsaid]
        for (path, _, _), changed in zip(unsaid, answers):
            if changed:
                said = records.get(path)
                records[path] = b" M " + path + b"\x00" if said is None else said[:1] + b"M" + said[2:]
        return b"".join(records.values()), None not in answers and not listed.truncated

    def _is_changed(self, folder: str, untracked: bool, depth: int) -> bool:
        """Whether ``git status`` has anything to report inside a submodule."""
        with open_repo(folder, self._limits) as inner:
            # A damaged submodule must not answer for the repository around it.
            if not _same(inner.top, folder):
                raise GitFailure(NOT_REPO)
            options = () if untracked else ("--untracked-files=no",)
            output, in_time = inner._status_at(inner.top, options, MAX_SHORT_ANSWER_BYTES, depth + 1)
            if not output.data and not output.truncated and not in_time:
                raise GitFailure(TIMED_OUT)
            return bool(output.data) or output.truncated

    def _submodule_choices(self) -> "dict[bytes, bytes]":
        """The ``ignore`` setting of each submodule that has one, by path. What the configuration
        says goes before what ``.gitmodules`` says."""
        # As git does it: the file, or else the staged copy, or else the committed one.
        places = (("--file", ".gitmodules"),)
        if not os.path.isfile(os.path.join(self.top, ".gitmodules")):
            places = (("--blob", ":.gitmodules"), ("--blob", "HEAD:.gitmodules"))
        declared = b""
        for place in places:
            answer = self._read(self.top, ("config", *place, "--list", "-z"), _up_to(MAX_SETTINGS_BYTES))
            if answer.code == 0:
                declared = answer.data
                break
        names: "dict[bytes, bytes]" = {}
        ignore: "dict[bytes, bytes]" = {}
        for _, key, value in [*(_setting(False, entry) for entry in declared.split(b"\x00")), *self._settings]:
            if key.startswith(b"submodule."):
                name, _, field = key[len(b"submodule.") :].rpartition(b".")
                if field == b"path":
                    names[value or b""] = name
                elif field == b"ignore":
                    ignore[name] = value or b""
        return {path: ignore[name] for path, name in names.items() if name in ignore}

    def diff(self, options: "tuple[str, ...]", paths: "tuple[str, ...]", limit: int) -> Output:
        """``git diff`` in the working folder, against the last commit."""
        # Of the ways to show a submodule, "diff" starts git inside it, with its own settings.
        log = _last_value(self._settings, b"diff.submodule") == b"log"
        own = ("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=dirty")
        submodules = "--submodule=log" if log else "--submodule=short"
        return self._read(self.top, (*own, submodules, *options, self._base(), "--", *paths), _up_to(limit))

    def is_untracked(self, path: str) -> bool:
        """Whether git lists this very file as new: not in the index, not ignored, and not behind a
        symbolic link."""
        args = ("ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", path)
        answer = self._read(self.top, args, _up_to(MAX_SHORT_ANSWER_BYTES))
        if answer.code not in (0, None):
            raise GitFailure(FAILED)
        return os.fsencode(path.replace(os.sep, "/")) in answer.data.split(b"\x00")

    def diff_untracked(self, path: str, limit: int) -> Output:
        """The diff of a file that git does not know yet: everything in it is new. Ask
        ``is_untracked`` first, because this shows any file."""
        # Git reads /dev/null as "no file" on every platform.
        own = ("diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color")
        return self._read(self.top, (*own, "--", "/dev/null", path), _up_to(limit))


# --------------------------------------------------------------------------- git files that lead away


def _leads_away(folder: str, limits: Limits) -> bool:
    """Whether git, started in ``folder``, would open something on another computer because of what
    the repository around it says."""
    if os.name != "nt":
        return False
    try:
        # Git looks for ``.git`` in the folder and in each one above it, by its real path.
        for start in dict.fromkeys((os.path.abspath(folder), realpath(folder))):
            top = start
            while True:
                _check_repository(top, limits, True)
                above = os.path.dirname(top)
                if above == top:
                    break
                top = above
    except GitFailure:
        raise
    except (OSError, ValueError):
        return True
    return False


def _is_there(path: str) -> bool:
    check(path)
    return os.path.exists(path)


def _check_repository(top: str, limits: Limits, with_objects: bool) -> None:
    """Raise ``OSError`` when the repository whose working folder is ``top`` leads away. Git opens
    no objects of a submodule to tell which commit is checked out there."""
    store = git_dir_at(top)
    if store is not None:
        check(os.path.join(top, ".gitmodules"))
        _check_git_dir(store, limits, with_objects)
    elif _is_there(os.path.join(top, "HEAD")):  # git tries the folder itself as a git directory
        _check_git_dir(top, limits, False)


def _check_git_dir(store: str, limits: Limits, with_objects: bool) -> None:
    shared = _common_dir_of(store) or store
    for home in dict.fromkeys((store, shared)):
        for name in GIT_DIR_NAMES:
            check(os.path.join(home, name))
        # The newer form of references: a list of files.
        tables = os.path.join(home, "reftable")
        for table in (read_path_file(os.path.join(tables, "tables.list")) or b"").split(b"\n"):
            check(_named(tables, table))

    # The reference that HEAD names, and the one that names in turn.
    name = "HEAD"
    for _ in range(MAX_CHAIN):
        found = None
        for home in dict.fromkeys((store, shared)):
            path = os.path.join(home, name)
            found = read_path_file(path) or found
        if not found or not found.startswith(b"ref:"):
            break
        name = found[len(b"ref:") :].decode("utf-8", errors="replace").strip()
        if names_elsewhere(name):
            raise LeadsAway

    with os.scandir(store) as entries:
        for entry in entries:
            if SHARED_INDEX.fullmatch(entry.name):
                check(entry.path)
    for home in dict.fromkeys((store, shared)):
        for name in ("config", "config.worktree"):
            _check_settings(os.path.join(home, name), store, limits, MAX_CHAIN)
    if with_objects:
        _check_objects(os.path.join(shared, "objects"), MAX_CHAIN)


def _check_settings(file: str, store: str, limits: Limits, depth: int) -> None:
    """A configuration file, and those it includes. Git opens the ones it includes, and the working
    folder it names."""
    if not _is_there(file):
        return
    with open(file, "rb") as handle:
        text = handle.read(MAX_SETTINGS_BYTES + 1).lower()
    if len(text) > MAX_SETTINGS_BYTES or not depth:
        raise LeadsAway
    # None of these words can be written in another way, and most files have none of them.
    if not any(word in text for word in (b"include", b"worktree", b"refstorage")):
        return
    # Read by git, away from the repository, so that it opens this one file only.
    args = ("config", "--file", os.path.abspath(file), "--no-includes", "--list", "-z")
    nowhere = {"GIT_DIR": os.devnull}
    listed, _ = _run(tempfile.gettempdir(), args, limits, _up_to(MAX_SETTINGS_BYTES), nowhere)
    if listed.code != 0:  # git opens what comes before a mistake
        raise LeadsAway
    for entry in listed.data.split(b"\x00"):
        key, _, value = entry.partition(b"\n")
        if key == b"core.worktree":
            _named(store, value)
        elif key == b"extensions.refstorage" and b"://" in value:
            raise LeadsAway  # references kept in a folder of their own, which is not looked into
        elif key == b"include.path" or (key.startswith(b"includeif.") and key.endswith(b".path")):
            if value.startswith(b"%(prefix)"):  # below the folder git is installed in
                continue
            named = _named(os.path.dirname(os.path.abspath(file)), _from_home(value))
            _check_settings(named, store, limits, depth - 1)


def _from_home(value: bytes) -> bytes:
    """``~`` as git reads it, which asks ``HOME`` first."""
    home = os.environ.get("HOME")
    if home and value.startswith(b"~/"):
        return os.fsencode(home) + value[1:]
    return os.fsencode(os.path.expanduser(os.fsdecode(value))) if value.startswith(b"~") else value


def _check_objects(folder: str, depth: int) -> None:
    """An object store, and those it borrows from."""
    if not _is_there(folder):
        return
    _check_links_in(folder, MAX_STORE_DEPTH)
    borrowed = read_path_file(os.path.join(folder, "info", "alternates"))
    for line in (borrowed or b"").split(b"\n"):
        line = line.rstrip(b"\r")
        if line and not line.startswith(b"#"):
            # A quoted line is one that no path on Windows needs.
            if line.startswith(b'"') or not depth:
                raise LeadsAway
            _check_objects(_named(folder, line), depth - 1)


def _check_links_in(folder: str, depth: int) -> None:
    with os.scandir(folder) as entries:
        for entry in entries:
            if is_link(entry):
                check(entry.path)
            if depth > 1 and look(entry).is_dir:
                _check_links_in(entry.path, depth - 1)


def _is_below(path: bytes) -> bool:
    """Whether a path from the index stays below the working folder. A prepared index can hold any
    text there."""
    text = os.fsdecode(path)
    parts = text.replace("\\", "/").split("/") if os.name == "nt" else text.split("/")
    return not os.path.splitdrive(text)[0] and all(part not in ("", ".", "..") for part in parts)


def _records(porcelain: bytes) -> "dict[bytes, bytes]":
    """The entries of ``git status --porcelain=v1 -z`` by path. The path a renamed file came from
    is a record of its own, without a state in front."""
    records: "dict[bytes, bytes]" = {}
    fields = iter(porcelain.split(b"\x00"))
    for field in fields:
        if len(field) > 3:
            origin = next(fields, b"") + b"\x00" if b"R" in field[:2] or b"C" in field[:2] else b""
            records[field[3:]] = field + b"\x00" + origin
    return records


def _read_settings(folder: str, limits: Limits) -> "list[Setting]":
    """Every setting git applies in ``folder``, in the order in which later ones win."""
    read = _up_to(MAX_SETTINGS_BYTES)
    listed, _ = _run(folder, ("config", "--list", "-z", "--show-scope"), limits, read)
    if listed.code == 0:
        fields = listed.data.split(b"\x00")
        return [_setting(scope in (b"system", b"global"), entry) for scope, entry in zip(fields[::2], fields[1::2])]
    # Git before 2.26 cannot tell whose setting it is. It still reads the user's by itself.
    listed, _ = _run(folder, ("config", "--list", "-z"), limits, read)
    if listed.code != 0:
        raise GitFailure(FAILED)
    return [_setting(False, entry) for entry in listed.data.split(b"\x00") if entry]


def _shared_index_name(folder: str, git_dir: str, limits: Limits) -> Optional[str]:
    """The name of the file with the other half of a split index, if the index is split. A git
    directory can hold any number of files that are called like one; only this one is copied."""
    with os.scandir(git_dir) as entries:
        if not any(SHARED_INDEX.fullmatch(entry.name) for entry in entries):
            return None
    answer, _ = _run(folder, ("rev-parse", "--shared-index-path"), limits, _up_to(MAX_SHORT_ANSWER_BYTES))
    name = os.fsdecode(answer.data).rstrip().rpartition("/")[2]
    return name if SHARED_INDEX.fullmatch(name) else None


@contextmanager
def open_repo(folder: str, limits: Limits) -> Iterator[SealedRepo]:
    """The repository that ``folder`` is in. Nothing that this runs compares files."""
    if _leads_away(folder, limits):
        raise GitFailure(NOT_REPO)
    # Prints the git directory and then the last commit, if there is one.
    args = ("rev-parse", "--absolute-git-dir", "--revs-only", "HEAD")
    answer, errors = _run(folder, args, limits, _up_to(MAX_SHORT_ANSWER_BYTES), with_errors=True)
    if answer.code != 0:
        raise GitFailure(OTHER_OWNER if b"dubious ownership" in errors else NOT_REPO)
    text = answer.data[:-1] if answer.data.endswith(b"\n") else answer.data
    before, _, last = text.rpartition(b"\n")
    named, head = (before, last) if before and OBJECT_ID.fullmatch(last) else (text, b"")
    git_dir = os.fsdecode(named)
    private = None
    try:
        top = _work_tree_of(folder, git_dir)
        if top is None:
            raise GitFailure(NOT_REPO)
        # A linked worktree keeps its index and commit beside, not in, the shared directory.
        try:
            common = _common_dir_of(git_dir)
        except OSError:
            raise GitFailure(NOT_REPO) from None
        common_dir = common or git_dir

        settings = _read_settings(folder, limits)
        bare = (_last_value(settings, b"core.bare") or b"").lower() in (b"true", b"yes", b"on", b"1")
        if common is None and bare:
            raise GitFailure(NOT_REPO)
        elsewhere = _last_value(settings, b"core.worktree")
        if elsewhere is not None and not _same(os.path.join(git_dir, os.fsdecode(elsewhere)), top):
            raise GitFailure(OTHER_WORK_TREE)
        shared_index = _shared_index_name(folder, git_dir, limits)

        private = os.path.join(tempfile.gettempdir(), f"iris-git-{uuid.uuid4().hex}")
        os.mkdir(private, 0o700)
        repo = SealedRepo(limits, top, head, os.path.join(common_dir, "objects"), settings, private)
        repo._fill(git_dir, common_dir, shared_index)
        if os.name == "nt":
            try:
                repo._check_work_tree()
            except (OSError, ValueError):
                raise GitFailure(NOT_REPO) from None
    except (OSError, ValueError):
        if private is not None:
            shutil.rmtree(private, ignore_errors=True)
        raise GitFailure(FAILED) from None
    except GitFailure:
        if private is not None:
            shutil.rmtree(private, ignore_errors=True)
        raise
    try:
        yield repo
    finally:
        shutil.rmtree(private, ignore_errors=True)
