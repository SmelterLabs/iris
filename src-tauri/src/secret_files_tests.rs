use super::*;
use tempfile::TempDir;

/// A temporary folder by its full name. Windows can give the temporary folder in a short form
/// (`RUNNER~1`), which these tests would compare with the full name a link resolves to.
fn tempdir() -> std::io::Result<TempDir> {
    let folder = local_links::canonicalize(&std::env::temp_dir())?;
    tempfile::tempdir_in(display_path(&folder))
}

/// Puts a link to a folder at `link`. On Windows a junction, which needs no special rights.
pub(crate) fn link_folder(target: &Path, link: &Path) {
    #[cfg(windows)]
    {
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .args([link, target])
            .output()
            .unwrap();
        assert!(output.status.success());
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

fn write(path: &Path, content: &str) -> PathBuf {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
    path.to_path_buf()
}

/// A rule that knows no folder of the computer the tests run on.
fn rule() -> SecretRule {
    SecretRule::with(&[], &[])
}

#[test]
fn the_bridge_plugin_has_the_same_lists() {
    // A checkout on Windows can have CRLF line endings.
    let plugin = include_str!("../../plugins/iris-gateway-bridge/secret_files.py").replace("\r\n", "\n");
    let list = |name: &str| -> Vec<String> {
        let body = plugin.split_once(&format!("\n{name} = (")).unwrap_or_else(|| panic!("{name}")).1;
        let body = body.split_once("\n)").map_or(body, |(list, _)| list);
        let body = if body.starts_with('\n') { body } else { body.split_once(")\n").map_or(body, |(list, _)| list) };
        body.lines()
            .filter(|line| !line.trim_start().starts_with('#'))
            .flat_map(|line| line.split('"').skip(1).step_by(2))
            .map(ToString::to_string)
            .collect()
    };
    for (name, own) in [
        ("REFUSED_FOLDERS", REFUSED_FOLDERS),
        ("SECRET_NAMES", SECRET_NAMES),
        ("SECRET_NAME_STARTS", SECRET_NAME_STARTS),
        ("SECRET_EXTS", SECRET_EXTS),
        ("SIGN_IN_PLACES", SIGN_IN_PLACES),
        ("SYSTEM_FOLDERS", SYSTEM_FOLDERS),
        ("HERMES_SECRET_FOLDERS", HERMES_SECRET_FOLDERS),
        ("HERMES_SETTINGS_FOLDERS", HERMES_SETTINGS_FOLDERS),
        ("HERMES_SETTINGS_TREES", HERMES_SETTINGS_TREES),
        ("HERMES_WORK_FOLDERS", HERMES_WORK_FOLDERS),
        ("HERMES_SHOWN_EXTS", HERMES_SHOWN_EXTS),
        ("HERMES_HOME_COMPANIONS", HERMES_HOME_COMPANIONS),
        ("HERMES_LINKED_FILES", HERMES_LINKED_FILES),
    ] {
        assert_eq!(list(name), own, "{name}");
    }
    for line in [
        format!("HERMES_HOME_FILE = \"{HERMES_HOME_FILE}\""),
        format!("HERMES_EXTENSION_SETTINGS = \"{HERMES_EXTENSION_SETTINGS}\""),
        format!("IRIS_KEYS_NAME = \"{IRIS_KEYS_NAME}\""),
        format!("IRIS_KEYS_MARK = b'{}'", String::from_utf8_lossy(IRIS_KEYS_MARK)),
    ] {
        assert!(plugin.contains(&line), "{line}");
    }
    assert!(IRIS_ACCESS_NAME_STARTS.iter().all(|name| SECRET_NAME_STARTS.contains(name)));
}

#[test]
fn names_that_hold_secrets_are_told_by_the_text_of_a_path() {
    for path in [
        "/home/alex/.ssh/config", "/home/alex/.AWS/credentials", "/workspace/demo-app/.env",
        "/workspace/demo-app/.env.local", "/workspace/demo-app/.envrc", "/workspace/demo-app/server.PEM",
        "/workspace/demo-app/id_ed25519", "/home/alex/_netrc", "/home/alex/.claude.json.backup",
        "/home/alex/.codex/auth.json", "/home/alex/.config/gcloud/legacy/demo.json",
        "/home/alex/web-pairing-code.json.1a2b.tmp", "/home/alex/.ſſh/config",
    ] {
        assert!(names_secret(Path::new(path)), "{path}");
    }
    for path in [
        "/workspace/demo-app/src/env.ts", "/workspace/demo-app/secrets.json", "/workspace/demo-app/auth.json",
        "/workspace/demo-app/config.yaml", "/workspace/demo-app/.azure/pipelines/build.yml",
        "/workspace/demo-app/.claude/settings.json", "",
    ] {
        assert!(!names_secret(Path::new(path)), "{path}");
    }
}

#[cfg(windows)]
#[test]
fn other_spellings_that_windows_takes_for_the_same_file() {
    for path in [r"C:\demo\.env::$DATA", r"C:\demo\.env.", r"\\?\C:\demo\.ssh. \config", r"C:\demo\server.key:x"] {
        assert!(names_secret(Path::new(path)), "{path}");
    }
}

#[test]
fn git_storage_and_system_folders_are_refused() {
    let dir = tempdir().unwrap();
    for place in [".git/config", ".git/objects/1a/2b", ".GIT/index", "lib/.git/HEAD"] {
        assert!(rule().refuses(&dir.path().join(place)), "{place}");
    }
    assert!(!rule().refuses(&dir.path().join(".git")));
    assert!(!rule().refuses(&dir.path().join(".github").join("workflow.yml")));
    if cfg!(unix) {
        for path in ["/proc/self/environ", "/run/secrets/demo", "/etc/hermes/config.yaml"] {
            assert!(rule().refuses(Path::new(path)), "{path}");
        }
        assert!(!rule().refuses(Path::new("/process/notes.md")));
    }
}

const KEPT_BY_HERMES: &[&str] = &[
    "config.yaml", "CONFIG.YAML.bak", ".config_x1y2.tmp", "auth.json.old", "auth.lock", "state.db-wal",
    "auth/demo.json", "cache/demo_cache.json", "mcp-tokens/demo.json", "platforms/pairing/demo.json",
    "platforms/demo/session/keys.json", "backups/notes.md", "shared/demo_auth.json",
    "home/.config/demo/hosts.yml", "demo-extension/config.json",
];
const SHOWN_FROM_HERMES: &[&str] = &[
    "SOUL.md", "report.html", "chart.py", "attachments/iris_demo.json", "cache/iris-pictures/demo.png",
    "memories/MEMORY.md", "skills/demo/config.yaml", "home/demo-app/config.yaml",
    "workspace/demo-app/config.yaml", "workspace/config.json", "platforms/demo/media/photo.jpg", "logs/agent.log",
];

#[test]
fn keys_of_hermes_are_refused_and_its_documents_are_not() {
    let dir = tempdir().unwrap();
    let main = dir.path().join("hermes-home");
    let profile = main.join("profiles").join("agent-alpha");
    fs::create_dir_all(&profile).unwrap();
    let check = |rule: &mut SecretRule| {
        for home in [&main, &profile] {
            for name in KEPT_BY_HERMES {
                assert!(rule.refuses(&home.join(name)), "{name}");
            }
            for name in SHOWN_FROM_HERMES {
                assert!(!rule.refuses(&home.join(name)), "{name}");
            }
        }
        assert!(rule.refuses(&main.join("profiles/.deleted/agent-gamma/notes.md")));
    };
    assert!(!rule().refuses(&main.join("config.yaml")));
    // Known by its main home, by the home of one profile, and by a link to it.
    check(&mut SecretRule::with(&[main.clone()], &[]));
    check(&mut SecretRule::with(&[profile.clone()], &[]));
    let link = dir.path().join("linked");
    link_folder(&main, &link);
    let canonical = fs::canonicalize(&main).unwrap();
    assert!(SecretRule::with(&[link.clone()], &[]).refuses(&canonical.join("config.yaml")));
    // Known by nothing but what is in it, and by its name.
    write(&main.join("SOUL.md"), "# Agent");
    assert!(!rule().refuses(&main.join("config.yaml")));
    write(&main.join("state.db"), "");
    check(&mut rule());
    assert!(rule().refuses(&dir.path().join("other/.hermes/config.yaml")));
}

#[cfg(unix)]
#[test]
fn the_file_a_home_links_to_is_refused_where_it_really_is() {
    let dir = tempdir().unwrap();
    let kept = write(&dir.path().join("dotfiles/hermes.yaml"), "demo");
    let home = dir.path().join("home");
    fs::create_dir(&home).unwrap();
    std::os::unix::fs::symlink(&kept, home.join("config.yaml")).unwrap();
    assert!(!rule().refuses(&kept));
    assert!(SecretRule::with(&[home], &[]).refuses(&fs::canonicalize(&kept).unwrap()));
}

#[test]
fn the_keys_of_iris_are_refused_and_a_project_keeps_its_own_file() {
    let _lock = ENV_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let dir = tempdir().unwrap();
    let folder = dir.path().join("iris-config");
    let project = write(&dir.path().join("demo-app/secrets.json"), r#"{"stage": "demo"}"#);
    assert!(!rule().refuses(&project));
    // By what is in it, wherever it is, and by its folder whatever is in it.
    for name in ["secrets.json", "secrets.json.tmp"] {
        let keys = write(&folder.join(name), "{\n  \"iris:host:host-local\": \"invented\"\n}");
        assert!(rule().refuses(&keys), "{name}");
        write(&keys, "{}");
        assert!(!rule().refuses(&keys), "{name}");
        assert!(SecretRule::with(&[], &[folder.clone()]).refuses(&keys), "{name}");
    }
    // As Iris itself writes them, with the address of the host in the name.
    use crate::secrets::{FileSecretStore, SecretStore};
    let store = FileSecretStore::beside_config(&dir.path().join("other-config/config.json"));
    store.set_secret("iris:host:host-local@https://gateway.example.test", "invented").unwrap();
    assert!(rule().refuses(&dir.path().join("other-config/secrets.json")));
    assert!(!SecretRule::with(&[], &[folder.clone()]).refuses(&folder.join("config.json")));
    assert!(!SecretRule::with(&[], &[folder.clone()]).refuses(&project));

    // The folder of the Iris that runs is known, wherever it is.
    assert!(!SecretRule::new().refuses(&folder.join("secrets.json")));
    protect_config_folder(&folder.join("config.json"));
    assert!(SecretRule::new().refuses(&folder.join("secrets.json")));
}

#[test]
fn an_opened_file_is_judged_by_where_it_really_is() {
    let dir = tempdir().unwrap();
    write(&dir.path().join("docs/config"), "public");
    write(&dir.path().join(".ssh/config"), "invented");
    let asked = dir.path().join("docs").join("config");
    let (mut file, opened) = open_checked(&asked, &mut rule()).unwrap();
    let mut text = String::new();
    file.read_to_string(&mut text).unwrap();
    assert_eq!(text, "public");
    assert_eq!(fs::canonicalize(&opened).unwrap(), fs::canonicalize(&asked).unwrap());
    drop(file);
    // As it is when a link takes the place of the folder after `asked` was checked.
    fs::rename(dir.path().join("docs"), dir.path().join("before")).unwrap();
    link_folder(&dir.path().join(".ssh"), &dir.path().join("docs"));
    assert!(!rule().refuses(&asked));
    assert!(matches!(open_checked(&asked, &mut rule()), Err(OpenError::Secret)));
    assert!(matches!(open_checked(dir.path(), &mut rule()), Err(OpenError::NotAFile)));
}

#[cfg(unix)]
#[test]
fn a_pipe_is_refused_without_waiting_for_a_writer() {
    let dir = tempdir().unwrap();
    let pipe = dir.path().join("notes.md");
    assert!(std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success());
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let refused = matches!(open_checked(&pipe, &mut rule()), Err(OpenError::NotAFile));
        // Also when it took the place of a file after that was looked at.
        done.send(refused && open_without_waiting(&pipe).is_ok()).unwrap();
    });
    assert!(finished.recv_timeout(std::time::Duration::from_secs(10)).unwrap());
}

#[test]
fn attached_files_enforce_full_secret_rule_and_reject_direct_network_paths() {
    let dir = tempdir().unwrap();
    for (rel, content) in [
        (".env", "TOKEN=demo"),
        (".env.local", "API_KEY=demo"),
        (".ssh/id_rsa", "invented-ssh-key"),
        (".aws/credentials", "[default]\naws_secret_access_key=demo"),
        (".codex/auth.json", r#"{"token":"demo"}"#),
        (".claude/.credentials.json", r#"{"token":"demo"}"#),
        ("server.pem", "-----BEGIN PRIVATE KEY-----"),
        ("web-devices.json", "[]"),
        ("web-pairing-code.json", "{}"),
        ("secrets.json", r#"{"iris:host:host-local": "invented"}"#),
    ] {
        let err = read_attached(&write(&dir.path().join(rel), content)).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied, "{rel}");
    }

    // A symlink/junction to a secret folder is also rejected via opened_path.
    let link = dir.path().join("public-link");
    link_folder(&dir.path().join(".ssh"), &link);
    let err = read_attached(&link.join("id_rsa")).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);

    // Direct UNC / network share paths are refused before touching disk.
    for unc in [
        r"\\fileserver\share\notes.txt",
        "//fileserver/share/notes.txt",
        r"\/fileserver/share/notes.txt",
        r"/\fileserver\share\notes.txt",
        r"\\?\UNC\fileserver\share\notes.txt",
        r"\\?\unc\fileserver\share\notes.txt",
        "//?/UNC/fileserver/share/notes.txt",
        r"\\.\UNC\fileserver\share\notes.txt",
        r"\\?\GLOBALROOT\Device\Mup\fileserver\share\notes.txt",
        r"\??\UNC\fileserver\share\notes.txt",
    ] {
        assert!(is_direct_network_path(Path::new(unc)), "{unc}");
        let err = open_attached(Path::new(unc)).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied, "{unc}");
    }

    // Normal non-secret files remain readable (including a project's own non-Iris secrets.json).
    let notes = write(&dir.path().join("demo-app/notes.md"), "hello");
    assert_eq!(read_attached(&notes).unwrap(), b"hello");
    assert!(read_attached(&write(&dir.path().join("demo-app/secrets.json"), "{}")).is_ok());
}

static ENV_TEST_LOCK: Mutex<()> = Mutex::new(());

struct EnvGuard {
    saved: Vec<(&'static str, Option<OsString>)>,
}

impl EnvGuard {
    fn capture(keys: &[&'static str]) -> Self {
        let saved = keys.iter().map(|&k| (k, std::env::var_os(k))).collect();
        Self { saved }
    }

    fn set(&self, key: &str, value: impl AsRef<std::ffi::OsStr>) {
        std::env::set_var(key, value);
    }

    fn remove(&self, key: &str) {
        std::env::remove_var(key);
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (key, value) in &self.saved {
            match value {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
        clear_roots_cache();
    }
}

/// Runs in a process of its own: the cache and its counters are the program's, and every other test
/// that makes a rule at the same moment uses them too.
#[test]
fn stat_validated_cache_reuses_roots_without_rescanning_while_checking_every_target() {
    const ALONE: &str = "IRIS_TEST_SECRET_FILES_ALONE";
    if std::env::var_os(ALONE).is_none() {
        let run = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "secret_files::tests::stat_validated_cache_reuses_roots_without_rescanning_while_checking_every_target",
            ])
            .env(ALONE, "1")
            .output()
            .unwrap();
        let output = String::from_utf8_lossy(&run.stdout);
        assert!(run.status.success() && output.contains("1 passed"), "{output}");
        return;
    }
    let dir = tempdir().unwrap();
    let home = dir.path().join("hermes-home");
    for idx in 0..7 {
        let prof = home.join("profiles").join(format!("agent-{idx}"));
        write(&prof.join("config.yaml"), "model: demo");
        write(&prof.join("SOUL.md"), "# Agent");
    }
    let notes = write(&dir.path().join("demo-app/notes.md"), "hello");
    clear_roots_cache();

    // Newly created directories (< 100 ms old) must bypass the cache via the racy-clean guard.
    reset_cache_counters();
    assert!(SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&home.join("profiles/agent-0/config.yaml")));
    assert!(SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&home.join("profiles/agent-1/config.yaml")));
    let racy_counts = cache_counters();
    assert_eq!(racy_counts.snapshot_rebuilds, 2, "freshly created dirs must not be cached");
    assert!(racy_counts.profiles_read_dir >= 2);

    // Wait past the 100 ms racy-clean window so steady-state folders become cacheable.
    std::thread::sleep(Duration::from_millis(140));

    // First call after settling populates the cache.
    clear_roots_cache();
    reset_cache_counters();
    assert!(SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&home.join("profiles/agent-0/config.yaml")));
    let warm_counts = cache_counters();
    assert_eq!(warm_counts.snapshot_rebuilds, 1);
    assert!(warm_counts.profiles_read_dir >= 1);
    assert!(warm_counts.root_canonicalize >= 1);

    // Subsequent calls reuse the stat-validated snapshot with zero read_dir and zero root canonicalize,
    // while still executing every per-target refuses() check 1-for-1.
    reset_cache_counters();
    for idx in 0..20 {
        let mut rule = SecretRule::new_cached_with(&[home.clone()], &[]);
        let secret = home.join("profiles").join(format!("agent-{}", idx % 7)).join("config.yaml");
        let shown = home.join("profiles").join(format!("agent-{}", idx % 7)).join("SOUL.md");
        assert!(rule.refuses(&secret));
        assert!(!rule.refuses(&shown));
        assert!(!rule.refuses(&notes));
    }
    let hit_counts = cache_counters();
    assert_eq!(hit_counts.snapshot_rebuilds, 0, "warm cache must not rebuild");
    assert_eq!(hit_counts.profiles_read_dir, 0, "warm cache must not re-read profiles/");
    assert_eq!(hit_counts.root_canonicalize, 0, "warm cache must not re-canonicalize roots");
    assert_eq!(hit_counts.target_checks, 60, "every target check must still run");
}

