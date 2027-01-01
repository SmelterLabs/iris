"""Build the Windows installer that gets published, then check it for build machine paths.

Usage:
    python scripts/build_release.py

Differs from `pnpm run tauri build` in three ways:
  - source paths are rewritten (`--remap-path-prefix`), so the program names no folder or user of
    this machine;
  - `IRIS_RELEASE_BUILD=1` makes `src-tauri/build.rs` leave the checkout folder out of the build;
  - output goes to `src-tauri/target/installer`, apart from everyday builds, so a running copy of
    the app is never overwritten and neither build invalidates the other's cache.

The installer's path is printed only when `scripts/check_release_paths.py` passes. Publish that
file and no other.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import build_plugin_archive
import check_release_paths

ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / "src-tauri" / "target" / "installer"
INSTALLERS = TARGET / "release" / "bundle" / "nsis"
BUNDLED_PLUGIN_DIR_NAME = "bridge-plugin"


def verify_installer_bundled_plugin(installer: Path, plugin_dir: Path) -> list[str]:
    """Unpack `installer` and verify its bundled `bridge-plugin/` matches `plugin_dir`."""
    with tempfile.TemporaryDirectory(prefix="iris-installer-plugin-") as temporary:
        root = Path(temporary)
        check_release_paths.unpack(installer, root)
        candidates = [
            path
            for path in sorted(root.rglob(BUNDLED_PLUGIN_DIR_NAME))
            if path.is_dir()
        ]
        if len(candidates) != 1:
            raise ValueError(
                f"expected one {BUNDLED_PLUGIN_DIR_NAME}/ folder in {installer.name}, "
                f"found {len(candidates)}"
            )
        return build_plugin_archive.verify_bundled_plugin_dir(candidates[0], plugin_dir)


def remap_flags(root: Path, home: Path, cargo_home: Path, rustup_home: Path) -> list[str]:
    """rustc uses the last matching prefix, so the most specific folder comes last."""
    folders = [(home, "/home"), (rustup_home, "/rustup"), (cargo_home, "/cargo"), (root, "/iris")]
    folders.sort(key=lambda pair: len(pair[0].parts))
    return [f"--remap-path-prefix={folder}={name}" for folder, name in folders]


def release_environment(env: dict[str, str]) -> dict[str, str]:
    home = Path.home()
    flags = remap_flags(
        ROOT,
        home,
        Path(env.get("CARGO_HOME") or home / ".cargo"),
        Path(env.get("RUSTUP_HOME") or home / ".rustup"),
    )
    # The encoded form is separated by 0x1f, so folders with spaces survive. It replaces
    # RUSTFLAGS, so flags already set there are carried over.
    encoded = env.get("CARGO_ENCODED_RUSTFLAGS")
    existing = encoded.split("\x1f") if encoded else env.get("RUSTFLAGS", "").split()
    return {
        **env,
        "CARGO_ENCODED_RUSTFLAGS": "\x1f".join([*existing, *flags]),
        "CARGO_TARGET_DIR": str(TARGET),
        "IRIS_RELEASE_BUILD": "1",
    }


def main() -> int:
    if sys.platform != "win32":
        print("the published installer is built on Windows", file=sys.stderr)
        return 2
    pnpm = shutil.which("pnpm")
    if pnpm is None:
        print("pnpm is not on PATH", file=sys.stderr)
        return 2
    try:
        check_release_paths.seven_zip()  # Fail now rather than after the build.
        build_plugin_archive.verify_plugin_source_for_resource_bundling(
            build_plugin_archive.PLUGIN_SRC
        )
    except (check_release_paths.CheckError, FileNotFoundError, ValueError) as error:
        print(error, file=sys.stderr)
        return 2
    # Leave only the installer of this run, so an older one cannot be published by mistake.
    shutil.rmtree(INSTALLERS, ignore_errors=True)
    build = subprocess.run(
        [pnpm, "run", "tauri", "build", "--bundles", "nsis", "--", "--locked"],
        cwd=ROOT,
        env=release_environment(dict(os.environ)),
    )
    if build.returncode != 0:
        return build.returncode
    installers = sorted(INSTALLERS.glob("*.exe"))
    if len(installers) != 1:
        print(f"expected one installer in {INSTALLERS}, found {len(installers)}", file=sys.stderr)
        return 2
    # `dist` is compressed inside the program, so it is checked at its source.
    result = check_release_paths.main([str(installers[0]), str(ROOT / "dist")])
    if result != 0:
        return result
    try:
        bundled_files = verify_installer_bundled_plugin(
            installers[0], build_plugin_archive.PLUGIN_SRC
        )
    except (check_release_paths.CheckError, FileNotFoundError, ValueError, OSError) as error:
        print(f"bundled bridge plugin check failed: {error}", file=sys.stderr)
        return 1
    print(f"{installers[0].name}: verified {len(bundled_files)} bundled bridge-plugin files")
    archive, checksum, _ = build_plugin_archive.build_plugin_archive(
        build_plugin_archive.PLUGIN_SRC, INSTALLERS
    )
    archive_check = check_release_paths.main([str(archive)])
    if archive_check != 0:
        return archive_check
    print(f"ready to publish: {installers[0]}")
    print(f"ready to publish: {archive}")
    print(f"ready to publish: {checksum}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
