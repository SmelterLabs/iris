"""Whether a path stays on this computer, found out without opening anything elsewhere.

On Windows, opening a path on another computer signs the account in to that computer. A project
that someone else prepared can hold links, and git files that name a path, so every route that
looks into folders asks here before Windows follows either of them:

- ``names_elsewhere`` judges the text of a path and touches no disk.
- ``check`` reads the links on a path one at a time, by their text, and raises ``LeadsAway`` when
  one of them leaves this computer. When it returns, the path can be opened as usual: what a local
  link leads to is always answered by Windows itself.
- ``look`` is for the entries of a listed folder, ``named_by`` for a path written in a file.

Only links are judged by ``check``. A folder the user keeps on a network drive stays usable, and
so do the links inside it that lead to the same share. On other systems following a link signs in
nowhere, and every function here answers as the system does.

The desktop app has the same rule for its own computer (``src-tauri/src/local_links.rs``). Keep the
two alike.
"""

from __future__ import annotations

import errno
import ntpath
import os
import re
import stat
from typing import Any, Iterator, NamedTuple, Optional

_WINDOWS = os.name == "nt"
_VERBATIM = "\\\\?\\"
_SYMLINK = 0xA000000C
_JUNCTION = 0xA0000003
_INVALID_NAME = (123, 161)
# Set in the tag of everything that stands for another path.
_STANDS_FOR_ANOTHER_PATH = 0x20000000
# Windows gives up on a path that leads through more than 63 links.
_MAX_STEPS = 300

_LETTER = re.compile(r"(?:\\\\\?\\)?([A-Za-z]:)(?=\\|\Z)")
# A local volume without a letter, as one that is mounted in a folder.
_VOLUME = re.compile(
    r"\\\\\?\\(?:Volume\{[0-9a-f-]+\}|GLOBALROOT\\Device\\HarddiskVolume(?:ShadowCopy)?[0-9]+)(?=\\|\Z)",
    re.IGNORECASE | re.ASCII,
)
_VOLUME_DEVICE = re.compile(r"\\Device\\HarddiskVolume(?:ShadowCopy)?[0-9]+(?=\\|\Z)", re.IGNORECASE | re.ASCII)
_SHARE = re.compile(r"\\\\\?\\UNC\\[^\\]+\\[^\\]+(?=\\|\Z)", re.IGNORECASE)
# Names at the top of the system's own name space. A link to one of them can mean a device.
_SYSTEM_NAMES = frozenset({"??", "device", "dosdevices", "global??", "sessions", "silos", "arcname", "systemroot"})


class LeadsAway(OSError):
    """A path or a link that leads to another computer, or to a place not known to be on this one."""


def names_elsewhere(text: str) -> bool:
    """Whether a path is written as one on a network share or a device. No name of a file on Windows
    can hold a ``?``, but one way to write a network path does."""
    if not _WINDOWS:
        return text.startswith(("\\\\", "//"))
    text = text.replace("/", "\\")
    return "?" in text or text.startswith("\\\\") or ntpath.normpath(text).startswith("\\\\")


def exact(path: str) -> str:
    """The form of an absolute path in which Windows takes every name as it is written. In the usual
    form it reads ``x.`` as ``x``, which can be another entry of the same folder."""
    if not _WINDOWS or path.startswith(_VERBATIM):
        return path
    path = os.path.abspath(path)
    if path.startswith("\\\\.\\"):
        return path
    return f"{_VERBATIM}UNC{path[1:]}" if path.startswith("\\\\") else _VERBATIM + path


def check(path: str) -> None:
    """Raise ``LeadsAway`` when a link on an absolute path leaves this computer, and ``OSError`` when
    a link cannot be followed. A path that is not there passes: opening it fails as usual."""
    if _WINDOWS:
        _follow(path)


def realpath(path: str) -> str:
    """``os.path.realpath`` for a path that passes ``check``."""
    check(path)
    return os.path.realpath(path)


