"""Tests for desktop/web/frontend IPC command parity checker."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import check_ipc_parity as parity


def _write_fixture(root: Path, lib_rs: str, web_rs: str, ipc_ts: str) -> None:
    (root / "src-tauri/src").mkdir(parents=True, exist_ok=True)
    (root / "src/lib").mkdir(parents=True, exist_ok=True)
    (root / "src-tauri/src/lib.rs").write_text(lib_rs, encoding="utf-8")
    (root / "src-tauri/src/web_server.rs").write_text(web_rs, encoding="utf-8")
    (root / "src/lib/ipc.ts").write_text(ipc_ts, encoding="utf-8")


def test_repo_passes_ipc_parity() -> None:
    report = parity.check_parity()
    assert report.ok, parity.format_report(report)
    assert len(report.lib_commands) >= 150
    assert len(report.hidden_desktop_commands) >= 8
    assert len(report.web_commands) + len(report.hidden_desktop_commands) >= len(report.lib_commands)


def test_detects_missing_web_dead_web_and_unknown_ipc(tmp_path: Path) -> None:
    _write_fixture(
        tmp_path,
        lib_rs="""
        fn run() {
            let _ = tauri::generate_handler![
                alpha_cmd,
                nested::beta_cmd,
                desktop_only_cmd,
            ];
        }
        """,
        web_rs="""
        async fn dispatch_command(ctx: &WebContext, name: &str, args: Value, paired: bool) -> CmdResult {
            match name {
                "alpha_cmd" => {
                    let inner = match other { "not_a_cmd" => 1, _ => 2 };
                    ok_json(inner)
                }
                #[cfg(feature = "desktop")]
                "desktop_only_cmd" => Err((StatusCode::NOT_IMPLEMENTED, "nope".into())),
                "ghost_web_cmd" => ok_json(0),
                _ => Err((StatusCode::NOT_FOUND, "unknown".into())),
            }
        }
        """,
        ipc_ts="""
        export function a() { return invokeCommand<void>('alpha_cmd'); }
        export function b() { return invokeCommand<string>(\n  'typo_cmd',\n  { x: 1 }\n); }
        """,
    )
    report = parity.check_parity(tmp_path, web_only_commands=frozenset())
    assert not report.ok
    assert report.missing_in_web == ("beta_cmd",)
    assert report.dead_in_web == ("ghost_web_cmd",)
    assert report.missing_in_lib_from_ipc == ("typo_cmd",)
    assert "not_a_cmd" not in report.web_commands


def test_handles_multi_pattern_arms_comments_and_duplicates(tmp_path: Path) -> None:
    _write_fixture(
        tmp_path,
        lib_rs="""
        fn run() {
            let _ = tauri::generate_handler![
                // comment: fake_cmd,
                cmd_one,
                mod_a::cmd_two,
                cmd_one,
            ];
        }
        """,
        web_rs="""
        async fn dispatch_command(ctx: &WebContext, name: &str, args: Value, paired: bool) -> CmdResult {
            match name {
                // "commented_out" => ok_json(0),
                "cmd_one" | "cmd_two" => Err((StatusCode::NOT_IMPLEMENTED, "desktop only".into())),
                "web_only_cmd" => ok_json(1),
                _ => Err((StatusCode::NOT_FOUND, "unknown".into())),
            }
        }
        """,
        ipc_ts="""
        // invokeCommand('commented_cmd')
        export const f = () => invokeCommand<number>('web_only_cmd');
        """,
    )
    report = parity.check_parity(tmp_path, web_only_commands=frozenset({"web_only_cmd"}))
    assert not report.ok
    assert report.duplicate_lib_commands == ("cmd_one",)
    assert report.missing_in_web == ()
    assert report.dead_in_web == ()
    assert report.missing_in_lib_from_ipc == ()