#[test]
fn cache_invalidates_with_zero_staleness_on_rapid_profiles_env_links_and_dynamic_markers() {
    let _lock = ENV_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let env = EnvGuard::capture(&[
        "HERMES_HOME",
        "LOCALAPPDATA",
        "HOME",
        "USERPROFILE",
        "IRIS_CONFIG_PATH",
    ]);
    let dir = tempdir().unwrap();
    let home_a = dir.path().join("home-a");
    let home_b = dir.path().join("home-b");
    let empty_local = dir.path().join("empty-local");
    write(&home_a.join("profiles/agent-alpha/config.yaml"), "demo");
    write(&home_b.join("config.yaml"), "demo");
    let outside_a = dir.path().join("outside-a");
    let outside_b = dir.path().join("outside-b");
    write(&outside_a.join("config.yaml"), "demo");
    write(&outside_b.join("config.yaml"), "demo");
    let iris_dir_a = dir.path().join("iris-a");
    let iris_dir_b = dir.path().join("iris-b");
    write(&iris_dir_a.join("secrets.json"), "{}");
    write(&iris_dir_b.join("secrets.json"), "{}");

    std::thread::sleep(Duration::from_millis(140));

    // 1. Warm cache on home_a.
    env.set("HERMES_HOME", &home_a);
    env.set("LOCALAPPDATA", &empty_local);
    env.set("IRIS_CONFIG_PATH", iris_dir_a.join("config.json"));
    clear_roots_cache();
    assert!(SecretRule::new().refuses(&home_a.join("profiles/agent-alpha/config.yaml")));
    assert!(!SecretRule::new().refuses(&home_b.join("config.yaml")));
    assert!(!SecretRule::new().refuses(&outside_a.join("config.yaml")));
    assert!(SecretRule::new().refuses(&iris_dir_a.join("secrets.json")));
    assert!(!SecretRule::new().refuses(&iris_dir_b.join("secrets.json")));

    // 2. New profile + linked profile + <1 ms rapid second profile inside same mtime tick.
    let beta_env = write(&home_a.join("profiles/agent-beta/.env"), "TOKEN=invented");
    let beta_cfg = write(&home_a.join("profiles/agent-beta/config.yaml"), "demo");
    link_folder(&outside_a, &home_a.join("profiles").join("linked-a"));
    assert!(SecretRule::new().refuses(&beta_env), "new profile .env blocked immediately");
    assert!(SecretRule::new().refuses(&beta_cfg), "new profile config.yaml blocked immediately");
    assert!(SecretRule::new().refuses(&outside_a.join("config.yaml")), "first linked profile blocked immediately");

    // Immediately (< 1 ms later, same NTFS mtime tick) add a second linked profile.
    link_folder(&outside_b, &home_a.join("profiles").join("linked-b"));
    assert!(
        SecretRule::new().refuses(&outside_b.join("config.yaml")),
        "second rapid profile inside same mtime tick must be blocked immediately via racy-clean guard"
    );

    // 3. Env var switches reflect immediately.
    env.set("HERMES_HOME", &home_b);
    assert!(SecretRule::new().refuses(&home_b.join("config.yaml")));
    env.set("IRIS_CONFIG_PATH", iris_dir_b.join("config.json"));
    assert!(SecretRule::new().refuses(&iris_dir_b.join("secrets.json")));
    env.remove("HERMES_HOME");
    let local_hermes = dir.path().join("alt-local");
    write(&local_hermes.join("hermes/config.yaml"), "demo");
    env.set("LOCALAPPDATA", &local_hermes);
    assert!(SecretRule::new().refuses(&local_hermes.join("hermes/config.yaml")));
    #[cfg(unix)]
    {
        let alt_home = dir.path().join("alt-home");
        write(&alt_home.join(".hermes/config.yaml"), "demo");
        env.set("HOME", &alt_home);
        assert!(SecretRule::new().refuses(&alt_home.join(".hermes/config.yaml")));
    }

    // 4. Symlink/junction from workspace to .ssh/id_rsa, .env, or profile secret -> blocked immediately.
    env.set("HERMES_HOME", &home_a);
    env.set("LOCALAPPDATA", &empty_local);
    let workspace = dir.path().join("demo-workspace");
    fs::create_dir_all(&workspace).unwrap();
    let ssh_dir = dir.path().join(".ssh");
    write(&ssh_dir.join("id_rsa"), "invented-key");
    link_folder(&ssh_dir, &workspace.join("ssh-link"));
    assert!(matches!(
        open_checked(&workspace.join("ssh-link/id_rsa"), &mut SecretRule::new()),
        Err(OpenError::Secret)
    ));
    link_folder(&home_a.join("profiles").join("agent-alpha"), &workspace.join("profile-link"));
    assert!(matches!(
        open_checked(&workspace.join("profile-link/config.yaml"), &mut SecretRule::new()),
        Err(OpenError::Secret)
    ));

    // 5. Dynamic SOUL.md + state.db marker in an arbitrary workspace dir -> blocked immediately.
    let dyn_dir = dir.path().join("arbitrary-dir");
    let dyn_cfg = write(&dyn_dir.join("config.yaml"), "demo");
    assert!(!SecretRule::new().refuses(&dyn_cfg));
    write(&dyn_dir.join(HERMES_HOME_FILE), "# Agent");
    write(&dyn_dir.join(HERMES_HOME_COMPANIONS[0]), "");
    assert!(SecretRule::new().refuses(&dyn_cfg), "dynamic SOUL.md + state.db must never be cached across calls");
}