def is_file(path: str) -> bool:
    """``os.path.isfile``. A link that leads away counts as a file, because it is there."""
    try:
        check(path)
    except LeadsAway:
        return True
    except OSError:
        return False
    return os.path.isfile(path)


def named_by(folder: str, text: str) -> str:
    """The path that a file in ``folder`` names, such as the ``.git`` file of a linked worktree.
    Raises ``LeadsAway`` before anything there is opened."""
    if not _WINDOWS:
        return os.path.join(folder, text)
    folder = folder[len(_VERBATIM) :] if _LETTER.match(folder) and folder.startswith(_VERBATIM) else folder
    path = os.path.abspath(os.path.join(folder, text))
    if names_elsewhere(text) or names_elsewhere(path):
        # A folder on a share may name a place on that same share.
        own, named = (ntpath.splitdrive(place)[0].casefold() for place in (os.path.abspath(folder), path))
        if "?" in text or own != named or not own.startswith("\\\\") or own.startswith(("\\\\.", "\\\\?")):
            raise LeadsAway(errno.EACCES, "The path leads to another computer")
    check(path)
    return path


# --------------------------------------------------------------------------- the entries of a folder


class Look(NamedTuple):
    """What an entry of a folder is, once links are followed."""

    is_dir: bool
    is_file: bool
    size: Optional[int]


def is_link(entry: Any) -> bool:
    """Whether an ``os.DirEntry`` is a link or a junction, on every version of Python."""
    return entry.is_symlink() or (_WINDOWS and is_link_status(entry.stat(follow_symlinks=False)))


def is_link_status(info: os.stat_result) -> bool:
    """The same from the answer of ``os.lstat``."""
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_reparse_tag", 0) & _STANDS_FOR_ANOTHER_PATH)


def look(entry: Any) -> Look:
    """What an entry is, from a folder that was listed by its ``exact`` path. A link that leads away
    is a folder or a file by what the link itself records, and has no size. ``OSError`` for an
    entry that cannot be examined, such as a broken link."""
    if _WINDOWS and is_link(entry):
        try:
            check(entry.path)
        except LeadsAway:
            folder = bool(entry.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_DIRECTORY)
            return Look(folder, not folder, None)
        found = os.stat(entry.path)
        is_file = stat.S_ISREG(found.st_mode)
        return Look(stat.S_ISDIR(found.st_mode), is_file, found.st_size if is_file else None)
    if entry.is_dir():
        return Look(True, False, None)
    if not entry.is_file():
        return Look(False, False, None)
    try:
        return Look(False, True, entry.stat().st_size)
    except OSError:
        return Look(False, True, None)


# --------------------------------------------------------------------------- following links


class _Place(NamedTuple):
    """How far a path has been followed."""

    drive: str
    names: "tuple[str, ...]"  # with no link left in them
    # A relative link starts from the way that led here. Behind a junction that can be the name of
    # the junction or the place it leads to, depending on what lies between. Windows does not say
    # which, so every way is looked at.
    ways: "frozenset[tuple[str, tuple[str, ...]]]"


def _leads_away() -> LeadsAway:
    return LeadsAway(errno.EACCES, "A link leads to another computer")


def _names(text: str) -> "tuple[str, ...]":
    return tuple(name for name in text.split("\\") if name)


def _at(drive: str, names: "tuple[str, ...]" = ()) -> _Place:
    return _Place(drive, names, frozenset({(drive, names)}))


def _on_drive(letter: str) -> _Place:
    """The top of a drive letter. The letter can stand for a folder of another drive, and that of a
    network drive stands for a share."""
    real = exact(os.path.realpath(letter + "\\"))
    if top := _LETTER.match(real):
        return _at(_VERBATIM + top[1], _names(real[top.end() :]))
    if top := (_VOLUME.match(real) or _SHARE.match(real)):
        return _at(top[0], _names(real[top.end() :]))
    return _at(_VERBATIM + letter)


