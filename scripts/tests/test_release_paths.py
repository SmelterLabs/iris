"""Tests for the release build's path rewriting and the installer check."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import build_plugin_archive
import build_release
import check_release_paths as check

CHECKOUT = Path("C:/work/demo-app")


def found(data: bytes) -> dict[str, int]:
    return dict(check.find_paths(data, [CHECKOUT]))


@pytest.mark.parametrize("encoding", ["utf-8", "utf-16-le"])
@pytest.mark.parametrize(
    "text",
    [
        r"C:\work\demo-app\src\main.rs",
        "c:/WORK/demo-app/src/main.rs",
        r"C:\\work\\demo-app\\src",
        r"C:\Users\alex\.cargo\registry\src\lib.rs",
        "file:///D:/Users/alex/notes",
        "/home/alex/project/main.c",
        "/Users/alex/project/main.c",
        # A program stores its strings end to end, with nothing between them.
        r"some-eventC:\work\demo-app2026-01-01T00:00:00Z",
        "some-event/home/alex/project/main.c",
    ],
)
def test_machine_paths_are_found(text: str, encoding: str) -> None:
    assert found(b"\x01\x00" + text.encode(encoding) + b"\x00\x00")


@pytest.mark.parametrize("encoding", ["utf-8", "utf-16-le"])
@pytest.mark.parametrize(
    "text",
    [
        "/cargo/registry/src/demo/lib.rs",
        "/iris/src-tauri/src/lib.rs",
        r"C:\work\other-app\main.rs",
        r"C:\Users\Public\Desktop",
        "https://example.com/home/",
    ],
)
def test_other_text_is_not_a_leak(text: str, encoding: str) -> None:
    assert found(b"\x01\x00" + text.encode(encoding) + b"\x00\x00") == {}


def test_a_known_folder_is_counted_once() -> None:
    data = rb"C:\Users\alex\a.rs C:\Users\alex\b.rs"
    assert dict(check.find_paths(data, [Path("C:/Users/alex")])) == {str(Path("C:/Users/alex")): 2}


def test_folder_scan_reports_the_file(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    (tmp_path / "clean.js").write_text("ok")
    assert check.main([str(tmp_path)]) == 0
    (tmp_path / "leak.js").write_text(r"C:\Users\alex\demo.ts")
    assert check.main([str(tmp_path)]) == 1
    assert "leak.js" in capsys.readouterr().out


def test_a_check_that_cannot_run_does_not_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert check.main([]) == 2
    assert check.main([str(tmp_path / "missing.exe")]) == 2
    assert check.main([str(tmp_path)]) == 2  # nothing in it
    installer = tmp_path / "setup.exe"
    installer.write_bytes(b"not an installer")
    monkeypatch.setattr(check, "unpack", lambda *_: (_ for _ in ()).throw(check.CheckError("no")))
    assert check.main([str(installer)]) == 2


def test_the_plugin_archive_is_unpacked_and_scanned(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    archive, _, _ = build_plugin_archive.build_plugin_archive(
        build_plugin_archive.PLUGIN_SRC, tmp_path / "clean"
    )
    assert check.main([str(archive)]) == 0

    source = tmp_path / "plugin"
    source.mkdir()
    for name in ("plugin.yaml", "bridge_info.py"):
        (source / name).write_text("ok")
    (source / "__init__.py").write_text(r"C:\Users\alex\demo.py")
    leaking, _, _ = build_plugin_archive.build_plugin_archive(source, tmp_path / "leaking")
    assert check.main([str(leaking)]) == 1
    assert "iris-gateway-bridge/__init__.py" in capsys.readouterr().out

    for broken in (b"not an archive", archive.read_bytes()[:400]):
        leaking.write_bytes(broken)
        assert check.main([str(leaking)]) == 2


def test_unpacking_must_yield_the_program(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(check, "seven_zip", lambda: sys.executable)
    monkeypatch.setattr(
        check.subprocess, "run", lambda *a, **k: type("Done", (), {"returncode": 0, "stderr": ""})()
    )
    with pytest.raises(check.CheckError):
        check.unpack(tmp_path / "setup.exe", tmp_path)
    (tmp_path / "iris.exe").write_bytes(b"")
    check.unpack(tmp_path / "setup.exe", tmp_path)


@pytest.mark.parametrize(
    ("name", "tool"),
    [("Iris.dmg", "hdiutil"), ("iris.deb", "dpkg-deb"), ("Iris.AppImage", "Iris.AppImage")],
)
def test_each_installer_is_unpacked_with_its_own_tool(
    name: str, tool: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ran: list[str] = []
    monkeypatch.setattr(check, "_run", lambda command, cwd=None: ran.append(Path(command[0]).name))
    into = tmp_path / "out"
    into.mkdir()
    with pytest.raises(check.CheckError):  # nothing came out of it
        check.unpack(tmp_path / name, into)
    assert ran[0] == tool
    (into / "iris").write_bytes(b"/home/alex/project/main.c")
    check.unpack(tmp_path / name, into)

    (tmp_path / name).write_bytes(b"")
    monkeypatch.setattr(check, "unpack", lambda _, out: (out / "iris").write_bytes(b"/home/alex/a.c"))
    assert check.main([str(tmp_path / name)]) == 1


@pytest.mark.parametrize("name", ["iris.deb", "Iris.AppImage", "Iris.dmg"])
def test_only_the_libraries_of_a_linux_package_are_left_out(
    name: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / name).write_bytes(b"")
    names = ["libgtk-3.so.0"]

    def unpack(_: Path, out: Path) -> None:
        (out / "iris").write_bytes(b"")
        (out / names[0]).write_bytes(b"/home/alex/a.c")

    monkeypatch.setattr(check, "unpack", unpack)
    assert check.main([str(tmp_path / name)]) == (1 if name.endswith(".dmg") else 0)
    names[0] = "iris-helper"
    assert check.main([str(tmp_path / name)]) == 1


def test_a_release_needs_exactly_one_file_of_each_kind(tmp_path: Path) -> None:
    kinds = {"deb": "*.deb", "appimage": "*.AppImage"}
    for kind in kinds:
        (tmp_path / kind).mkdir()
    (tmp_path / "deb" / "a.deb").touch()
    with pytest.raises(ValueError, match="AppImage"):
        build_release.built_installers(tmp_path, kinds)
    (tmp_path / "appimage" / "a.AppImage").touch()
    assert len(build_release.built_installers(tmp_path, kinds)) == 2
    (tmp_path / "deb" / "older.deb").touch()
    with pytest.raises(ValueError, match="found 2"):
        build_release.built_installers(tmp_path, kinds)


def test_the_most_specific_folder_is_remapped_last() -> None:
    home = Path("/people/alex")
    flags = build_release.remap_flags(
        home / "code" / "demo-app", home, home / ".cargo", home / ".rustup"
    )
    assert flags[0].endswith("=/home")
    assert flags[-1].endswith("=/iris")


def test_release_environment_keeps_existing_flags() -> None:
    env = build_release.release_environment({"RUSTFLAGS": "-C target-cpu=native", "KEEP": "1"})
    flags = env["CARGO_ENCODED_RUSTFLAGS"].split("\x1f")
    assert flags[:2] == ["-C", "target-cpu=native"]
    assert len(flags) == 6
    assert env["IRIS_RELEASE_BUILD"] == "1"
    assert env["KEEP"] == "1"


def test_plugin_archive_is_deterministic_verified_and_excludes_tests(tmp_path: Path) -> None:
    import hashlib
    import tarfile

    archive, checksum, digest = build_plugin_archive.build_plugin_archive(
        build_plugin_archive.PLUGIN_SRC, tmp_path / "run1"
    )
    archive2, _, digest2 = build_plugin_archive.build_plugin_archive(
        build_plugin_archive.PLUGIN_SRC, tmp_path / "run2"
    )
    assert digest == digest2
    assert archive.read_bytes() == archive2.read_bytes()
    assert hashlib.sha256(archive.read_bytes()).hexdigest() == digest
    assert checksum.read_bytes() == f"{digest}  iris-gateway-bridge.tar.gz\n".encode()

    with tarfile.open(archive, "r:gz") as tar:
        members = tar.getmembers()
        assert len(members) > 5
        names = []
        for m in members:
            assert m.isfile()
            assert not m.issym() and not m.islnk()
            assert m.name.startswith("iris-gateway-bridge/")
            rel = m.name[len("iris-gateway-bridge/") :]
            assert "/" not in rel and not rel.startswith(".")
            names.append(rel)
        assert "plugin.yaml" in names
        assert "__init__.py" in names
        assert "bridge_info.py" in names
        assert not any("test" in n for n in names)


def test_tauri_conf_bundles_bridge_plugin_runtime_files() -> None:
    import json

    tauri_conf = json.loads(
        (build_release.ROOT / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8")
    )
    resources = tauri_conf["bundle"]["resources"]
    assert resources["../plugins/iris-gateway-bridge/*.py"] == "bridge-plugin/"
    assert resources["../plugins/iris-gateway-bridge/plugin.yaml"] == "bridge-plugin/plugin.yaml"
    assert resources["../plugins/iris-gateway-bridge/README.md"] == "bridge-plugin/README.md"
    # The checked-in plugin directory passes the pre-bundle cleanliness check.
    expected = build_plugin_archive.verify_plugin_source_for_resource_bundling(
        build_plugin_archive.PLUGIN_SRC
    )
    assert len(expected) > 5


def test_bundled_plugin_dir_verification_rejects_tests_hidden_and_drift(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src = tmp_path / "src-plugin"
    src.mkdir()
    (src / "tests").mkdir()
    (src / "__pycache__").mkdir()
    for name, body in (
        ("plugin.yaml", "name: iris-gateway-bridge\nversion: 0.16.0\n"),
        ("README.md", "# bridge\n"),
        ("__init__.py", "x = 1\n"),
        ("bridge_info.py", "VERSION = '0.16.0'\n"),
    ):
        (src / name).write_text(body, encoding="utf-8")
    (src / "tests" / "test_one.py").write_text("assert True\n", encoding="utf-8")
    (src / "__pycache__" / "init.pyc").write_bytes(b"\x00")

    bundled = tmp_path / "unpacked" / "bridge-plugin"
    bundled.mkdir(parents=True)
    for item in build_plugin_archive.plugin_archive_files(src):
        (bundled / item.name).write_bytes(item.read_bytes())

    names = build_plugin_archive.verify_bundled_plugin_dir(bundled, src)
    assert names == ["README.md", "__init__.py", "bridge_info.py", "plugin.yaml"]

    # Installer verification passes when unpack produces iris.exe + bridge-plugin/.
    installer = tmp_path / "Iris_setup.exe"
    installer.write_bytes(b"fake")

    def fake_unpack(_installer: Path, into: Path) -> None:
        (into / "iris.exe").write_bytes(b"")
        out_plugin = into / "bridge-plugin"
        out_plugin.mkdir()
        for item in build_plugin_archive.plugin_archive_files(src):
            (out_plugin / item.name).write_bytes(item.read_bytes())

    monkeypatch.setattr(check, "unpack", fake_unpack)
    assert build_release.verify_installer_bundled_plugin(installer, src) == names

    # Stray tests/ folder inside bundled resources fails verification.
    (bundled / "tests").mkdir()
    with pytest.raises(ValueError, match="non-file entry"):
        build_plugin_archive.verify_bundled_plugin_dir(bundled, src)
    (bundled / "tests").rmdir()

    # Hidden file inside bundled resources fails verification.
    (bundled / ".hidden.py").write_text("bad\n", encoding="utf-8")
    with pytest.raises(ValueError, match="hidden file"):
        build_plugin_archive.verify_bundled_plugin_dir(bundled, src)
    (bundled / ".hidden.py").unlink()

    # Hidden .py file in source fails pre-bundle check so *.py globs cannot sweep it up.
    (src / ".secret.py").write_text("bad\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Unexpected top-level file"):
        build_plugin_archive.verify_plugin_source_for_resource_bundling(src)
