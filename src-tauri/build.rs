use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn main() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=icons/32x32.png");
    println!("cargo:rerun-if-changed=icons/128x128.png");
    stamp_build_metadata();
    #[cfg(feature = "desktop")]
    tauri_build::build();
}

fn stamp_build_metadata() {
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    let repo_dir = manifest_dir
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| manifest_dir.clone());

    emit_git_rerun_hints(&repo_dir);

    let build_sha = run_git(&repo_dir, &["rev-parse", "--short=12", "HEAD"])
        .unwrap_or_else(|| "unstamped".to_string());
    let build_date = utc_iso_now();
    let ui_source_sha = run_git(
        &repo_dir,
        &[
            "log",
            "-n",
            "1",
            "--format=%h",
            "--abbrev=12",
            "--",
            "src",
            "index.html",
            "package.json",
            "vite.config.ts",
        ],
    )
    .unwrap_or_else(|| "unstamped".to_string());
    let rust_source_sha = run_git(
        &repo_dir,
        &["log", "-n", "1", "--format=%h", "--abbrev=12", "--", "src-tauri"],
    )
    .unwrap_or_else(|| "unstamped".to_string());
    let plugin_source_sha = run_git(
        &repo_dir,
        &[
            "log",
            "-n",
            "1",
            "--format=%h",
            "--abbrev=12",
            "--",
            "plugins/iris-gateway-bridge",
        ],
    )
    .unwrap_or_else(|| "unstamped".to_string());

    let repo_dir_str = repo_dir.to_string_lossy().to_string();
    let latest_tag = run_git(&repo_dir, &["describe", "--tags", "--abbrev=0", "--match", "v*"])
        .unwrap_or_default();
    let commits_ahead_of_tag = if !latest_tag.is_empty() {
        let range = format!("{latest_tag}..HEAD");
        run_git(&repo_dir, &["rev-list", "--count", &range]).unwrap_or_else(|| "0".to_string())
    } else {
        "0".to_string()
    };

    println!("cargo:rustc-env=IRIS_BUILD_SHA={build_sha}");
    println!("cargo:rustc-env=IRIS_BUILD_DATE={build_date}");
    println!("cargo:rustc-env=IRIS_UI_SOURCE_SHA={ui_source_sha}");
    println!("cargo:rustc-env=IRIS_RUST_SOURCE_SHA={rust_source_sha}");
    println!("cargo:rustc-env=IRIS_PLUGIN_SOURCE_SHA={plugin_source_sha}");
    println!("cargo:rustc-env=IRIS_REPO_DIR={repo_dir_str}");
    println!("cargo:rustc-env=IRIS_LATEST_TAG={latest_tag}");
    println!("cargo:rustc-env=IRIS_COMMITS_AHEAD_OF_TAG={commits_ahead_of_tag}");
}

fn run_git(repo_dir: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .current_dir(repo_dir)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Emit targeted rerun-if-changed hints for `.git/HEAD` (and the active branch ref)
/// without triggering unnecessary rebuilds on unrelated file edits. Supports both
/// standard `.git/` directories and git worktrees where `.git` is a gitdir pointer file.
fn emit_git_rerun_hints(repo_dir: &Path) {
    let dot_git = repo_dir.join(".git");
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else if dot_git.is_file() {
        let Ok(raw) = fs::read_to_string(&dot_git) else {
            return;
        };
        let Some(rest) = raw.trim().strip_prefix("gitdir:") else {
            return;
        };
        let p = PathBuf::from(rest.trim());
        if p.is_absolute() {
            p
        } else {
            repo_dir.join(p)
        }
    } else {
        return;
    };

    let head_path = git_dir.join("HEAD");
    if head_path.exists() {
        println!("cargo:rerun-if-changed={}", head_path.display());
    }

    if let Ok(head_contents) = fs::read_to_string(&head_path) {
        if let Some(ref_rel) = head_contents.trim().strip_prefix("ref:") {
            let ref_rel = ref_rel.trim();
            let direct_ref = git_dir.join(ref_rel);
            if direct_ref.exists() {
                println!("cargo:rerun-if-changed={}", direct_ref.display());
            } else if let Ok(commondir) = fs::read_to_string(git_dir.join("commondir")) {
                let common = git_dir.join(commondir.trim());
                let common_ref = common.join(ref_rel);
                if common_ref.exists() {
                    println!("cargo:rerun-if-changed={}", common_ref.display());
                }
                let packed_refs = common.join("packed-refs");
                if packed_refs.exists() {
                    println!("cargo:rerun-if-changed={}", packed_refs.display());
                }
            }
        }
    }
}

fn utc_iso_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_utc_iso(secs)
}

/// Convert UNIX epoch seconds to an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
fn format_utc_iso(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let rem = unix_secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}
