#![cfg(windows)]

use super::system::{follow, targets, Place};
use super::*;
use std::ffi::{OsStr, OsString};
use tempfile::tempdir;

/// A target that is refused by the same rule as a network share. Nothing in Windows has this name,
/// so not even a test that fails, and lets Windows follow the link, contacts a server.
pub const REFUSED_TARGET: &str = r"\\?\GLOBALROOT\iris-test\docs";

/// Make a link with exactly this text. False when this account may not create links, which Windows
/// allows in Developer Mode or with administrator rights.
pub fn link_to(text: impl AsRef<Path>, link: &Path, folder: bool) -> bool {
    use std::os::windows::fs::{symlink_dir, symlink_file};
    const PRIVILEGE_NOT_HELD: i32 = 1314;
    match if folder { symlink_dir(text, link) } else { symlink_file(text, link) } {
        Err(e) if e.raw_os_error() == Some(PRIVILEGE_NOT_HELD) => false,
        made => made.map(|()| true).unwrap(),
    }
}

/// Make a junction, which every account may do.
pub fn junction_to(folder: &Path, link: &Path) {
    let output = std::process::Command::new("cmd")
        .args(["/D", "/C", "mklink", "/J"])
        .args([link, folder])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
}

fn is_refused<T>(result: io::Result<T>) -> bool {
    result.is_err_and(|e| leads_away(&e))
}

// Only text is judged here, so nothing is contacted.
#[test]
fn a_link_may_not_name_another_computer_in_any_spelling() {
    let at = |drive: &str| Place::at(drive.into(), vec!["demo-app".into()]);
    let local = at(r"\\?\C:");
    for text in [
        r"\\127.0.0.1\share\docs",
        "//127.0.0.1/share/docs",
        r"/\127.0.0.1\share\docs",
        r"\/127.0.0.1\share\docs",
        r"\\127.0.0.1@80\share\docs",
        r"\\?\UNC\127.0.0.1\share\docs",
        r"\\.\UNC\127.0.0.1\share\docs",
        r"\??\UNC\127.0.0.1\share\docs",
        r"\Device\Mup\127.0.0.1\share\docs",
        r"\DosDevices\UNC\127.0.0.1\share\docs",
        r"\\?\GLOBALROOT\Device\Mup\127.0.0.1\share\docs",
        r"\\?\C:\..\UNC\127.0.0.1\share\docs",
        r"C:\docs\..\..\UNC\127.0.0.1",
        r"\\.\pipe\docs",
        REFUSED_TARGET,
    ] {
        assert!(is_refused(targets(&local, OsStr::new(text))), "{text}");
    }
    for text in ["docs", r"..\docs", r"C:\docs", r"\docs", r"\\?\C:\docs", r"\Device\HarddiskVolume1\docs"] {
        assert!(!targets(&local, OsStr::new(text)).unwrap().is_empty(), "{text}");
    }
    // Links inside a share may lead on in it, but not to its top: that can be the name of a device.
    let shared = at(r"\\?\UNC\127.0.0.1\share");
    assert!(!targets(&shared, OsStr::new(r"..\docs")).unwrap().is_empty());
    assert!(is_refused(targets(&shared, OsStr::new(r"\docs"))));
}

#[test]
fn a_path_named_in_a_file_stays_on_this_computer() {
    let dir = tempdir().unwrap();
    let folder = dir.path().join("demo-app");
    fs::create_dir(&folder).unwrap();
    for text in [
        r"\\127.0.0.1\share\x",
        "//127.0.0.1/share/x",
        r"/\127.0.0.1\share\x",
        r"\\?\UNC\127.0.0.1\share\x",
        r"\\?\C:\..\UNC\127.0.0.1\share\x",
        "//?/C:/../UNC/127.0.0.1/share/x",
        r"\??\UNC\127.0.0.1\share\x",
        "//./NUL/x",
    ] {
        assert!(is_refused(named_by(&folder, Path::new(text))), "{text}");
    }
    let real = fs::canonicalize(&folder).unwrap();
    for folder in [&folder, &real] {
        let named = named_by(folder, Path::new("../demo-app/.git")).unwrap();
        assert_eq!(fs::canonicalize(named.parent().unwrap()).unwrap(), real);
    }
}

