//! Files and folders only the account that runs Iris may open.
//!
//! What Iris keeps beside the config file is private: pasted text, screenshots, notes, drafts,
//! session titles, host addresses. On Unix a file is readable by every account on the computer
//! unless its creator says otherwise, so everything stored there is written through this module.
//! On Windows the folder's inherited access list decides, and these are the plain calls.

use crate::attachments::ATTACHMENTS_DIR_NAME;
use crate::workspace_files::NOTES_DIR;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::time::{Duration, Instant};

/// Files Iris keeps beside the config file. The files of paired devices are not listed: they set
/// their own mode each time they are written.
const FILES_BESIDE_CONFIG: &[&str] = &[
    crate::local_state::LOCAL_STATE_FILE_NAME,
    "local-models.json",
    "secrets.json",
    "secrets.json.tmp",
    crate::restart_resume::JOURNAL_FILENAME,
    "session-cache.json",
    "session-folders.json",
    "session-models.json",
    crate::session_seen::SESSION_SEEN_FILE,
];

/// `fs::create_dir_all`, with every folder it creates open to this account only. A folder that
/// is already there keeps its mode.
pub fn create_dir_all(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// How a private file is opened for writing: created or emptied, and readable by this account
/// only when it is created.
pub fn write_options() -> fs::OpenOptions {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

/// `fs::write` for a private file.
pub fn write(path: &Path, contents: impl AsRef<[u8]>) -> io::Result<()> {
    let mut file = write_options().open(path)?;
    // The mode above is only for a file created now. One that was there before, such as a temp
    // file an interrupted save left behind, is closed to others before anything is in it. Best
    // effort: some mounted drives have no modes to set, and saving must still work there.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    file.write_all(contents.as_ref())
}

/// Writes a new file for credentials. Unlike [`write`] this is not best effort: a file that is
/// already at `path` is replaced, never written into, and where the new file is open to other
/// accounts, as on a mounted drive without modes, nothing is written and the error is of the kind
/// `Unsupported`.
pub fn write_secret(path: &Path, contents: &[u8]) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(err) if err.kind() != io::ErrorKind::NotFound => return Err(err),
        _ => {}
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    let written = require_private(&file).and_then(|()| file.write_all(contents));
    if written.is_err() {
        drop(file);
        let _ = fs::remove_file(path);
    }
    written
}

#[cfg(unix)]
fn require_private(file: &fs::File) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if file.metadata()?.permissions().mode() & 0o077 == 0 {
        return Ok(());
    }
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "files in this folder are open to other accounts on this computer",
    ))
}

#[cfg(not(unix))]
fn require_private(_file: &fs::File) -> io::Result<()> {
    Ok(())
}

/// How long a change to a shared file waits for another Iris that is changing it.
const LOCK_WAIT: Duration = Duration::from_secs(2);

/// Held while a file that two Iris programs can share is read, changed and written back: the
/// desktop app and `iris-web` may use one config folder. Released when dropped, and by the
/// operating system when the program ends.
#[must_use]
pub struct SharedFileLock(#[allow(dead_code)] Option<fs::File>);

/// Take the lock for changing `path`, kept in a file beside it with the extension `lock` (the
/// file itself is replaced on each save, so it cannot carry the lock). A folder on a drive
/// that has no locks still works: the change then goes ahead without one.
pub fn lock_for_change(path: &Path) -> io::Result<SharedFileLock> {
    lock_within(path, LOCK_WAIT)
}

fn lock_within(path: &Path, wait: Duration) -> io::Result<SharedFileLock> {
    if let Some(dir) = path.parent() {
        create_dir_all(dir)?;
    }
    let file = write_options().truncate(false).open(path.with_extension("lock"))?;
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(SharedFileLock(Some(file))),
            Err(fs::TryLockError::Error(_)) => return Ok(SharedFileLock(None)),
            Err(fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(fs::TryLockError::WouldBlock) => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "another Iris program is changing this file; try again",
                ));
            }
        }
    }
}

