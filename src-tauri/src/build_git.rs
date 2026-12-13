use std::path::Path;
use std::process::Command;

/// Count from the package's own release, even when another tag is closer to HEAD.
pub fn release_distance(repo_dir: &Path) -> Option<(String, u32)> {
    let tag = format!("v{}", env!("CARGO_PKG_VERSION"));
    let range = format!("refs/tags/{tag}...HEAD");
    let counts = run_git(repo_dir, &["rev-list", "--left-right", "--count", &range])?;
    // A commit unique to the tag means it isn't an ancestor of HEAD.
    let (tag_only, ahead) = counts.split_once('\t')?;
    if tag_only != "0" {
        return None;
    }
    Some((tag, ahead.parse().ok()?))
}

pub fn run_git(repo_dir: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .current_dir(repo_dir)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}
