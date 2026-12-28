//! Tests of `sealed_git.rs` against real repositories, through the functions the Files and
//! Changes tabs call. Each test that says a program does not run also checks that plain git would
//! have run it.

use super::*;
use crate::workspace_files::tests::{git_available, git_in};
use crate::workspace_files::{collect_local_changes, local_git_status, read_local_diff};
use tempfile::{tempdir, TempDir};

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A repository with one commit that holds `files`.
fn committed_repo(root: &Path, files: &[(&str, &str)]) {
    fs::create_dir_all(root).unwrap();
    git_in(root, &["init", "--quiet", "--initial-branch=main"]);
    for (name, content) in files {
        fs::write(root.join(name), content).unwrap();
    }
    git_in(root, &["add", "."]);
    git_in(root, &["commit", "--quiet", "--allow-empty", "-m", "first"]);
}

/// A folder for a repository, and the place where a program leaves a mark when it runs.
fn places() -> Option<(TempDir, PathBuf, PathBuf)> {
    if !git_available() {
        return None;
    }
    let dir = tempdir().unwrap();
    let (repo, marker) = (dir.path().join("demo-app"), dir.path().join("ran"));
    Some((dir, repo, marker))
}

/// A shell command that leaves `marker` behind.
fn leaves(marker: &Path) -> String {
    format!("touch '{}'", text(marker).replace('\\', "/"))
}

/// Have the repository name a filter program for all its files.
fn plant_filter(repo: &Path, name: &str, marker: &Path) {
    git_in(repo, &["config", &format!("filter.{name}.clean"), &format!("{}; cat", leaves(marker))]);
    let git_dir = repo.join(".git");
    fs::create_dir_all(git_dir.join("info")).unwrap();
    fs::write(git_dir.join("info/attributes"), format!("* filter={name}\n")).unwrap();
}

/// Whether plain git runs what was planted: without this, "it did not run" would prove nothing.
fn plain_git_runs(repo: &Path, args: &[&str], marker: &Path) -> bool {
    let _ = Command::new("git").current_dir(repo).args(args).output().unwrap();
    marker.exists()
}

/// The changed paths in the Changes tab, after checking that the Files tab marks the same ones.
fn changed(repo: &Path) -> Vec<String> {
    let changes = collect_local_changes(Some(&text(repo)));
    assert_eq!(changes.status, "ok", "{:?}", changes.reason);
    let status = local_git_status(&text(repo));
    assert_eq!(status.status, "ok");
    let mut marked: Vec<String> = status.entries.into_iter().map(|entry| entry.path).collect();
    marked.sort();
    let mut listed: Vec<String> = changes.files.into_iter().map(|file| file.path).collect();
    listed.sort();
    assert_eq!(marked, listed, "both tabs");
    listed
}

fn diff_of(repo: &Path, path: &str) -> String {
    let diff = read_local_diff(&text(repo), path, None, false);
    diff.diff.unwrap_or_else(|| panic!("{}: {:?}", diff.status, diff.reason))
}

/// Run one test again in a process of its own with this user configuration of git and these
/// variables. Returns the test's folder there, and `None` once that process has passed.
fn in_own_process(test: &str, prepare: impl Fn(&Path) -> (String, Vec<(&'static str, PathBuf)>)) -> Option<PathBuf> {
    const FOLDER: &str = "IRIS_TEST_SEALED_GIT";
    if let Some(folder) = std::env::var_os(FOLDER) {
        return Some(PathBuf::from(folder));
    }
    let dir = tempdir().unwrap();
    let (config, variables) = prepare(dir.path());
    fs::write(dir.path().join("user"), config).unwrap();
    let run = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("sealed_git::tests::{test}")])
        .env(FOLDER, dir.path())
        .env("GIT_CONFIG_GLOBAL", dir.path().join("user"))
        .envs(variables)
        .output()
        .unwrap();
    let output = String::from_utf8_lossy(&run.stdout);
    assert!(run.status.success() && output.contains("1 passed"), "{output}");
    None
}

#[test]
fn no_program_that_a_repository_names_runs() {
    let Some((dir, repo, marker)) = places() else { return };
    committed_repo(&repo, &[("same.txt", "same\n"), ("edited.txt", "one\n")]);
    plant_filter(&repo, "demo", &marker);
    // The other kind of filter program, from a file that the configuration includes.
    let included = format!("[filter \"demo\"]\n\tprocess = \"{}\"\n\trequired = true\n", leaves(&marker));
    fs::write(repo.join(".git/more"), included).unwrap();
    git_in(&repo, &["config", "include.path", "more"]);
    for key in ["core.fsmonitor", "diff.external", "diff.demo.command", "diff.demo.textconv"] {
        git_in(&repo, &["config", key, &leaves(&marker)]);
    }
    let hook = repo.join(".git/hooks/post-index-change");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, format!("#!/bin/sh\n{}\n", leaves(&marker))).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    // Saved again without a change, which makes `git diff` refresh the index.
    fs::write(repo.join("same.txt"), "same\n").unwrap();
    fs::write(repo.join("edited.txt"), "two\n").unwrap();
    fs::write(repo.join("new.txt"), "new\n").unwrap();
    let index = fs::read(repo.join(".git/index")).unwrap();
    let _ = fs::remove_file(&marker);

    assert_eq!(changed(&repo), ["edited.txt", "new.txt"]);
    assert!(diff_of(&repo, "edited.txt").contains("-one\n+two\n"));
    assert_eq!(read_local_diff(&text(&repo), "same.txt", None, false).status, "empty");
    assert!(read_local_diff(&text(&repo), "new.txt", None, true).diff.unwrap().contains("+new\n"));
    assert!(!marker.exists());
    // Nothing was written to the repository either.
    assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
    assert!(plain_git_runs(&repo, &["status"], &marker));
    drop(dir);
}