/// Close to other accounts what an earlier version of Iris left open beside `config_path`: the
/// files Iris keeps there and the folders of attachments and notes.
///
/// The config folder itself is only touched when it is `own_dir`, Iris's own folder on this
/// platform. One picked by hand can be a folder other programs and accounts use as well.
pub fn restrict_existing(config_path: &Path, own_dir: Option<&Path>) {
    if let Some(dir) = config_path.parent().filter(|dir| Some(*dir) == own_dir) {
        restrict(dir);
    }
    restrict(config_path);
    for name in FILES_BESIDE_CONFIG.iter().chain(&[ATTACHMENTS_DIR_NAME, NOTES_DIR]) {
        restrict(&config_path.with_file_name(name));
    }
}

/// Take the rights of the group and of others away from a file or folder. Best effort: it may
/// not exist, or belong to another account. A link is left alone, and so is what it points to.
#[cfg(unix)]
fn restrict(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    let mode = meta.permissions().mode();
    if !meta.file_type().is_symlink() && mode & 0o077 != 0 {
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode & 0o7700));
    }
}

#[cfg(not(unix))]
fn restrict(_path: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_private_file_is_written_and_replaced_like_any_other() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("iris").join("notes");
        create_dir_all(&dir).unwrap();
        create_dir_all(&dir).expect("a folder that is there is fine");
        create_dir_all(Path::new("")).expect("a config path without a folder is fine");

        let file = dir.join("demo.md");
        write(&file, "a first, longer text").unwrap();
        write(&file, "second").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "second");

        restrict_existing(&temp.path().join("iris").join("config.json"), None);
        assert_eq!(fs::read_to_string(&file).unwrap(), "second");
        assert!(write(&temp.path().join("missing").join("demo.md"), "x").is_err());
    }

    #[test]
    fn a_shared_file_is_changed_by_one_program_at_a_time() {
        let temp = tempfile::tempdir().unwrap();
        let config = temp.path().join("iris").join("config.json");
        let short = Duration::from_millis(30);

        let held = lock_for_change(&config).unwrap();
        let refused = lock_within(&config, short).err().expect("the lock is taken");
        assert_eq!(refused.kind(), io::ErrorKind::TimedOut);
        drop(lock_within(&config.with_file_name("web-devices.json"), short).expect("another file is free"));

        std::thread::scope(|scope| {
            let waiting = scope.spawn(|| lock_for_change(&config).map(|_| ()));
            std::thread::sleep(short);
            drop(held);
            waiting.join().unwrap().expect("a waiting change goes ahead once the lock is free");
        });
    }
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::path::PathBuf;

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o7777
    }

    fn set_mode(path: &Path, mode: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    /// A file or folder as earlier versions left it.
    fn open_file(path: PathBuf) -> PathBuf {
        fs::write(&path, "{}").unwrap();
        set_mode(&path, 0o644);
        path
    }

    fn open_dir(path: PathBuf) -> PathBuf {
        fs::create_dir_all(&path).unwrap();
        set_mode(&path, 0o755);
        path
    }

    /// `dir` and everything below it.
    fn tree(dir: &Path) -> Vec<PathBuf> {
        let mut found = vec![dir.to_path_buf()];
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                found.extend(tree(&path));
            } else {
                found.push(path);
            }
        }
        found
    }

    #[test]
    fn what_iris_keeps_beside_the_config_is_closed_to_other_accounts() {
        let temp = tempfile::tempdir().unwrap();
        let config_path = temp.path().join("iris").join("config.json");
        let beside = |name: &str| config_path.with_file_name(name);

        let mut cfg = crate::config::load_or_init_config(&config_path).unwrap();
        assert_eq!(mode(&config_path), 0o600, "the first config file");
        cfg.ui.startup_agent_id = Some("agent-alpha".to_string());
        crate::config::save_config(&config_path, &cfg).unwrap();

        let store = std::sync::Arc::new(crate::attachments::AttachmentStore::beside_config(&config_path));
        store.stage_bytes("note.txt", b"pasted text", "paste").unwrap();
        let reservation = store.begin_upload(None).unwrap();
        let upload = reservation.path().to_path_buf();
        write_options().open(&upload).unwrap();
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(8, 6).write_to(&mut png, image::ImageFormat::Png).unwrap();
        crate::attachment_send::SentImageCache::new(store.dir())
            .store(&"0a".repeat(16), &png.into_inner())
            .expect("a kept picture");

        let note = crate::workspace_files::project_note_path(&config_path, "demo-app").unwrap();
        crate::workspace_files::write_project_note(&note, "a note").unwrap();
        let state = serde_json::json!({ "drafts": {} });
        crate::local_state::save_local_state(&crate::local_state::local_state_path(&config_path), &state).unwrap();
        crate::session_seen::save_session_seen_file(
            &crate::session_seen::session_seen_path(&config_path),
            &Default::default(),
        )
        .unwrap();
        crate::session_models::SessionModelStore::load(Some(beside("session-models.json"))).remember(
            "agent-alpha",
            "session-1",
            crate::session_models::SessionModelChoice::new("demo-model", None, None).unwrap(),
        );
        crate::native_gateway::SessionCacheStore::beside_config(&config_path).set_host("host-local", &[]);

        let kept = tree(config_path.parent().unwrap());
        for expected in [&note, &upload, &beside("session-models.json"), &beside("session-cache.json")] {
            assert!(kept.contains(expected), "{} was not written", expected.display());
        }
        for path in &kept {
            let wanted = if path.is_dir() { 0o700 } else { 0o600 };
            assert_eq!(mode(path), wanted, "{}", path.display());
        }
    }

    #[test]
    fn a_file_that_was_open_to_others_is_closed_when_it_is_written() {
        let temp = tempfile::tempdir().unwrap();
        let file = open_file(temp.path().join("config.json.tmp"));
        write(&file, "private").unwrap();
        assert_eq!(mode(&file), 0o600);
    }

    #[test]
    fn startup_closes_what_an_earlier_version_left_open() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open_dir(temp.path().join("iris"));
        let config_path = open_file(dir.join("config.json"));
        let cache = open_file(dir.join("session-cache.json"));
        let secrets = open_file(dir.join("secrets.json"));
        let interrupted = open_file(dir.join("secrets.json.tmp"));
        let attachments = open_dir(dir.join(ATTACHMENTS_DIR_NAME));
        let notes = open_dir(dir.join(NOTES_DIR));

        restrict_existing(&config_path, Some(&dir));
        for closed in [&dir, &attachments, &notes] {
            assert_eq!(mode(closed), 0o700, "{}", closed.display());
        }
        for closed in [&config_path, &cache, &secrets, &interrupted] {
            assert_eq!(mode(closed), 0o600, "{}", closed.display());
        }
    }

    #[test]
    fn startup_leaves_a_folder_picked_by_hand_and_the_files_of_others_alone() {
        let temp = tempfile::tempdir().unwrap();
        let dir = open_dir(temp.path().join("shared"));
        let config_path = open_file(dir.join("config.json"));
        let attachments = open_dir(dir.join(ATTACHMENTS_DIR_NAME));
        let unrelated = open_file(dir.join("unrelated.txt"));
        let elsewhere = open_dir(temp.path().join("elsewhere"));
        symlink(&elsewhere, dir.join(NOTES_DIR)).unwrap();

        restrict_existing(&config_path, Some(&temp.path().join("iris")));
        assert_eq!(mode(&dir), 0o755);
        assert_eq!(mode(&unrelated), 0o644);
        assert_eq!(mode(&elsewhere), 0o755, "a link is not followed");
        assert_eq!(mode(&config_path), 0o600);
        assert_eq!(mode(&attachments), 0o700);
    }
}