fn agrees_with_windows(path: &Path) {
    let Ok(real) = fs::canonicalize(path) else { return };
    let found: Vec<PathBuf> = follow(path).unwrap_or_else(|e| panic!("{path:?}: {e}")).iter().map(Place::path).collect();
    let same = |found: &PathBuf| found.as_os_str().eq_ignore_ascii_case(&real);
    assert!(found.iter().any(same), "{path:?} leads to {real:?}, not to {found:?}");
}

#[test]
fn local_links_lead_where_windows_says() {
    let dir = tempdir().unwrap();
    let root = fs::canonicalize(dir.path()).unwrap();
    let shown = root.to_str().unwrap().strip_prefix(r"\\?\").unwrap().to_string();
    let from_the_top = shown[2..].to_string();
    fs::create_dir_all(root.join("src").join("lib")).unwrap();
    fs::write(root.join("README.md"), "# Demo\n").unwrap();
    fs::write(root.join("src").join("main.rs"), "fn main() {}\n").unwrap();
    junction_to(&root.join("src"), &root.join("junction"));
    junction_to(&root.join("junction").join("lib"), &root.join("twice"));
    let links = [
        ("file", "README.md".to_string(), false),
        ("file-full", format!(r"{shown}\README.md"), false),
        ("file-from-the-top", format!(r"{from_the_top}\README.md"), false),
        ("file-again", r".\file-from-the-top".to_string(), false),
        ("file-through-folder", r"folder\..\folder-again\main.rs".to_string(), false),
        ("folder", "src".to_string(), true),
        ("folder-again", "folder".to_string(), true),
        ("folder-inside", r"junction\lib".to_string(), true),
        ("gone", "missing.md".to_string(), false),
        ("gone-slash", "src/main.rs".to_string(), false),
        ("gone-above-the-drive", format!(r"{}README.md", r"..\".repeat(64)), false),
        ("gone-in-a-loop", "gone-in-a-loop".to_string(), false),
    ];
    for (name, text, folder) in &links {
        if !link_to(text, &root.join(name), *folder) {
            return;
        }
    }
    for (name, ..) in &links {
        assert_eq!(fs::canonicalize(root.join(name)).is_err(), name.starts_with("gone"), "{name}");
        agrees_with_windows(&root.join(name));
        // What Windows cannot open is not refused either: it fails as it always did.
        assert!(check(&root.join(name)).is_ok(), "{name}");
    }
    // A relative link behind one junction, and behind a junction that leads through another. Both
    // places Windows could mean have the file.
    fs::write(root.join("main.rs"), "").unwrap();
    link_to(r"..\README.md", &root.join("src").join("up.md"), false);
    link_to(r"..\main.rs", &root.join("src").join("lib").join("up.md"), false);
    for path in [r"junction\up.md", r"twice\up.md", r"folder-again\up.md", r"src\..\junction\lib\up.md"] {
        assert!(fs::canonicalize(root.join(path)).is_ok(), "{path}");
        agrees_with_windows(&root.join(path));
    }
}

/// Folders full of links that were made at random.
#[test]
fn links_made_at_random_lead_where_windows_says() {
    let mut seed = 7u64;
    let mut pick = move |count: usize| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) as usize % count
    };
    for _ in 0..12 {
        let dir = tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let mut folders = vec![root.clone()];
        for name in ["a", "b", "c", "d"] {
            let folder = folders[pick(folders.len())].join(name);
            fs::create_dir(&folder).unwrap();
            fs::write(folder.join("f"), "x").unwrap();
            folders.push(folder);
        }
        let mut links = Vec::new();
        for number in 0..12 {
            let target = folders[pick(folders.len())].clone();
            let link = folders[pick(folders.len())].join(format!("l{number}"));
            if pick(3) == 0 {
                junction_to(&target, &link);
            } else {
                let below = target.strip_prefix(&root).unwrap().to_str().unwrap().to_string();
                let depth = link.parent().unwrap().strip_prefix(&root).unwrap().components().count();
                let start = ["", r".\", r".\\", r"f\..\"][pick(4)];
                // One step too few or too many also leads somewhere, through what is in between.
                let up = r"..\".repeat((depth + pick(3)).saturating_sub(1));
                let text = format!("{start}{up}{below}");
                let text = text.trim_end_matches('\\');
                if !link_to(if text.is_empty() { "." } else { text }, &link, true) {
                    return;
                }
            }
            // One that leads above the test's folder is compared, but nothing is made through it.
            if fs::canonicalize(&link).is_ok_and(|real| real.starts_with(&root)) {
                folders.push(link.clone());
            }
            links.push(link);
        }
        for link in &links {
            agrees_with_windows(link);
            for name in ["f", "l0", "l3", r"l7\f"] {
                agrees_with_windows(&link.join(name));
            }
        }
    }
}

#[test]
fn links_that_lead_away_are_refused_wherever_they_are_on_the_way() {
    let dir = tempdir().unwrap();
    let root = fs::canonicalize(dir.path()).unwrap();
    fs::create_dir(root.join("src")).unwrap();
    if !link_to(REFUSED_TARGET, &root.join("away"), true) {
        return;
    }
    link_to(REFUSED_TARGET, &root.join("away.md"), false);
    link_to(r"src\..\away.md", &root.join("again.md"), false);
    link_to(r"away\notes.md", &root.join("inside.md"), false);
    link_to(r"..\away", &root.join("src").join("up"), true);
    junction_to(&root.join("src"), &root.join("junction"));
    for name in ["away", "away.md", "again.md", "inside.md", r"away\sub", r"src\up", r"junction\up\x", "away.md:part"] {
        assert!(is_refused(check(&root.join(name))), "{name}");
    }
    assert!(is_file(&root.join("away.md")));
    assert!(!is_file(&root.join("gone.md")));
}

/// In the usual form of a path, Windows reads `x.` as `x`.
#[test]
fn a_name_that_ends_in_a_dot_is_not_taken_for_the_link_beside_it() {
    let dir = tempdir().unwrap();
    let root = exact(dir.path());
    fs::write(root.join("x."), "plain").unwrap();
    if !link_to(REFUSED_TARGET, &root.join("x"), true) {
        return;
    }
    let entries: Vec<DirEntry> = fs::read_dir(&root).unwrap().flatten().collect();
    let seen = |name: &str| {
        let entry = entries.iter().find(|entry| entry.file_name() == OsString::from(name)).unwrap();
        let look = look(entry).unwrap();
        (look.is_dir, look.size)
    };
    assert_eq!(seen("x."), (false, Some(5)));
    assert_eq!(seen("x"), (true, None), "a link that leads away is what it was made for");
}

// --- The routes that ask here ------------------------------------------------------------------

use crate::folders::{inspect_local_folder, FolderStatus};
use crate::project_files::search_local;
use crate::workspace_files::tests::{git_available, git_in};
use crate::workspace_files::{
    collect_local_changes, list_local_dir, local_git_status, read_local_diff, read_local_preview,
};

fn text(path: &Path) -> String {
    path.to_str().unwrap().to_string()
}

/// A folder with a file, a folder and a link to each, and two links that lead away.
fn project_with_links() -> Option<tempfile::TempDir> {
    let dir = tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("docs")).unwrap();
    fs::write(root.join("notes.md"), "notes").unwrap();
    let made = link_to("notes.md", &root.join("same.md"), false)
        && link_to("docs", &root.join("same-docs"), true)
        && link_to(REFUSED_TARGET, &root.join("away.md"), false)
        && link_to(REFUSED_TARGET, &root.join("away-docs"), true);
    made.then_some(dir)
}

#[test]
fn the_files_tab_names_a_link_that_leads_away_and_does_not_open_it() {
    let Some(dir) = project_with_links() else { return };
    let listed = list_local_dir(&text(dir.path()));
    let seen: Vec<_> = listed.entries.iter().map(|e| (e.name.as_str(), e.kind.as_str(), e.size)).collect();
    assert_eq!(
        seen,
        [
            ("away-docs", "folder", None),
            ("docs", "folder", None),
            ("same-docs", "folder", None),
            ("away.md", "file", None),
            ("notes.md", "file", Some(5)),
            ("same.md", "file", Some(5)),
        ]
    );
    let refused = list_local_dir(&text(&dir.path().join("away-docs")));
    assert_eq!(refused.reason.as_deref(), Some("Folders on a network share are not listed."));
    let preview = read_local_preview(&text(&dir.path().join("away.md")), None);
    assert_eq!(preview.status, "denied");
    assert_eq!(read_local_preview("same.md", Some(&text(dir.path()))).status, "ok");
}

#[test]
fn the_file_search_names_a_link_that_leads_away_and_does_not_open_it() {
    let Some(dir) = project_with_links() else { return };
    let found = search_local(&text(dir.path()), "", 200, true);
    let seen: Vec<_> = found.entries.iter().map(|e| (e.path.as_str(), e.size)).collect();
    // Linked folders are left out, as before.
    assert_eq!(seen, [("docs", None), ("away.md", None), ("notes.md", Some(5)), ("same.md", Some(5))]);
    let refused = search_local(&text(&dir.path().join("away-docs")), "", 200, true);
    assert_eq!(refused.status, FolderStatus::Invalid);
    assert!(refused.message.unwrap().contains("network share"));
    // Judged by its text alone.
    assert!(search_local(r"\\127.0.0.1\share", "", 200, true).message.unwrap().contains("network share"));
}

#[test]
fn a_folder_that_is_a_link_to_another_computer_is_not_opened() {
    let Some(dir) = project_with_links() else { return };
    let refused = inspect_local_folder(&text(&dir.path().join("away-docs")));
    assert_eq!(refused.status, FolderStatus::Invalid);
    assert!(refused.message.unwrap().contains("another computer"));
    assert_eq!(inspect_local_folder(&text(&dir.path().join("same-docs"))).status, FolderStatus::Ok);
}

#[test]
fn an_attached_link_to_another_computer_is_not_opened() {
    let Some(dir) = project_with_links() else { return };
    let store = crate::attachments::AttachmentStore::new(dir.path().join("staged"));
    let refused = store.stage_path(&text(&dir.path().join("away.md")), "picker").unwrap_err();
    assert!(refused.message.contains("another computer"), "{}", refused.message);
    assert!(store.stage_path(&text(&dir.path().join("same.md")), "picker").is_ok());
}

/// The folder chooser reads the branch itself. The place that is named here is a local folder by
/// the name of its device, which Windows would open.
#[test]
fn the_branch_is_read_through_local_git_files_only() {
    let dir = tempdir().unwrap();
    let metadata = dir.path().join("metadata");
    fs::create_dir(&metadata).unwrap();
    fs::write(metadata.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    let repo = dir.path().join("demo-app");
    fs::create_dir(&repo).unwrap();
    let branch = |folder: &Path| inspect_local_folder(&text(folder)).git.branch;

    for (named, expected) in [
        ("../metadata".to_string(), Some("main")),
        (text(&metadata).replace('\\', "/"), Some("main")),
        (format!(r"\\.\{}", metadata.display()), None),
        (format!("//./{}", text(&metadata).replace('\\', "/")), None),
    ] {
        fs::write(repo.join(".git"), format!("gitdir: {named}\n")).unwrap();
        assert_eq!(branch(&repo).as_deref(), expected, "{named}");
    }
    fs::remove_file(repo.join(".git")).unwrap();
    junction_to(&metadata, &repo.join(".git"));
    assert_eq!(branch(&repo).as_deref(), Some("main"));
    assert_eq!(branch(&fs::canonicalize(&repo).unwrap()).as_deref(), Some("main"));
}

fn repository(root: &Path) -> PathBuf {
    let repo = root.join("demo-app");
    fs::create_dir(&repo).unwrap();
    git_in(&repo, &["init", "--quiet", "--initial-branch=main"]);
    fs::write(repo.join("notes.md"), "one\n").unwrap();
    git_in(&repo, &["add", "."]);
    git_in(&repo, &["commit", "--quiet", "-m", "first"]);
    fs::write(repo.join("notes.md"), "two\n").unwrap();
    repo
}

fn is_read(repo: &Path) -> bool {
    let status = local_git_status(&text(repo)).status;
    let changes = collect_local_changes(Some(&text(repo))).status;
    let diff = read_local_diff(&text(repo), "notes.md", None, false).status;
    let answers = (status.as_str(), changes.as_str(), diff.as_str());
    assert!(matches!(answers, ("ok", "ok", "ok") | ("not_a_repo", "not_repo", "error")), "{answers:?}");
    status == "ok"
}

#[test]
fn git_is_not_started_where_a_file_of_the_repository_leads_away() {
    if !git_available() {
        return;
    }
    let dir = tempdir().unwrap();
    let repo = repository(dir.path());
    let git_dir = repo.join(".git");
    let quoted = REFUSED_TARGET.replace('\\', r"\\");
    let config = fs::read_to_string(git_dir.join("config")).unwrap();
    assert!(is_read(&repo));

    for (added, stays) in [
        (format!("[include]\n\tpath = {quoted}\n"), false),
        (format!("[INCLUDE]\n\tpath = \"{quoted}\"\n"), false),
        (format!("[includeIf \"onbranch:other\"]\n\tpath = {quoted}\n"), false),
        ("[include]\n\tpath = more\n".to_string(), false),
        ("[include]\n\tpath = missing\n[core]\n\tworktree = ..\n".to_string(), true),
    ] {
        fs::write(git_dir.join("more"), format!("[include]\n\tpath = {quoted}\n")).unwrap();
        fs::write(git_dir.join("config"), format!("{config}{added}")).unwrap();
        assert_eq!(is_read(&repo), stays, "{added}");
    }
    fs::write(git_dir.join("config"), &config).unwrap();

    let borrowed = git_dir.join("objects").join("info").join("alternates");
    fs::create_dir_all(borrowed.parent().unwrap()).unwrap();
    fs::write(&borrowed, format!("{REFUSED_TARGET}\n")).unwrap();
    assert!(!is_read(&repo));
    fs::create_dir_all(dir.path().join("other").join("objects")).unwrap();
    fs::write(&borrowed, "../../../other/objects\n").unwrap();
    assert!(is_read(&repo));
    fs::remove_file(&borrowed).unwrap();

    for name in ["packed-refs", "info/exclude", "objects/ab", "../.gitmodules"] {
        let link = git_dir.join(name);
        let _ = fs::remove_file(&link);
        if !link_to(REFUSED_TARGET, &link, name.starts_with("objects")) {
            return;
        }
        assert!(!is_read(&repo), "{name}");
        let _ = fs::remove_file(&link).or_else(|_| fs::remove_dir(&link));
        assert!(is_read(&repo), "{name}");
    }
}

#[test]
fn a_linked_worktree_and_a_submodule_are_still_read() {
    if !git_available() {
        return;
    }
    let dir = tempdir().unwrap();
    let repo = repository(dir.path());
    let worktree = dir.path().join("docs-site");
    git_in(&repo, &["worktree", "add", "--quiet", "-b", "docs", worktree.to_str().unwrap()]);
    fs::write(worktree.join("notes.md"), "three\n").unwrap();
    assert!(is_read(&worktree));

    let inner = fs::canonicalize(dir.path()).unwrap().join("inner");
    fs::create_dir(&inner).unwrap();
    let inner = repository(&inner);
    let source = crate::workspace_files::display_path(&inner);
    git_in(&repo, &["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", &source, "part"]);
    git_in(&repo, &["commit", "--quiet", "-m", "second", "--", "part", ".gitmodules"]);
    fs::write(repo.join("part").join("notes.md"), "four\n").unwrap();
    let changed = |repo: &Path| -> Vec<String> {
        collect_local_changes(Some(&text(repo))).files.into_iter().map(|file| file.path).collect()
    };
    assert_eq!(changed(&repo), ["notes.md", "part"]);

    // A submodule that leads away is left out, and the repository around it is still read.
    fs::write(repo.join("part").join(".git"), format!("gitdir: {REFUSED_TARGET}\n")).unwrap();
    assert!(is_read(&repo));
    assert_eq!(changed(&repo), ["notes.md"]);
}

#[test]
fn a_new_link_in_a_repository_is_shown_as_its_own_text() {
    if !git_available() {
        return;
    }
    let dir = tempdir().unwrap();
    let repo = repository(dir.path());
    if !link_to(REFUSED_TARGET, &repo.join("away"), true) {
        return;
    }
    link_to("notes.md", &repo.join("same.md"), false);
    let shown = |name: &str| read_local_diff(&text(&repo), name, None, true);
    assert_eq!(
        shown("away").diff.unwrap(),
        "diff --git a/away b/away\nnew file mode 120000\n--- /dev/null\n+++ b/away\n@@ -0,0 +1 @@\n\
         +//?/GLOBALROOT/iris-test/docs\n\\ No newline at end of file\n"
    );
    assert!(shown("same.md").diff.unwrap().contains("\n+notes.md\n"));
    assert_eq!(shown("away/notes.md").status, "missing");
}
