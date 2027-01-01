"""Fail when a finished installer contains a path from the machine that built it.

Compilers write source locations into programs, so an ordinary build carries the builder's user
name and folder layout. `scripts/build_release.py` strips them; this check unpacks the result and
proves it.

Usage:
    python scripts/check_release_paths.py INSTALLER_ARCHIVE_OR_FOLDER ...

An installer is unpacked, and both the installer and every file inside it are scanned: `.exe` with
7-Zip on any system, `.dmg` on macOS, `.deb` and `.AppImage` on Linux. The bridge plugin archive (`.tar.gz`) is read
file by file too. A folder is scanned file by file: pass the frontend output (`dist`) as well, because its
files sit compressed inside the program, where a scan cannot read them.

Two things count as a leak, in UTF-8 or UTF-16, in any letter case, with either slash:
  - this machine's own folders: the checkout, the main checkout of a worktree, the home folder,
    and the Cargo and Rust folders;
  - any other user profile path (`C:\\Users\\<name>`, `/home/<name>/`, `/Users/<name>/`), so an
    installer built on another machine can be checked too.

The shared libraries in a Linux package are left out: Iris builds none, and those the packager adds
are published by other projects, with their authors' folders in them.

Exit status: 0 clean, 1 a path was found, 2 the check could not be carried out.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zlib
from collections import Counter
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROGRAMS = {"iris", "iris.exe"}
INSTALLERS = {".exe", ".dmg", ".deb", ".appimage"}
# Windows folders under `Users` that name no person.
SHARED_PROFILES = {"public", "default", "all users"}
ENCODINGS = ("utf-8", "utf-16-le")


class CheckError(Exception):
    """The check could not run, which must never read as a pass."""


def build_folders() -> list[Path]:
    """The folders of this machine that a build can leak."""
    home = Path.home()
    folders = [
        ROOT,
        home,
        Path(os.environ.get("CARGO_HOME") or home / ".cargo"),
        Path(os.environ.get("RUSTUP_HOME") or home / ".rustup"),
    ]
    common = subprocess.run(
        ["git", "rev-parse", "--git-common-dir"], cwd=ROOT, capture_output=True, text=True
    )
    if common.returncode == 0 and common.stdout.strip():
        folders.append((ROOT / common.stdout.strip()).resolve().parent)
    # A folder inside another one listed here is found, and counted, through the outer one.
    unique = list(dict.fromkeys(folders))
    return [f for f in unique if not any(other in f.parents for other in unique)]


def _separator(encoding: str) -> bytes:
    return b"(?:" + rb"[\\/]" + "\0".encode("ascii") * (encoding != "utf-8") + b")+"


def _folder_pattern(folder: Path, encoding: str) -> re.Pattern[bytes]:
    parts = [part for part in re.split(r"[\\/]+", str(folder)) if part]
    body = _separator(encoding).join(re.escape(part.encode(encoding)) for part in parts)
    # No word boundary: a program stores its strings end to end, so any character can follow.
    return re.compile(body, re.IGNORECASE)


def _profile_pattern(encoding: str) -> re.Pattern[bytes]:
    nul = b"\0" if encoding != "utf-8" else b""
    sep = _separator(encoding)

    def text(value: str) -> bytes:
        return re.escape(value.encode(encoding))

    name = rb"((?:[^\\/:*?\"'<>|\x00-\x20{}$%]" + nul + rb"){1,64})"
    windows = rb"[a-z]" + nul + text(":") + sep + text("Users") + sep + name
    unix = text("/") + b"(?:" + text("home") + b"|" + text("Users") + b")"
    return re.compile(b"(?:" + windows + b"|" + unix + text("/") + name + text("/") + b")", re.I)


def find_paths(data: bytes, folders: list[Path]) -> Counter[str]:
    """Every machine path in `data`, with how often it occurs."""
    found: Counter[str] = Counter()
    for encoding in ENCODINGS:
        for folder in folders:
            count = len(_folder_pattern(folder, encoding).findall(data))
            if count:
                found[str(folder)] += count
        for match in _profile_pattern(encoding).finditer(data):
            name = (match[1] or match[2]).decode(encoding, "replace")
            text = match[0].decode(encoding, "replace")
            if name.lower() not in SHARED_PROFILES and not any(
                _folder_pattern(folder, "utf-8").match(text.encode()) for folder in folders
            ):
                found[text] += 1
    return found


def seven_zip() -> str:
    candidates = [shutil.which(name) for name in ("7z", "7zz")]
    for variable in ("ProgramFiles", "ProgramFiles(x86)"):
        if os.environ.get(variable):
            candidates.append(str(Path(os.environ[variable]) / "7-Zip" / "7z.exe"))
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return candidate
    raise CheckError("7-Zip is needed to unpack the installer: install it or put `7z` on PATH")


def _run(command: list[str], cwd: Path | None = None) -> None:
    try:
        result = subprocess.run(
            command, cwd=cwd, capture_output=True, text=True, errors="replace"
        )
    except FileNotFoundError as error:
        raise CheckError(f"{command[0]} is needed to unpack this installer") from error
    if result.returncode != 0:
        raise CheckError(f"{command[0]} failed: {result.stderr.strip()}")


def _unpack_dmg(image: Path, into: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="iris-dmg-") as mount:
        _run(["hdiutil", "attach", str(image), "-nobrowse", "-readonly", "-mountpoint", mount])
        try:
            for app in Path(mount).glob("*.app"):
                shutil.copytree(app, into / app.name, symlinks=True)
        finally:
            _run(["hdiutil", "detach", mount, "-force"])


def unpack(installer: Path, into: Path) -> None:
    kind = installer.suffix.lower()
    if kind == ".dmg":
        _unpack_dmg(installer, into)
    elif kind == ".deb":
        _run(["dpkg-deb", "--extract", str(installer), str(into)])
    elif kind == ".appimage":
        _run([str(installer.resolve()), "--appimage-extract"], cwd=into)
    else:
        _run([seven_zip(), "x", "-y", f"-o{into}", str(installer)])
    if not any(path.name.lower() in PROGRAMS and path.is_file() for path in into.rglob("*")):
        raise CheckError(f"{installer} unpacked without the program: not an installer of this app")


def scan_archive(archive: Path, folders: list[Path]) -> tuple[int, dict[str, Counter[str]]]:
    """Read the files inside a `.tar.gz`, without writing them anywhere."""
    count, hits = 0, {}
    try:
        with tarfile.open(archive, "r:gz") as tar:
            for member in tar:
                content = tar.extractfile(member)
                if content is None:
                    continue
                count += 1
                if found := find_paths(content.read(), folders):
                    hits[member.name] = found
    except (tarfile.TarError, EOFError, zlib.error) as error:
        raise CheckError(f"could not read {archive}: {error}") from error
    if not count:
        raise CheckError(f"nothing to check in {archive}")
    return count, hits


def _shared_library(path: Path) -> bool:
    return ".so" in path.suffixes


def scan_folder(
    folder: Path, folders: list[Path], skip: Callable[[Path], bool] = lambda _: False
) -> tuple[int, dict[str, Counter[str]]]:
    # A link is scanned where it points, if that is inside the folder.
    files = [p for p in sorted(folder.rglob("*")) if p.is_file() and not p.is_symlink()]
    files = [path for path in files if not skip(path)]
    if not files:
        raise CheckError(f"nothing to check in {folder}")
    hits = {
        path.relative_to(folder).as_posix(): found
        for path in files
        if (found := find_paths(path.read_bytes(), folders))
    }
    return len(files), hits


def check(target: Path, folders: list[Path]) -> bool:
    """Scan one installer, archive or folder and print the result. True when it is clean."""
    if target.is_dir():
        count, hits = scan_folder(target, folders)
    elif target.is_file() and target.suffix.lower() in INSTALLERS:
        with tempfile.TemporaryDirectory(prefix="iris-installer-") as temporary:
            unpack(target, Path(temporary))
            linux = target.suffix.lower() in {".deb", ".appimage"}
            skip = _shared_library if linux else lambda _: False
            count, hits = scan_folder(Path(temporary), folders, skip)
        # An AppImage is those same files again, the libraries among them.
        raw = b"" if target.suffix.lower() == ".appimage" else target.read_bytes()
        if found := find_paths(raw, folders):
            hits[target.name] = found
    elif target.is_file() and target.name.lower().endswith(".tar.gz"):
        count, hits = scan_archive(target, folders)
    else:
        raise CheckError(f"not a folder, an installer or a .tar.gz archive: {target}")
    for name, found in hits.items():
        for text, times in found.most_common():
            print(f"{target.name}: {name}: {text} ({times}x)")
    if not hits:
        print(f"{target.name}: no build machine paths in {count} files")
    return not hits


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: check_release_paths.py INSTALLER_ARCHIVE_OR_FOLDER ...", file=sys.stderr)
        return 2
    try:
        folders = build_folders()
        clean = [check(Path(target), folders) for target in argv]
    except (CheckError, OSError) as error:
        print(f"check not completed: {error}", file=sys.stderr)
        return 2
    if not all(clean):
        print("do not publish: the files above contain paths of the build machine", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
