use super::*;
use tempfile::tempdir;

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
fn any_file_can_be_attached_but_those_that_open_iris() {
    let dir = tempdir().unwrap();
    assert_eq!(read_attached(&write(&dir.path().join(".env"), "demo")).unwrap(), b"demo");
    for (name, content) in [
        ("web-devices.json", "[]"),
        ("web-pairing-code.json", "{}"),
        ("secrets.json", r#"{"iris:host:host-local": "invented"}"#),
    ] {
        assert!(read_attached(&write(&dir.path().join(name), content)).is_err(), "{name}");
    }
    assert!(read_attached(&write(&dir.path().join("demo-app/secrets.json"), "{}")).is_ok());
}