#[test]
fn cache_is_thread_safe_under_16_thread_concurrent_stress() {
    let _lock = ENV_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let dir = tempdir().unwrap();
    let home = dir.path().join("hermes-concurrent");
    for idx in 0..7 {
        write(&home.join("profiles").join(format!("agent-{idx}")).join("config.yaml"), "demo");
    }
    let allowed = write(&dir.path().join("demo-app/notes.md"), "public");
    let secret = home.join("profiles/agent-0/config.yaml");
    let late_outside = dir.path().join("late-outside");
    let late_cfg = write(&late_outside.join("config.yaml"), "secret");
    let late_link = home.join("profiles").join("late-linked");

    std::thread::sleep(Duration::from_millis(140));
    clear_roots_cache();
    // Warm cache before spawning threads.
    assert!(SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&secret));
    assert!(!SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&allowed));

    let linked_created = std::sync::atomic::AtomicBool::new(false);
    let errors = Mutex::new(Vec::<String>::new());
    std::thread::scope(|s| {
        let (home, allowed, secret, late_cfg, late_outside, late_link, linked_created, errors) = (
            &home,
            &allowed,
            &secret,
            &late_cfg,
            &late_outside,
            &late_link,
            &linked_created,
            &errors,
        );
        for tid in 0..16usize {
            s.spawn(move || {
                for step in 0..40 {
                    if tid == 0 && step == 15 {
                        link_folder(late_outside, late_link);
                        linked_created.store(true, Ordering::Release);
                    }
                    let saw_created = linked_created.load(Ordering::Acquire);
                    let mut rule = SecretRule::new_cached_with(std::slice::from_ref(home), &[]);
                    if rule.refuses(allowed) {
                        errors.lock().unwrap().push(format!("t{tid} s{step}: allowed file refused"));
                    }
                    if !rule.refuses(secret) {
                        errors.lock().unwrap().push(format!("t{tid} s{step}: secret file allowed"));
                    }
                    if saw_created && !rule.refuses(late_cfg) {
                        errors.lock().unwrap().push(format!("t{tid} s{step}: late linked profile allowed after creation"));
                    }
                }
            });
        }
    });
    let errors = errors.into_inner().unwrap();
    assert!(errors.is_empty(), "concurrent errors: {errors:?}");
}

