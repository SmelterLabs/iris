"""Plugin version and code fingerprint reported by ``iris-gateway-bridge``.

Both values are captured when the module is loaded so they describe the code
actually running in the gateway process (not files copied onto disk later before
a restart). The fingerprint hashes every top-level non-hidden ``.py`` file in
this plugin directory with line endings normalized to LF, matching the digest
stamped into Iris at build time.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any, Optional

PLUGIN_DIR = Path(__file__).resolve().parent


def read_plugin_version(plugin_dir: Path) -> Optional[str]:
    """Read the top-level ``version:`` scalar from ``plugin.yaml``."""
    yaml_path = plugin_dir / "plugin.yaml"
    try:
        text = yaml_path.read_text(encoding="utf-8")
    except OSError:
        return None
    for raw_line in text.splitlines():
        if not raw_line or raw_line[0].isspace():
            continue
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("version:"):
            value = line[len("version:") :].split("#", 1)[0].strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1].strip()
            return value or None
    return None


def normalize_line_endings(data: bytes) -> bytes:
    """Normalize CRLF and bare CR line endings to LF so line endings never change the digest."""
    return data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def compute_code_fingerprint(plugin_dir: Path) -> Optional[str]:
    """SHA-256 hex digest of all top-level non-hidden ``.py`` files in ``plugin_dir``."""
    try:
        names = sorted(
            entry.name
            for entry in plugin_dir.iterdir()
            if entry.is_file() and not entry.name.startswith(".") and entry.name.endswith(".py")
        )
    except OSError:
        return None
    if not names:
        return None
    hasher = hashlib.sha256()
    for name in names:
        try:
            raw = (plugin_dir / name).read_bytes()
        except OSError:
            return None
        normalized = normalize_line_endings(raw)
        hasher.update(name.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(str(len(normalized)).encode("ascii"))
        hasher.update(b"\x00")
        hasher.update(normalized)
        hasher.update(b"\x00")
    return hasher.hexdigest()


_LOADED_VERSION: Optional[str] = read_plugin_version(PLUGIN_DIR)
_LOADED_FINGERPRINT: Optional[str] = compute_code_fingerprint(PLUGIN_DIR)


def _update_capability_fields() -> dict[str, Any]:
    """Read self-update capability and latest job state from ``bridge_update`` (fails open)."""
    try:
        from . import bridge_update
    except ImportError:
        import importlib.util

        path = PLUGIN_DIR / "bridge_update.py"
        if not path.is_file():
            return {}
        try:
            spec = importlib.util.spec_from_file_location("_iris_bridge_update_meta", path)
            if spec is None or spec.loader is None:
                return {}
            bridge_update = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(bridge_update)
        except Exception:
            return {}
    try:
        return bridge_update.public_capability_and_state(PLUGIN_DIR)
    except Exception:
        return {}


def bridge_meta(api_version: int = 1) -> dict[str, Any]:
    """Metadata dict embedded under ``"bridge"`` in HTTP and ``plugin-rpc-v1`` replies."""
    meta: dict[str, Any] = {"version": api_version}
    if _LOADED_VERSION:
        meta["plugin_version"] = _LOADED_VERSION
    if _LOADED_FINGERPRINT:
        meta["fingerprint"] = _LOADED_FINGERPRINT
    meta.update(_update_capability_fields())
    return meta
