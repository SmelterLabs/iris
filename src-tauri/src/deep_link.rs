//! `iris://` deep-link parsing, startup registration (Windows HKCU), and cold/warm handoff.
//!
//! Supported URL shapes:
//! - `iris://session/<session_id>`
//! - `iris://session/<session_id>?agent=<agent_id>&host=<host_id>&profile=<profile>`
//! - `iris://session?session=<session_id>&agent=<agent_id>&host=<host_id>&profile=<profile>`

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkTarget {
    pub session_id: String,
    pub agent_id: Option<String>,
    pub host: Option<String>,
    pub profile: Option<String>,
}

/// Holds a deep link passed on cold-start until the webview mounts and consumes it.
#[derive(Default)]
pub struct PendingDeepLink {
    inner: Mutex<Option<DeepLinkTarget>>,
}

impl PendingDeepLink {
    pub fn set(&self, target: DeepLinkTarget) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = Some(target);
        }
    }

    pub fn take(&self) -> Option<DeepLinkTarget> {
        self.inner.lock().ok().and_then(|mut g| g.take())
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(pair), String::new()),
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim().to_string();
        if !key.is_empty() && !val.is_empty() {
            map.insert(key, val);
        }
    }
    map
}

/// Parse an `iris://` URL into a `DeepLinkTarget`, returning `None` for non-matching strings.
pub fn parse_iris_url(raw: &str) -> Option<DeepLinkTarget> {
    let trimmed = raw.trim().trim_matches('"');
    let rest = trimmed
        .strip_prefix("iris://")
        .or_else(|| trimmed.strip_prefix("IRIS://"))?;
    let (path_part, query_part) = match rest.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (rest, None),
    };
    let segments: Vec<String> = path_part
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(percent_decode)
        .collect();

    let kind = segments.first()?.to_ascii_lowercase();
    if kind != "session" && kind != "sessions" && kind != "open" {
        return None;
    }

    let query = query_part.map(parse_query).unwrap_or_default();
    let session_id = segments
        .get(1)
        .cloned()
        .or_else(|| query.get("session").cloned())
        .or_else(|| query.get("session_id").cloned())
        .or_else(|| query.get("id").cloned())?;
    if session_id.trim().is_empty() {
        return None;
    }

    Some(DeepLinkTarget {
        session_id: session_id.trim().to_string(),
        agent_id: query
            .get("agent")
            .or_else(|| query.get("agent_id"))
            .cloned(),
        host: query.get("host").or_else(|| query.get("host_id")).cloned(),
        profile: query.get("profile").cloned(),
    })
}

/// Find the first `iris://` deep link in a list of CLI arguments.
pub fn extract_from_args<I, S>(args: I) -> Option<DeepLinkTarget>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for arg in args {
        if let Some(target) = parse_iris_url(arg.as_ref()) {
            return Some(target);
        }
    }
    None
}

/// The path of this program when it is the real one. Only that one may register anything for the
/// computer: tests and renamed copies would take over the links of the person's own Iris.
#[cfg(windows)]
pub fn iris_program() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let real = exe.file_name()?.to_str()?.eq_ignore_ascii_case("iris.exe");
    real.then_some(exe)
}

/// Best-effort current-user protocol registration on Windows (`HKCU\Software\Classes\iris`)
/// so `iris://` links work even when running a standalone release binary without an installer.
#[cfg(windows)]
pub fn register_windows_protocol_best_effort() {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let Some(exe) = iris_program() else {
        return;
    };
    let exe_str = exe.display().to_string();
    let cmd_value = format!("\"{exe_str}\" \"%1\"");

    std::thread::spawn(move || {
        let run = |args: &[&str]| {
            let _ = Command::new("reg.exe")
                .args(args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        };
        run(&[
            "add",
            r"HKCU\Software\Classes\iris",
            "/ve",
            "/d",
            "URL:Iris Protocol",
            "/f",
        ]);
        run(&[
            "add",
            r"HKCU\Software\Classes\iris",
            "/v",
            "URL Protocol",
            "/d",
            "",
            "/f",
        ]);
        run(&[
            "add",
            r"HKCU\Software\Classes\iris\DefaultIcon",
            "/ve",
            "/d",
            &format!("\"{exe_str}\",0"),
            "/f",
        ]);
        run(&[
            "add",
            r"HKCU\Software\Classes\iris\shell\open\command",
            "/ve",
            "/d",
            &cmd_value,
            "/f",
        ]);
    });
}

#[cfg(not(windows))]
pub fn register_windows_protocol_best_effort() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_path_and_query_session_links() {
        assert_eq!(
            parse_iris_url("iris://session/sess-123"),
            Some(DeepLinkTarget {
                session_id: "sess-123".to_string(),
                agent_id: None,
                host: None,
                profile: None,
            })
        );

        assert_eq!(
            parse_iris_url("iris://session/sess-456?agent=agent-alpha&host=host-local&profile=default"),
            Some(DeepLinkTarget {
                session_id: "sess-456".to_string(),
                agent_id: Some("agent-alpha".to_string()),
                host: Some("host-local".to_string()),
                profile: Some("default".to_string()),
            })
        );

        assert_eq!(
            parse_iris_url("iris://open?session=api_123&profile=worker"),
            Some(DeepLinkTarget {
                session_id: "api_123".to_string(),
                agent_id: None,
                host: None,
                profile: Some("worker".to_string()),
            })
        );

        assert_eq!(parse_iris_url("https://example.com/session/123"), None);
        assert_eq!(parse_iris_url("iris://session/"), None);
    }

    #[test]
    fn extracts_link_from_cli_args() {
        let args = vec!["iris.exe", "--flag", "iris://session/sess-99?host=host-a"];
        let found = extract_from_args(args).expect("deep link found");
        assert_eq!(found.session_id, "sess-99");
        assert_eq!(found.host.as_deref(), Some("host-a"));
    }
}