def _start(path: str) -> "Optional[tuple[_Place, str]]":
    """Where a path that names a local disk starts, and the text after that."""
    if disk := _LETTER.match(path):
        return _on_drive(disk[1]), path[disk.end() :]
    if disk := _VOLUME.match(path):
        return _at(disk[0]), path[disk.end() :]
    return None


def _follow(path: str) -> "set[_Place]":
    """The places an absolute path can lead to. Empty when it leads nowhere."""
    path = exact(path)
    if share := _SHARE.match(path):  # the caller's own path may name one
        start = _at(share[0]), path[share.end() :]
    elif (start := _start(path)) is None:
        raise _leads_away()
    return _walk(start[0], _names(start[1]), {})


def _walk(at: _Place, ahead: "tuple[str, ...]", known: "dict[Any, set[_Place]]") -> "set[_Place]":
    """Go on from ``at`` by the names ``ahead``, up to the first link and then along it."""
    key = (at, ahead)
    if key in known:  # also the answer for a link that leads back to itself
        return known[key]
    if len(known) >= _MAX_STEPS:
        raise OSError(errno.ELOOP, "Too many links")
    found = known[key] = set()
    while ahead:
        # "name:stream" opens the link "name", and only "name" shows that it is one.
        name, ahead = ahead[0].partition(":")[0], ahead[1:]
        here = "\\".join([at.drive, *at.names, name])
        try:
            tag = getattr(os.lstat(here), "st_reparse_tag", 0)
        except PermissionError:
            tag = 0  # Windows lets an account pass through a folder that it may not examine
        except OSError as error:
            if isinstance(error, (FileNotFoundError, NotADirectoryError)) or error.winerror in _INVALID_NAME:
                return found
            raise
        by_name = frozenset((drive, (*names, name)) for drive, names in at.ways)
        if not tag & _STANDS_FOR_ANOTHER_PATH:
            at = _Place(at.drive, (*at.names, name), by_name)
            continue
        if tag == _JUNCTION:
            for end in _walk(*_junction_target(os.readlink(here)), known):
                ways = by_name | end.ways | {(end.drive, end.names)}
                found |= _walk(end._replace(ways=ways), ahead, known)
        elif tag == _SYMLINK:
            for start, names in _symlink_targets(at, os.readlink(here)):
                found |= _walk(start, names + ahead, known)
        else:
            raise _leads_away()
        return found
    found.add(at)
    return found


def _junction_target(target: str) -> "tuple[_Place, tuple[str, ...]]":
    if _VOLUME_DEVICE.match(target):
        target = f"{_VERBATIM}GLOBALROOT{target}"
    return _local_target(target)


def _local_target(target: str) -> "tuple[_Place, tuple[str, ...]]":
    start = _start(target)
    # Windows does not look at ``..`` behind a drive, so it is not a place to guess.
    if start is None or not {".", ".."}.isdisjoint(start[1].split("\\")):
        raise _leads_away()
    return start[0], _names(start[1])


def _symlink_targets(at: _Place, target: str) -> "Iterator[tuple[_Place, tuple[str, ...]]]":
    """Where to start again for a symbolic link in ``at``, and by which names."""
    if _start(target) is not None or target[:2].replace("/", "\\") == "\\\\":
        yield _local_target(target)
        return
    if "/" in target:  # no name can hold one, and only ``\\`` separates names here
        return
    names = target.split("\\")
    from_the_top = target.startswith("\\")
    if from_the_top and (_SHARE.match(at.drive) or names[1].partition(":")[0].casefold() in _SYSTEM_NAMES):
        raise _leads_away()
    for drive, way in at.ways:
        # ``..`` drops the name before it, whatever that is.
        steps = [] if from_the_top else list(way)
        for before, step in zip(["", *names], names):
            if step == "..":
                if not steps:
                    break
                steps.pop()
            elif step not in ("", ".") or (before, step) == (".", ""):
                # Windows ignores a repeated separator, but after ``.`` it leaves an empty name,
                # which is what a ``..`` further on takes back.
                steps.append(step)
        else:
            yield _at(drive), tuple(step for step in steps if step)