#[test]
fn cache_invalidates_when_missing_profiles_dir_appears_or_junction_repoints() {
    let _lock = ENV_TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let dir = tempdir().unwrap();
    let home = dir.path().join("hermes-empty");
    fs::create_dir_all(&home).unwrap();
    let target_a = dir.path().join("target-a");
    let target_b = dir.path().join("target-b");
    let cfg_a = write(&target_a.join("config.yaml"), "demo-a");
    let cfg_b = write(&target_b.join("config.yaml"), "demo-b");

    std::thread::sleep(Duration::from_millis(140));
    clear_roots_cache();

    // Warm cache while profiles/ does not yet exist.
    assert!(!SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&cfg_a));
    assert!(!SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&cfg_b));

    // Creating profiles/ and adding a junction invalidates immediately.
    let profiles = home.join("profiles");
    fs::create_dir_all(&profiles).unwrap();
    let link = profiles.join("swap-agent");
    link_folder(&target_a, &link);
    assert!(SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&cfg_a), "newly created profiles/ junction must block immediately");
    assert!(!SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&cfg_b));

    // Wait past racy-clean window so the junction snapshot is cached, then repoint the junction.
    std::thread::sleep(Duration::from_millis(140));
    assert!(SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&cfg_a));
    #[cfg(windows)]
    fs::remove_dir(&link).unwrap();
    #[cfg(unix)]
    fs::remove_file(&link).unwrap();
    link_folder(&target_b, &link);
    assert!(SecretRule::new_cached_with(&[home.clone()], &[]).refuses(&cfg_b), "repointed profile junction must block new target immediately");
}

