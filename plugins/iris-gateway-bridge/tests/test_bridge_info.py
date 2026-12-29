"""Tests for plugin version and code fingerprint helpers in ``bridge_info.py``."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path


def _load_bridge_info():
    path = Path(__file__).resolve().parents[1] / "bridge_info.py"
    spec = importlib.util.spec_from_file_location("iris_bridge_info_test", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_bridge_meta_reports_plugin_yaml_version_and_fingerprint():
    mod = _load_bridge_info()
    plugin_dir = Path(__file__).resolve().parents[1]
    meta = mod.bridge_meta(1)
    assert meta["version"] == 1
    assert meta["plugin_version"] == mod.read_plugin_version(plugin_dir)
    assert meta["plugin_version"] is not None
    assert meta["fingerprint"] == mod.compute_code_fingerprint(plugin_dir)
    assert len(meta["fingerprint"]) == 64


def test_read_plugin_version_handles_quotes_comments_and_missing(tmp_path):
    mod = _load_bridge_info()
    assert mod.read_plugin_version(tmp_path) is None

    (tmp_path / "plugin.yaml").write_text(
        "# header\nname: iris-gateway-bridge\nversion: '0.14.0' # current\n",
        encoding="utf-8",
    )
    assert mod.read_plugin_version(tmp_path) == "0.14.0"

    (tmp_path / "plugin.yaml").write_text('version: "1.2.3"\n', encoding="utf-8")
    assert mod.read_plugin_version(tmp_path) == "1.2.3"


def test_fingerprint_is_insensitive_to_line_endings_and_non_code_files(tmp_path):
    mod = _load_bridge_info()
    lf_dir = tmp_path / "lf"
    crlf_dir = tmp_path / "crlf"
    lf_dir.mkdir()
    crlf_dir.mkdir()

    (lf_dir / "__init__.py").write_bytes(b"def register(ctx):\n    return 1\n")
    (lf_dir / "helper.py").write_bytes(b"VALUE = 'abc'\n")
    (lf_dir / "plugin.yaml").write_text("version: 0.14.0\n", encoding="utf-8")
    (lf_dir / "README.md").write_text("Docs A\n", encoding="utf-8")

    (crlf_dir / "__init__.py").write_bytes(b"def register(ctx):\r\n    return 1\r\n")
    (crlf_dir / "helper.py").write_bytes(b"VALUE = 'abc'\r")
    (crlf_dir / "plugin.yaml").write_text("version: 0.15.0\r\n", encoding="utf-8")
    (crlf_dir / "README.md").write_text("Docs B\r\n", encoding="utf-8")
    (crlf_dir / ".hidden.py").write_bytes(b"IGNORED = True\n")
    (crlf_dir / "tests").mkdir()
    (crlf_dir / "tests" / "test_ignored.py").write_bytes(b"assert True\n")

    fp_lf = mod.compute_code_fingerprint(lf_dir)
    fp_crlf = mod.compute_code_fingerprint(crlf_dir)
    assert fp_lf is not None
    assert fp_lf == fp_crlf

    # Changing a code file changes the fingerprint.
    (crlf_dir / "helper.py").write_bytes(b"VALUE = 'xyz'\n")
    assert mod.compute_code_fingerprint(crlf_dir) != fp_lf