#[test]
fn a_filter_added_while_the_changes_are_read_does_not_run() {
    let Some((_dir, repo, marker)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    let limits = Limits::new(Duration::from_secs(60));
    let sealed = SealedRepo::open(&repo, &limits).ok().unwrap();
    plant_filter(&repo, "demo", &marker);
    fs::write(repo.join(".gitattributes"), "* filter=demo\n").unwrap();
    fs::write(repo.join("notes.txt"), "two\n").unwrap();

    let status = sealed.status(&repo, &[], 1000).ok().unwrap();
    assert!(status.bytes.starts_with(b" M notes.txt\0"));
    let stat = sealed.diff(&["--numstat"], &[], 1000).ok().unwrap();
    assert_eq!((stat.exit_code, stat.bytes), (Some(0), b"1\t1\tnotes.txt\n".to_vec()));
    assert!(!marker.exists());
    assert!(plain_git_runs(&repo, &["status"], &marker));

    // The directory made for it does not stay behind.
    let place = sealed.dir.0.clone();
    assert!(place.join("config").is_file());
    drop(sealed);
    assert!(!place.exists());
}

/// Git keeps its `-c` options in one environment variable and forgets them, without an error,
/// when it grows past what Windows allows. So nothing from the repository may be put there.
#[test]
fn a_very_long_setting_does_not_bring_the_programs_back() {
    let Some((_dir, repo, marker)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    plant_filter(&repo, "demo", &marker);
    git_in(&repo, &["config", "core.fsmonitor", &leaves(&marker)]);
    let long = "!".repeat(2100);
    let mut config = fs::read_to_string(repo.join(".git/config")).unwrap();
    config.push_str(&format!("[filter \"z{long}\"]\n\tclean = cat\n"));
    config.push_str(&format!("[diff \"z{long}\"]\n\tbinary = false\n[core]\n\teol = \"{long}{long}\"\n"));
    fs::write(repo.join(".git/config"), config).unwrap();
    fs::write(repo.join("notes.txt"), "two\n").unwrap();
    let _ = fs::remove_file(&marker);

    assert_eq!(changed(&repo), ["notes.txt"]);
    assert!(diff_of(&repo, "notes.txt").contains("+two"));
    assert!(!marker.exists());
    assert!(plain_git_runs(&repo, &["status"], &marker));
}

/// `demo-app` with a submodule `lib`, as `git submodule add` leaves it.
fn with_submodule(repo: &Path, ignore: &str) -> PathBuf {
    let lib = repo.join("lib");
    committed_repo(&lib, &[("lib.txt", "one\n")]);
    committed_repo(
        repo,
        &[(".gitmodules", &format!("[submodule \"demo.lib\"]\n\tpath = lib\n\turl = ./lib\n{ignore}"))],
    );
    lib
}

#[test]
fn changes_inside_a_submodule_are_listed_and_its_programs_do_not_run() {
    let Some((_dir, repo, marker)) = places() else { return };
    let lib = with_submodule(&repo, "");
    assert!(changed(&repo).is_empty());
    plant_filter(&lib, "demo", &marker);
    git_in(&repo, &["config", "diff.submodule", "diff"]);
    git_in(&lib, &["config", "diff.external", &leaves(&marker)]);
    let _ = fs::remove_file(&marker);

    // An edit, and then only a new file.
    fs::write(lib.join("lib.txt"), "two\n").unwrap();
    assert_eq!(changed(&repo), ["lib"]);
    let inside = read_local_diff(&text(&repo), "lib", None, false);
    assert_eq!(inside.status, "empty");
    assert!(inside.reason.unwrap().contains("inside this submodule"));
    fs::write(lib.join("lib.txt"), "one\n").unwrap();
    assert!(changed(&repo).is_empty());
    fs::write(lib.join("new.txt"), "new\n").unwrap();
    assert_eq!(changed(&repo), ["lib"]);
    assert!(!marker.exists());

    // Another commit is checked out. Making it runs the filter, which says nothing about reading.
    git_in(&lib, &["add", "."]);
    git_in(&lib, &["commit", "--quiet", "-m", "second"]);
    let _ = fs::remove_file(&marker);
    assert_eq!(changed(&repo), ["lib"]);
    assert!(diff_of(&repo, "lib").contains("+Subproject commit"));
    assert!(!marker.exists());
    fs::write(lib.join("lib.txt"), "two\n").unwrap();
    assert!(plain_git_runs(&repo, &["status"], &marker));
}

#[test]
fn the_choice_to_ignore_a_submodule_is_kept() {
    // The choice, and whether an edit, a new file and another commit inside are listed.
    for (ignore, seen) in [
        ("none", [true, true, true]),
        ("untracked", [true, false, true]),
        ("dirty", [false, false, true]),
        ("all", [false, false, false]),
    ] {
        for in_configuration in [false, true] {
            let Some((_dir, repo, _)) = places() else { return };
            let declared = if in_configuration { "all" } else { ignore };
            let lib = with_submodule(&repo, &format!("\tignore = {declared}\n"));
            if in_configuration {
                git_in(&repo, &["config", "submodule.demo.lib.ignore", ignore]);
            }
            let mut found = Vec::new();
            fs::write(lib.join("lib.txt"), "two\n").unwrap();
            found.push(!changed(&repo).is_empty());
            git_in(&lib, &["checkout", "--quiet", "."]);
            fs::write(lib.join("new.txt"), "new\n").unwrap();
            found.push(!changed(&repo).is_empty());
            fs::remove_file(lib.join("new.txt")).unwrap();
            git_in(&lib, &["commit", "--quiet", "--allow-empty", "-m", "second"]);
            found.push(!changed(&repo).is_empty());
            assert_eq!(found, seen, "{ignore}, in the configuration: {in_configuration}");
        }
    }
}

#[test]
fn the_choice_counts_as_well_when_its_file_was_deleted() {
    let Some((_dir, repo, _)) = places() else { return };
    let lib = with_submodule(&repo, "\tignore = untracked\n");
    fs::write(lib.join("new.txt"), "new\n").unwrap();
    fs::remove_file(repo.join(".gitmodules")).unwrap();
    assert_eq!(changed(&repo), [".gitmodules"]);
    git_in(&repo, &["rm", "--quiet", "--cached", ".gitmodules"]);
    assert_eq!(changed(&repo), [".gitmodules"]);
}

/// A submodule that was just added and is being worked on carries both marks, as in git.
#[test]
fn an_edit_in_a_submodule_that_is_staged_is_marked_too() {
    let Some((_dir, repo, _)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    committed_repo(&repo.join("lib"), &[("lib.txt", "one\n")]);
    git_in(&repo, &["add", "lib"]);
    fs::write(repo.join("lib/lib.txt"), "two\n").unwrap();
    let limits = Limits::new(Duration::from_secs(60));
    let sealed = SealedRepo::open(&repo, &limits).ok().unwrap();
    assert_eq!(sealed.status(&repo, &[], 1000).ok().unwrap().bytes, b"AM lib\0");
}

/// Git refuses some of these settings, but only after it looked there, so it may not be started.
#[cfg(windows)]
#[test]
fn a_folder_of_references_that_a_setting_names_is_not_opened() {
    let Some((_dir, repo, _)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    let limits = Limits::new(Duration::from_secs(60));
    assert!(matches!(leads_away(&repo, &limits), Ok(false)));
    git_in(&repo, &["config", "extensions.refStorage", "files://" /* and a place */]);
    assert!(matches!(leads_away(&repo, &limits), Ok(true)));
}

#[test]
fn submodules_inside_submodules_are_read_and_a_broken_one_hides_nothing() {
    let Some((_dir, repo, _)) = places() else { return };
    let (lib, inner) = (repo.join("lib"), repo.join("lib/inner"));
    committed_repo(&inner, &[("deep.txt", "one\n")]);
    committed_repo(&lib, &[("lib.txt", "one\n")]);
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    assert!(changed(&repo).is_empty());
    fs::write(inner.join("deep.txt"), "two\n").unwrap();
    assert_eq!(changed(&repo), ["lib"]);

    // A submodule git cannot read must not answer for the repository around it, nor stop the rest.
    fs::write(lib.join(".git/HEAD"), "broken\n").unwrap();
    fs::write(repo.join("notes.txt"), "two\n").unwrap();
    let changes = collect_local_changes(Some(&text(&repo)));
    assert_eq!(changes.status, "ok");
    assert!(changes.files.iter().any(|file| file.path == "notes.txt"));
}

/// The place of a tracked file is taken by a repository, which git then reads as a submodule.
#[test]
fn a_repository_in_the_place_of_a_file_runs_nothing() {
    let Some((_dir, repo, marker)) = places() else { return };
    committed_repo(&repo, &[("notes", "one\n")]);
    fs::remove_file(repo.join("notes")).unwrap();
    committed_repo(&repo.join("notes"), &[("inside.txt", "one\n")]);
    plant_filter(&repo.join("notes"), "demo", &marker);
    fs::write(repo.join("notes/inside.txt"), "two\n").unwrap();

    let changes = collect_local_changes(Some(&text(&repo)));
    assert_eq!(changes.status, "ok");
    let _ = read_local_diff(&text(&repo), "notes", None, false);
    assert_eq!(local_git_status(&text(&repo)).status, "ok");
    assert!(!marker.exists());
}

#[test]
fn a_bare_repository_kept_as_files_is_not_used() {
    let Some((_dir, repo, marker)) = places() else { return };
    let store = repo.join("store");
    fs::create_dir_all(&store).unwrap();
    git_in(&store, &["init", "--quiet", "--bare"]);
    git_in(&store, &["config", "core.bare", "false"]);
    git_in(&store, &["config", "core.worktree", "."]);
    git_in(&store, &["config", "core.fsmonitor", &leaves(&marker)]);
    assert_eq!(collect_local_changes(Some(&text(&store))).status, "not_repo");
    assert_eq!(local_git_status(&text(&store)).status, "not_a_repo");
    assert!(!marker.exists());
}

/// A prepared project could otherwise have the files of any folder listed and shown.
#[test]
fn a_repository_cannot_choose_another_folder_as_its_working_folder() {
    let Some((dir, repo, _)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    let elsewhere = dir.path().join("private");
    fs::create_dir(&elsewhere).unwrap();
    fs::write(elsewhere.join("notes.txt"), "private\n").unwrap();
    git_in(&repo, &["config", "core.worktree", &text(&elsewhere)]);

    let changes = collect_local_changes(Some(&text(&repo)));
    assert_eq!((changes.status.as_str(), changes.files.len()), ("error", 0));
    assert!(changes.reason.unwrap().contains("core.worktree"));
    assert_eq!(read_local_diff(&text(&repo), "notes.txt", None, false).status, "error");
    assert_eq!(read_local_diff(&text(&elsewhere), "notes.txt", None, false).status, "error");
    assert_eq!(local_git_status(&text(&repo)).status, "not_a_repo");

    // Naming its own folder there, as submodules do, is fine.
    git_in(&repo, &["config", "core.worktree", ".."]);
    assert!(changed(&repo).is_empty());
}

#[test]
fn a_missing_object_is_not_fetched_through_a_program_of_the_repository() {
    let Some((_dir, repo, marker)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    let blob = Command::new("git").current_dir(&repo).args(["rev-parse", "HEAD:notes.txt"]).output().unwrap();
    let blob = String::from_utf8(blob.stdout).unwrap().trim().to_string();
    fs::remove_file(repo.join(".git/objects").join(&blob[..2]).join(&blob[2..])).unwrap();
    let fetch = format!("ext::sh -c touch% {}", text(&marker).replace('\\', "/"));
    for (key, value) in [
        ("core.repositoryformatversion", "1"),
        ("extensions.partialClone", "origin"),
        ("remote.origin.promisor", "true"),
        ("remote.origin.url", fetch.as_str()),
        ("protocol.ext.allow", "always"),
    ] {
        git_in(&repo, &["config", key, value]);
    }
    fs::write(repo.join("notes.txt"), "two\n").unwrap();

    // Still listed, but without counts: git cannot read what the file was.
    let changes = collect_local_changes(Some(&text(&repo)));
    assert_eq!(changes.status, "ok");
    assert_eq!((changes.files.len(), changes.files[0].added), (1, None));
    assert_eq!(read_local_diff(&text(&repo), "notes.txt", None, false).status, "error");
    assert!(!marker.exists());
    assert!(plain_git_runs(&repo, &["diff"], &marker));
}

#[test]
fn a_filter_defined_outside_the_repository_keeps_working() {
    let Some(folder) = in_own_process("a_filter_defined_outside_the_repository_keeps_working", |dir| {
        // One of them is included for this repository only.
        fs::write(dir.join("work"), "[filter \"digits\"]\n\tclean = tr a-j 0-9\n").unwrap();
        let config = "[filter \"upper\"]\n\tclean = tr a-z A-Z\n\tsmudge = tr A-Z a-z\n\trequired = true\n\
                      [includeIf \"gitdir:demo-app/\"]\n\tpath = work\n";
        (config.to_string(), Vec::new())
    }) else {
        return;
    };
    let (repo, marker) = (folder.join("demo-app"), folder.join("ran"));
    let attributes = "*.up filter=upper\n*.dig filter=digits\n";
    committed_repo(&repo, &[(".gitattributes", attributes), ("a.up", "abc\n"), ("b.dig", "abc\n")]);
    // The repository cannot put a program of its own in the place of the user's.
    git_in(&repo, &["config", "filter.upper.clean", &format!("{}; cat", leaves(&marker))]);
    git_in(&repo, &["config", "filter.digits.process", &leaves(&marker)]);
    for name in ["a.up", "b.dig"] {
        fs::write(repo.join(name), "abc\n").unwrap();
    }
    assert!(changed(&repo).is_empty());

    fs::write(repo.join("a.up"), "abd\n").unwrap();
    assert_eq!(changed(&repo), ["a.up"]);
    assert!(diff_of(&repo, "a.up").contains("-ABC\n+ABD\n"));
    assert!(!marker.exists());
    assert!(plain_git_runs(&repo, &["status"], &marker));
}

#[test]
fn git_lfs_keeps_working_without_the_extensions_of_a_repository() {
    if !Command::new("git").args(["lfs", "version"]).output().is_ok_and(|output| output.status.success()) {
        return;
    }
    let Some(folder) = in_own_process("git_lfs_keeps_working_without_the_extensions_of_a_repository", |_| {
        let config = "[filter \"lfs\"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\
                      \tprocess = git-lfs filter-process\n\trequired = true\n";
        (config.to_string(), Vec::new())
    }) else {
        return;
    };
    let (repo, marker) = (folder.join("demo-app"), folder.join("ran"));
    let attributes = "*.bin filter=lfs diff=lfs merge=lfs -text\n";
    committed_repo(&repo, &[(".gitattributes", attributes), ("a.bin", "one\n"), ("b.bin", "one\n")]);
    // Git LFS starts this without a shell; `tee` leaves the file and passes the content on.
    let clean = format!("tee {}", text(&marker).replace('\\', "/"));
    for (key, value) in [("clean", clean.as_str()), ("smudge", "cat"), ("priority", "0")] {
        git_in(&repo, &["config", &format!("lfs.extension.demo.{key}"), value]);
    }
    fs::write(repo.join("a.bin"), "one\n").unwrap();
    let hooks = |repo: &Path| fs::read_dir(repo.join(".git/hooks")).map_or(0, |entries| entries.count());
    let before = hooks(&repo);
    assert!(changed(&repo).is_empty());

    fs::write(repo.join("b.bin"), "two\n").unwrap();
    assert_eq!(changed(&repo), ["b.bin"]);
    let diff = diff_of(&repo, "b.bin");
    assert!(diff.contains("-oid sha256:") && diff.contains("+oid sha256:"), "{diff}");
    assert!(!marker.exists());
    assert_eq!(hooks(&repo), before);
    assert!(plain_git_runs(&repo, &["status"], &marker));
}

/// Git LFS fails when two of its processes store the same file at the same moment.
#[test]
fn a_filter_that_cannot_run_twice_at_once_hides_no_changes() {
    let Some(folder) = in_own_process("a_filter_that_cannot_run_twice_at_once_hides_no_changes", |dir| {
        let lock = text(&dir.join("lock")).replace('\\', "/");
        let clean = format!("mkdir '{lock}' && sleep 1 && cat && rmdir '{lock}'");
        (format!("[filter \"alone\"]\n\tclean = \"{clean}\"\n\trequired = true\n"), Vec::new())
    }) else {
        return;
    };
    let repo = folder.join("demo-app");
    committed_repo(&repo, &[(".gitattributes", "*.bin filter=alone\n"), ("a.bin", "one\n")]);
    // Of the same size, so that `status` has to run the filter as well to see a change.
    fs::write(repo.join("a.bin"), "two\n").unwrap();
    let changes = collect_local_changes(Some(&text(&repo)));
    assert_eq!(changes.status, "ok", "{:?}", changes.reason);
    let listed: Vec<_> = changes.files.iter().map(|file| (file.path.as_str(), file.added, file.deleted)).collect();
    assert_eq!(listed, [("a.bin", Some(1), Some(1))]);
}

/// The folder for temporary files can be inside the project; Iris's own must not be listed.
#[test]
fn the_sealed_directory_is_never_listed_as_a_change() {
    let Some(folder) = in_own_process("the_sealed_directory_is_never_listed_as_a_change", |dir| {
        let inside = dir.join("demo-app").join("tmp");
        fs::create_dir_all(&inside).unwrap();
        (String::new(), ["TMP", "TEMP", "TMPDIR"].map(|name| (name, inside.clone())).to_vec())
    }) else {
        return;
    };
    let repo = folder.join("demo-app");
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    assert!(std::env::temp_dir().starts_with(&repo));
    assert!(changed(&repo).is_empty());
    fs::write(repo.join("tmp/own.txt"), "one\n").unwrap();
    let listed = collect_local_changes(Some(&text(&repo)));
    assert_eq!(listed.files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), ["tmp/own.txt"]);
}

#[test]
fn a_program_that_never_ends_is_given_up() {
    let Some(folder) = in_own_process("a_program_that_never_ends_is_given_up", |_| {
        ("[filter \"slow\"]\n\tclean = sleep 20\n".to_string(), Vec::new())
    }) else {
        return;
    };
    let repo = folder.join("demo-app");
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    fs::write(repo.join(".gitattributes"), "*.txt filter=slow\n").unwrap();
    fs::write(repo.join("notes.txt"), "two\n").unwrap();
    let started = Instant::now();
    let limits = Limits::new(Duration::from_secs(3));
    let sealed = SealedRepo::open(&repo, &limits).ok().unwrap();
    assert_eq!(sealed.diff(&[], &[], 1000).err(), Some(GitFailure::TimedOut));
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(SealedRepo::open(&repo, &limits).err(), Some(GitFailure::TimedOut));
}

#[test]
fn the_settings_and_layout_of_a_repository_still_count() {
    let Some((dir, repo, _)) = places() else { return };
    fs::create_dir_all(repo.join("web")).unwrap();
    git_in(&repo, &["init", "--quiet", "--initial-branch=main", "--object-format=sha256"]);
    fs::write(repo.join("web/app.ts"), "one\n").unwrap();
    fs::write(repo.join("web/lines.txt"), "one\r\ntwo\r\n").unwrap();
    git_in(&repo, &["-c", "core.autocrlf=true", "add", "."]);
    git_in(&repo, &["commit", "--quiet", "-m", "first"]);
    git_in(&repo, &["update-index", "--split-index"]);
    fs::create_dir_all(repo.join(".git/info")).unwrap();
    fs::write(repo.join(".git/info/exclude"), "*.log").unwrap();
    fs::write(repo.join(".git/info/attributes"), "*.ts diff=demo\n").unwrap();
    // A name that has to be quoted in a configuration file.
    let ignored = dir.path().join("ignored; #1");
    fs::write(&ignored, "*.tmp\n").unwrap();
    git_in(&repo, &["config", "core.excludesFile", &text(&ignored)]);
    git_in(&repo, &["config", "core.autocrlf", "true"]);
    git_in(&repo, &["config", "diff.noprefix", "true"]);
    git_in(&repo, &["config", "diff.demo.binary", "true"]);
    // Saved again without a change: the line ends differ from what is stored, as this
    // repository's setting asks for.
    fs::write(repo.join("web/lines.txt"), "one\r\ntwo\r\n").unwrap();
    fs::write(repo.join("web/app.ts"), "two\n").unwrap();
    for name in ["a.log", "b.tmp", "c.txt"] {
        fs::write(repo.join("web").join(name), "demo\n").unwrap();
    }
    assert_eq!(changed(&repo), ["web/app.ts", "web/c.txt"]);
    let diff = diff_of(&repo, "web/app.ts");
    assert!(diff.contains("diff --git web/app.ts web/app.ts") && diff.contains("Binary files"), "{diff}");
    // Asked from a sub-folder, the Files tab names paths below it.
    let below = local_git_status(&text(&repo.join("web")));
    assert_eq!(below.entries.iter().map(|entry| entry.path.as_str()).collect::<Vec<_>>(), ["app.ts", "c.txt"]);

    // A second worktree has its own index and commit beside the shared objects.
    git_in(&repo, &["worktree", "add", "--quiet", "../other"]);
    let other = dir.path().join("other");
    assert!(changed(&other).is_empty());
    fs::write(other.join("web/app.ts"), "two\n").unwrap();
    assert_eq!(changed(&other), ["web/app.ts"]);
    assert_eq!(collect_local_changes(Some(&text(&other))).branch.as_deref(), Some("other"));
}

#[test]
fn a_bare_repository_has_no_changes_but_its_worktrees_do() {
    let Some((dir, repo, _)) = places() else { return };
    let source = dir.path().join("source");
    committed_repo(&source, &[("notes.txt", "one\n")]);
    fs::create_dir_all(&repo).unwrap();
    git_in(&repo, &["clone", "--quiet", "--bare", &text(&source), ".git"]);
    assert_eq!(collect_local_changes(Some(&text(&repo))).status, "not_repo");
    git_in(&repo.join(".git"), &["worktree", "add", "--quiet", "../work", "main"]);
    let work = repo.join("work");
    assert!(changed(&work).is_empty());
    fs::write(work.join("notes.txt"), "two\n").unwrap();
    assert_eq!(changed(&work), ["notes.txt"]);
}

/// A small archive can hold many large files that are called like a shared index.
#[test]
fn only_the_shared_index_in_use_is_copied_and_within_the_limit() {
    let Some((_dir, repo, _)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    git_in(&repo, &["update-index", "--split-index"]);
    for n in 0..3 {
        let decoy = repo.join(".git").join(format!("sharedindex.{}", format!("{n}").repeat(40)));
        File::create(decoy).unwrap().set_len(400 * 1024 * 1024).unwrap();
    }
    let limits = Limits::new(Duration::from_secs(60));
    let sealed = SealedRepo::open(&repo, &limits).ok().unwrap();
    let copied: Vec<u64> = fs::read_dir(&sealed.dir.0)
        .unwrap()
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("sharedindex."))
        .map(|entry| entry.metadata().unwrap().len())
        .collect();
    assert!(copied.len() == 1 && copied[0] < 10_000, "{copied:?}");
    assert!(sealed.status(&repo, &[], 1000).ok().unwrap().bytes.is_empty());

    // Everything one reading copies counts together, and what does not fit is refused, not cut.
    let small = Limits {
        deadline: limits.deadline,
        room: Mutex::new(copied[0]),
        spawns: AtomicUsize::new(0),
    };
    assert_eq!(SealedRepo::open(&repo, &small).err(), Some(GitFailure::Failed));
}

/// Git tells a file that was changed just after it was staged by comparing times, so the copy
/// of the index has to keep its time.
#[test]
fn a_change_right_after_staging_is_not_missed() {
    let Some((_dir, repo, _)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    let staged = fs::metadata(repo.join(".git/index")).unwrap().modified().unwrap();
    fs::write(repo.join("notes.txt"), "two\n").unwrap();
    File::options().write(true).open(repo.join("notes.txt")).unwrap().set_modified(staged).unwrap();
    std::thread::sleep(Duration::from_millis(20));

    let limits = Limits::new(Duration::from_secs(60));
    let sealed = SealedRepo::open(&repo, &limits).ok().unwrap();
    assert_eq!(fs::metadata(sealed.dir.0.join("index")).unwrap().modified().unwrap(), staged);
    assert_eq!(changed(&repo), ["notes.txt"]);
}

#[test]
fn a_setting_is_written_so_that_it_stays_one_setting() {
    if !git_available() {
        return;
    }
    let entries = [
        "core.excludesfile\n~/a \"b\" \\ c; #d",
        "diff.a\"]\\.b.xfuncname\n^x\n[filter \"demo\"]\n\tclean = touch ran\r",
        "diff.demo.binary",
        "core.eol\n",
    ];
    let setting = |entry: &str, users_own| Setting { users_own, entry: entry.as_bytes().to_vec() };
    let dir = tempdir().unwrap();
    let file = dir.path().join("config");
    let written = entries.map(|entry| {
        let setting = setting(entry, false);
        assert!(setting.is_kept(), "{entry}");
        config_file_entry(setting.key(), setting.value())
    });
    fs::write(&file, written.concat()).unwrap();
    let read = Command::new("git").args(["config", "--list", "-z", "--file", &text(&file)]).output().unwrap();
    assert_eq!(String::from_utf8(read.stdout).unwrap(), entries.map(|entry| format!("{entry}\0")).concat());

    assert!(setting("filter.lfs.process\nx", true).is_kept());
    for key in [
        "filter.lfs.process", "diff.demo.command", "diff.demo.textconv", "diff.external", "core.fsmonitor",
        "core.hookspath", "core.worktree", "core.sshcommand", "include.path", "lfs.extension.demo.clean",
    ] {
        assert!(!setting(&format!("{key}\nx"), false).is_kept(), "{key}");
    }
}

/// Git answers with one path in each line, so a name with a line break must not pass for two.
#[cfg(unix)]
#[test]
fn a_folder_name_with_line_breaks_shifts_nothing() {
    let Some((dir, _, marker)) = places() else { return };
    let id = "0".repeat(40);
    let repo = dir.path().join(format!("demo\n{id}"));
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    fs::write(repo.join("notes.txt"), "two\n").unwrap();
    assert_eq!(changed(&repo), ["notes.txt"]);

    // A `.git` file that leads to such a folder.
    let store = dir.path().join("config\nstore");
    fs::rename(repo.join(".git"), &store).unwrap();
    fs::write(repo.join(".git"), format!("gitdir: {}\n", text(&store))).unwrap();
    plant_filter_in(&store, &marker);
    assert_eq!(changed(&repo), ["notes.txt"]);
    assert!(!marker.exists());
}

#[cfg(unix)]
fn plant_filter_in(git_dir: &Path, marker: &Path) {
    let filter = format!("[filter \"demo\"]\n\tclean = \"{}; cat\"\n", leaves(marker));
    File::options().append(true).open(git_dir.join("config")).unwrap().write_all(filter.as_bytes()).unwrap();
    fs::create_dir_all(git_dir.join("info")).unwrap();
    fs::write(git_dir.join("info/attributes"), "* filter=demo\n").unwrap();
}

/// Git reads the files of rules that the settings name without a limit.
#[test]
fn a_repository_can_only_name_plain_files_of_rules() {
    let Some((dir, repo, _)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    fs::write(repo.join("rules"), "*.log\n").unwrap();
    fs::write(repo.join("a.log"), "demo\n").unwrap();
    git_in(&repo, &["config", "core.excludesFile", "rules"]);
    assert_eq!(changed(&repo), ["rules"]);
    let large = dir.path().join("large");
    File::create(&large).unwrap().set_len(MAX_RULES_BYTES + 1).unwrap();
    for named in ["/dev/zero", r"\\192.0.2.1\share\rules", "//192.0.2.1/share/rules", &text(&large), &text(dir.path())] {
        git_in(&repo, &["config", "core.excludesFile", named]);
        git_in(&repo, &["config", "core.attributesFile", named]);
        let limits = Limits::new(Duration::from_secs(60));
        let sealed = SealedRepo::open(&repo, &limits).ok().unwrap();
        let config = fs::read_to_string(sealed.dir.0.join("config")).unwrap();
        assert!(!config.contains("excludesfile") && !config.contains("attributesfile"), "{named}: {config}");
    }
}

/// An index that is a link could lead to a file without an end.
#[cfg(unix)]
#[test]
fn an_index_that_is_no_plain_file_is_refused() {
    let Some((dir, repo, _)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    let index = repo.join(".git/index");
    let moved = dir.path().join("index");
    fs::rename(&index, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &index).unwrap();
    assert_eq!(collect_local_changes(Some(&text(&repo))).status, "error");
}

#[cfg(windows)]
#[test]
fn resolves_git_for_windows_launcher_to_real_binary_safely() {
    let dir = tempdir().unwrap();
    let git_root = dir.path().join("Git");
    let cmd_dir = git_root.join("cmd");
    let mingw_bin = git_root.join("mingw64").join("bin");
    fs::create_dir_all(&cmd_dir).unwrap();
    fs::create_dir_all(&mingw_bin).unwrap();
    fs::write(cmd_dir.join("git.exe"), b"launcher").unwrap();
    let real_mingw = mingw_bin.join("git.exe");
    fs::write(&real_mingw, b"real").unwrap();

    // Standard Git/cmd/git.exe resolves to sibling mingw64/bin/git.exe, including with trailing slash.
    let cmd_with_slash = PathBuf::from(format!("{}\\", cmd_dir.display()));
    let path_std = std::env::join_paths([&cmd_dir]).unwrap();
    assert_eq!(resolve_real_git_in_path(&path_std).as_deref(), Some(real_mingw.as_path()));
    let path_slash = std::env::join_paths([&cmd_with_slash]).unwrap();
    assert_eq!(resolve_real_git_in_path(&path_slash).as_deref(), Some(real_mingw.as_path()));

    // Relative (repo-local) and UNC PATH entries are skipped and never trusted.
    let path_rel = std::env::join_paths([Path::new("."), Path::new(r"\\192.0.2.1\share\cmd"), &cmd_dir]).unwrap();
    assert_eq!(resolve_real_git_in_path(&path_rel).as_deref(), Some(real_mingw.as_path()));

    // An earlier custom git.exe or git.cmd on PATH wins (returns None so PATH lookup is preserved).
    let custom = dir.path().join("custom");
    fs::create_dir_all(&custom).unwrap();
    fs::write(custom.join("git.exe"), b"custom").unwrap();
    let path_custom = std::env::join_paths([&custom, &cmd_dir]).unwrap();
    assert_eq!(resolve_real_git_in_path(&path_custom), None);

    let wrapper = dir.path().join("wrapper");
    fs::create_dir_all(&wrapper).unwrap();
    fs::write(wrapper.join("git.cmd"), b"@echo off").unwrap();
    let path_wrapper = std::env::join_paths([&wrapper, &cmd_dir]).unwrap();
    assert_eq!(resolve_real_git_in_path(&path_wrapper), None);

    // ucrt64 sibling resolves when mingw64 is absent; missing real binary falls back cleanly to None.
    fs::remove_file(&real_mingw).unwrap();
    assert_eq!(resolve_real_git_in_path(&path_std), None);
    let ucrt_bin = git_root.join("ucrt64").join("bin");
    fs::create_dir_all(&ucrt_bin).unwrap();
    let real_ucrt = ucrt_bin.join("git.exe");
    fs::write(&real_ucrt, b"real-ucrt").unwrap();
    assert_eq!(resolve_real_git_in_path(&path_std).as_deref(), Some(real_ucrt.as_path()));
}

#[test]
fn repo_local_git_binary_and_hostile_configs_never_run() {
    let Some((_dir, repo, marker)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    // A hostile repository may ship decoy git binaries in its root plus dangerous config keys.
    for decoy in ["git.exe", "git.cmd", "git.bat"] {
        fs::write(repo.join(decoy), format!("@echo off\r\n{}\r\n", leaves(&marker))).unwrap();
    }
    for key in ["core.sshCommand", "core.hooksPath", "core.fsmonitor", "diff.external"] {
        git_in(&repo, &["config", key, &leaves(&marker)]);
    }
    plant_filter(&repo, "demo", &marker);
    fs::write(repo.join("notes.txt"), "two\n").unwrap();
    let _ = fs::remove_file(&marker);

    let listed = changed(&repo);
    assert!(listed.contains(&"notes.txt".to_string()));
    assert!(diff_of(&repo, "notes.txt").contains("-one\n+two\n"));
    assert!(!marker.exists());
    assert!(plain_git_runs(&repo, &["status"], &marker));
}

#[test]
fn unborn_detached_packed_refs_and_slashed_branches_match_git() {
    let Some((_dir, repo, _)) = places() else { return };
    fs::create_dir_all(&repo).unwrap();
    git_in(&repo, &["init", "--quiet", "--initial-branch=main"]);
    fs::write(repo.join("staged.txt"), "one\n").unwrap();
    fs::write(repo.join("fresh.txt"), "two\n").unwrap();
    git_in(&repo, &["add", "staged.txt"]);

    // Unborn HEAD (no commits yet).
    let unborn = collect_local_changes(Some(&text(&repo)));
    assert_eq!(unborn.status, "ok");
    assert_eq!(unborn.branch.as_deref(), Some("main"));
    assert_eq!(changed(&repo), ["fresh.txt", "staged.txt"]);
    assert!(diff_of(&repo, "staged.txt").contains("+one\n"));

    // Commit on a branch with a slash, then pack refs so refs/heads/* is removed from disk.
    git_in(&repo, &["commit", "--quiet", "-m", "first"]);
    git_in(&repo, &["checkout", "--quiet", "-b", "feature/demo-branch"]);
    git_in(&repo, &["pack-refs", "--all", "--prune"]);
    assert!(!repo.join(".git/refs/heads/feature/demo-branch").exists());
    fs::write(repo.join("staged.txt"), "two\n").unwrap();
    let packed = collect_local_changes(Some(&text(&repo)));
    assert_eq!(packed.status, "ok");
    assert_eq!(packed.branch.as_deref(), Some("feature/demo-branch"));
    assert_eq!(changed(&repo), ["fresh.txt", "staged.txt"]);
    assert!(diff_of(&repo, "staged.txt").contains("-one\n+two\n"));

    // Detached HEAD reports no branch.
    git_in(&repo, &["checkout", "--quiet", "--detach", "HEAD"]);
    let detached = collect_local_changes(Some(&text(&repo)));
    assert_eq!(detached.status, "ok");
    assert_eq!(detached.branch, None);
    assert_eq!(changed(&repo), ["fresh.txt", "staged.txt"]);
}

/// Count-based regression guard: opening a repo and reading status, diff, and branch reuses the
/// combined index listing (no second `ls-files`) and plain `HEAD` branch (no `symbolic-ref`).
#[test]
fn changes_and_status_reuse_index_listing_and_head_branch() {
    let Some((_dir, repo, _)) = places() else { return };
    committed_repo(&repo, &[("notes.txt", "one\n")]);
    fs::write(repo.join("notes.txt"), "two\n").unwrap();

    let limits = Limits::new(Duration::from_secs(60));
    let sealed = SealedRepo::open(&repo, &limits).ok().unwrap();
    let after_open = limits.spawns();
    let status = sealed.status(&sealed.top, &["--untracked-files=all"], 64 * 1024).ok().unwrap();
    assert!(status.bytes.starts_with(b" M notes.txt\0"));
    let after_status = limits.spawns();
    let diff = sealed.diff(&["--numstat", "-z"], &[], 64 * 1024).ok().unwrap();
    assert_eq!(diff.exit_code, Some(0));
    let after_diff = limits.spawns();
    assert_eq!(sealed.branch().as_deref(), Some("main"));
    let after_branch = limits.spawns();

    // Reading the branch from plain HEAD spawns zero git processes.
    assert_eq!(after_branch, after_diff);
    if cfg!(windows) {
        // On Windows, `open` already captured top-level submodules in its index scan, so `status`
        // runs only 1 git process (down from 2) and the whole changes read runs 6 (down from 8).
        assert_eq!(after_open, 4, "rev-parse + config + ls-files + diff-index");
        assert_eq!(after_status - after_open, 1, "status reuses cached top-level submodules");
        assert_eq!(after_branch, 6, "total git calls for changes read");
    } else {
        assert_eq!(after_open, 2, "rev-parse + config");
        assert_eq!(after_branch, 5, "total git calls for changes read without symbolic-ref");
    }

    // A plain folder outside any repository only runs `rev-parse` (never a wasted `config --list`).
    let plain_dir = tempdir().unwrap();
    let non_repo_limits = Limits::new(Duration::from_secs(60));
    assert_eq!(SealedRepo::open(plain_dir.path(), &non_repo_limits).err(), Some(GitFailure::NotRepo));
    assert_eq!(non_repo_limits.spawns(), 1);
}
