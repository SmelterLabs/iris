"""Build the verified ``iris-gateway-bridge`` release archive and SHA-256 checksum.

Usage:
    python scripts/build_plugin_archive.py [--out-dir <dir>]

Produces two release assets:
  - ``iris-gateway-bridge.tar.gz``: deterministic gzip-compressed tar archive
    containing only the top-level non-hidden plugin files (``plugin.yaml``,
    ``README.md``, and ``*.py``) under ``iris-gateway-bridge/``. Never includes
    ``tests/``, caches, dotfiles, or links.
  - ``iris-gateway-bridge.tar.gz.sha256``: standard ``<sha256>  iris-gateway-bridge.tar.gz``
    checksum file verified by gateways during ``stable`` self-updates.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import re
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN_SRC = ROOT / "plugins" / "iris-gateway-bridge"
ARCHIVE_NAME = "iris-gateway-bridge.tar.gz"
CHECKSUM_NAME = f"{ARCHIVE_NAME}.sha256"
ALLOWED_PY_RE = re.compile(r"^[A-Za-z0-9_]+\.py$")


def plugin_archive_files(plugin_dir: Path) -> list[Path]:
    """Return sorted top-level non-hidden files included in the published plugin archive."""
    if not plugin_dir.is_dir():
        raise FileNotFoundError(f"Plugin directory not found: {plugin_dir}")
    selected: list[Path] = []
    for entry in sorted(plugin_dir.iterdir(), key=lambda p: p.name):
        if entry.is_symlink() or not entry.is_file():
            continue
        name = entry.name
        if name.startswith("."):
            continue
        if name in ("plugin.yaml", "README.md") or ALLOWED_PY_RE.match(name):
            selected.append(entry)
    names = {p.name for p in selected}
    for required in ("plugin.yaml", "__init__.py", "bridge_info.py"):
        if required not in names:
            raise ValueError(f"Required plugin file missing from {plugin_dir}: {required}")
    return selected


def build_plugin_archive(plugin_dir: Path, out_dir: Path) -> tuple[Path, Path, str]:
    """Create ``iris-gateway-bridge.tar.gz`` and ``.sha256`` in ``out_dir``.

    Returns ``(archive_path, checksum_path, sha256_hex)``.
    """
    files = plugin_archive_files(plugin_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    archive_path = out_dir / ARCHIVE_NAME
    checksum_path = out_dir / CHECKSUM_NAME

    tar_buf = io.BytesIO()
    with tarfile.open(fileobj=tar_buf, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for path in files:
            data = path.read_bytes()
            info = tarfile.TarInfo(name=f"iris-gateway-bridge/{path.name}")
            info.size = len(data)
            info.mode = 0o644
            info.mtime = 0
            info.uid = 0
            info.gid = 0
            info.uname = ""
            info.gname = ""
            tar.addfile(info, io.BytesIO(data))

    gz_buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=gz_buf, mtime=0) as gz:
        gz.write(tar_buf.getvalue())

    archive_bytes = gz_buf.getvalue()
    archive_path.write_bytes(archive_bytes)
    digest = hashlib.sha256(archive_bytes).hexdigest()
    checksum_path.write_text(f"{digest}  {ARCHIVE_NAME}\n", encoding="utf-8", newline="\n")
    return archive_path, checksum_path, digest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build iris-gateway-bridge release archive + SHA-256")
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=ROOT / "src-tauri" / "target" / "installer" / "release" / "bundle" / "nsis",
        help="Output directory for the archive and checksum",
    )
    args = parser.parse_args(argv)
    archive, checksum, digest = build_plugin_archive(PLUGIN_SRC, args.out_dir)
    print(f"archive:  {archive}")
    print(f"checksum: {checksum} ({digest})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
