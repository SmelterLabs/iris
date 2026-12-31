//! Lightweight rotating log file, startup error reporting, and secret-free diagnostics export.

use crate::config::{ConfigError, HostTransportMode, IrisConfig};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const LOG_FILE_NAME: &str = "iris.log";
const ROTATED_LOG_FILE_NAME: &str = "iris.log.1";
const MAX_LOG_BYTES: u64 = 512 * 1024;
const MAX_DIAGNOSTIC_LOG_LINES: usize = 40;

/// Path to the rotating log file stored alongside `config.json`.
pub fn log_path_beside(config_path: &Path) -> PathBuf {
    match config_path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.join(LOG_FILE_NAME),
        _ => PathBuf::from(LOG_FILE_NAME),
    }
}

fn rotated_log_path_beside(config_path: &Path) -> PathBuf {
    match config_path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.join(ROTATED_LOG_FILE_NAME),
        _ => PathBuf::from(ROTATED_LOG_FILE_NAME),
    }
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn sanitize_line(message: &str) -> String {
    message
        .replace(['\r', '\n'], " ")
        .trim()
        .chars()
        .take(1000)
        .collect()
}

/// Append one timestamped line to `iris.log` beside `config_path`, rotating once past 512 KiB.
/// Best-effort: never panics or interrupts callers.
pub fn append_log(config_path: &Path, level: &str, message: &str) {
    let path = log_path_beside(config_path);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            let _ = fs::create_dir_all(parent);
        }
    }
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() >= MAX_LOG_BYTES {
            let backup = rotated_log_path_beside(config_path);
            let _ = fs::remove_file(&backup);
            let _ = fs::rename(&path, &backup);
        }
    }
    let clean = sanitize_line(message);
    if clean.is_empty() {
        return;
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{}] [{}] {}", now_epoch_secs(), level, clean);
    }
}

/// Return up to `max_lines` most recent non-empty lines from `iris.log`.
pub fn read_recent_log(config_path: &Path, max_lines: usize) -> Vec<String> {
    if max_lines == 0 {
        return Vec::new();
    }
    let path = log_path_beside(config_path);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let lines: Vec<String> = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].to_vec()
}

/// Secret- and path-free startup failure line written to `iris.log`.
/// Deliberately omits the full filesystem path and any config values serde might quote.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub fn format_startup_log_entry(err: &ConfigError) -> String {
    match err {
        ConfigError::NoConfigDir => {
            "Startup failed: unable to determine platform config directory".to_string()
        }
        ConfigError::Read { source, .. } => {
            format!("Startup failed: config.json read error ({:?})", source.kind())
        }
        ConfigError::Parse { source, .. } => format!(
            "Startup failed: config.json JSON parse error at line {} column {} ({:?})",
            source.line(),
            source.column(),
            source.classify()
        ),
        ConfigError::Write { source, .. } => {
            format!("Startup failed: config.json write error ({:?})", source.kind())
        }
    }
}

/// Human-readable message shown locally when Iris cannot load its configuration file at startup.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub fn format_startup_config_error(config_path: Option<&Path>, err: &ConfigError) -> String {
    let path_note = config_path
        .map(|p| format!("Configuration file: {}\n", p.display()))
        .unwrap_or_default();
    let recovery = match err {
        ConfigError::Parse { .. } => "Fix the JSON syntax in config.json (or rename it to let Iris create a fresh configuration), then reopen Iris.",
        ConfigError::Read { .. } => "Check that config.json is readable by your account (or rename it to let Iris create a fresh configuration), then reopen Iris.",
        ConfigError::Write { .. } => "Check folder permissions and available disk space for the configuration folder, then reopen Iris.",
        ConfigError::NoConfigDir => "Iris could not locate your system configuration folder. Check your OS profile environment variables, then reopen Iris.",
    };
    format!(
        "Iris could not load its configuration file and cannot start.\n\n{path_note}Error: {err}\n\n{recovery}"
    )
}

/// Surface a fatal startup error visibly on desktop platforms (instead of exiting silently
/// in a windowless Windows release build) and write it to stderr.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub fn show_startup_error_dialog(title: &str, message: &str) {
    eprintln!("{title}: {message}");
    #[cfg(all(feature = "desktop", windows))]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

        let wide_title: Vec<u16> = OsStr::new(title)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let wide_msg: Vec<u16> = OsStr::new(message)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: Both pointers refer to null-terminated UTF-16 buffers that outlive the call.
        unsafe {
            let _ = MessageBoxW(
                None,
                PCWSTR(wide_msg.as_ptr()),
                PCWSTR(wide_title.as_ptr()),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

fn replace_path_variants(text: &mut String, path: &Path) {
    let raw = path.display().to_string();
    if !raw.is_empty() {
        *text = text.replace(&raw, "<redacted-path>");
        let slash = raw.replace('\\', "/");
        if slash != raw {
            *text = text.replace(&slash, "<redacted-path>");
        }
    }
}

fn looks_like_url(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("ws://")
        || lower.starts_with("wss://")
}

fn looks_like_windows_path(token: &str) -> bool {
    let bytes = token.as_bytes();
    (bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/'))
        || token.starts_with("\\\\")
}

fn looks_like_unix_path(token: &str) -> bool {
    if !token.starts_with('/') || token.len() < 4 {
        return false;
    }
    let rest = &token[1..];
    let Some((first, tail)) = rest.split_once('/') else {
        return false;
    };
    !first.is_empty()
        && first.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
        && !tail.is_empty()
}

fn looks_like_secret_assignment(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    for prefix in ["token=", "password=", "secret=", "api_key=", "apikey=", "key="] {
        if lower.starts_with(prefix) && token.len() > prefix.len() {
            return true;
        }
    }
    false
}

fn strip_token_wrappers(token: &str) -> (&str, &str, &str) {
    let lead_len = token
        .bytes()
        .take_while(|b| matches!(b, b'(' | b'[' | b'{' | b'"' | b'\'' | b'`'))
        .count();
    let tail_len = token[lead_len..]
        .bytes()
        .rev()
        .take_while(|b| {
            matches!(b, b')' | b']' | b'}' | b'"' | b'\'' | b'`' | b',' | b';' | b':')
        })
        .count();
    let end = token.len().saturating_sub(tail_len);
    (&token[..lead_len], &token[lead_len..end], &token[end..])
}

/// Scrub URLs, filesystem paths, secrets, configured host names, and quoted config values from
/// a log line before copying it into a bug-report diagnostics block.
fn redact_diagnostic_line(line: &str, config_path: &Path, cfg: &IrisConfig) -> String {
    let mut scrubbed = line.to_string();
    replace_path_variants(&mut scrubbed, config_path);
    if let Some(parent) = config_path.parent() {
        if !parent.as_os_str().is_empty() {
            replace_path_variants(&mut scrubbed, parent);
        }
    }
    for host in &cfg.hosts {
        if !host.base_url.is_empty() {
            scrubbed = scrubbed.replace(&host.base_url, "<redacted-url>");
        }
        if !host.secret_ref.is_empty() {
            scrubbed = scrubbed.replace(&host.secret_ref, "<redacted-secret>");
        }
        if let Some(ref home) = host.hermes_home {
            if !home.is_empty() {
                replace_path_variants(&mut scrubbed, Path::new(home));
            }
        }
        if host.name.trim().len() >= 3 {
            scrubbed = scrubbed.replace(host.name.trim(), "<redacted-host>");
        }
    }

    // Scrub any double-quoted literal values on lines that contain serde/config errors.
    if scrubbed.contains("invalid type:")
        || scrubbed.contains("invalid value:")
        || scrubbed.contains("unknown variant")
        || scrubbed.contains("failed parsing config file")
    {
        let mut masked = String::with_capacity(scrubbed.len());
        let mut in_quotes = false;
        let mut escaped = false;
        for ch in scrubbed.chars() {
            if in_quotes {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    in_quotes = false;
                    masked.push_str("<redacted-value>\"");
                }
            } else if ch == '"' {
                in_quotes = true;
                masked.push('"');
            } else {
                masked.push(ch);
            }
        }
        if in_quotes {
            masked.push_str("<redacted-value>\"");
        }
        scrubbed = masked;
    }

    let mut out = Vec::new();
    let mut expect_bearer_token = false;
    for raw_token in scrubbed.split_whitespace() {
        if expect_bearer_token {
            out.push("<redacted-secret>".to_string());
            expect_bearer_token = false;
            continue;
        }
        let (lead, core, tail) = strip_token_wrappers(raw_token);
        if core.eq_ignore_ascii_case("bearer") {
            out.push(raw_token.to_string());
            expect_bearer_token = true;
            continue;
        }
        let replaced = if looks_like_url(core) {
            Some("<redacted-url>")
        } else if looks_like_windows_path(core) || looks_like_unix_path(core) {
            Some("<redacted-path>")
        } else if looks_like_secret_assignment(core) {
            Some("<redacted-secret>")
        } else {
            None
        };
        match replaced {
            Some(tag) => out.push(format!("{lead}{tag}{tail}")),
            None => out.push(raw_token.to_string()),
        }
    }
    out.join(" ")
}

/// Build a plain-text, secret-free diagnostics block safe to paste into a bug report.
/// Deliberately omits gateway URLs, tokens, hostnames, usernames, and local filesystem paths.
pub fn build_diagnostics_summary(
    app_version: &str,
    build_sha: &str,
    build_date: &str,
    cfg: &IrisConfig,
    config_path: &Path,
) -> String {
    let local_native = cfg
        .hosts
        .iter()
        .filter(|h| {
            crate::deploy::is_local_base_url(&h.base_url)
                && h.transport_mode() == HostTransportMode::Native
        })
        .count();
    let local_http = cfg
        .hosts
        .iter()
        .filter(|h| {
            crate::deploy::is_local_base_url(&h.base_url)
                && h.transport_mode() == HostTransportMode::LegacyHttpApi
        })
        .count();
    let remote_hosts = cfg
        .hosts
        .iter()
        .filter(|h| !crate::deploy::is_local_base_url(&h.base_url))
        .count();
    let channel = if cfg.ui.update_channel.trim().is_empty() {
        "stable"
    } else {
        cfg.ui.update_channel.trim()
    };

    let mut out = String::new();
    out.push_str(&format!("Iris: v{app_version} ({build_sha}, {build_date})\n"));
    out.push_str(&format!("Platform: {} / {}\n", std::env::consts::OS, std::env::consts::ARCH));
    out.push_str(&format!("Update channel: {channel}\n"));
    out.push_str(&format!(
        "Hosts: {} total ({local_native} local native, {local_http} local HTTP, {remote_hosts} remote)\n",
        cfg.hosts.len()
    ));
    out.push_str(&format!("Agents: {}\n", cfg.agents.len()));
    out.push_str(&format!("Projects: {}\n", cfg.projects.len()));
    out.push_str(&format!("Sandboxes: {}\n", cfg.sandboxes.len()));
    out.push_str(&format!("Web & mobile access enabled: {}\n", cfg.web_access.enabled));

    let recent = read_recent_log(config_path, MAX_DIAGNOSTIC_LOG_LINES);
    if recent.is_empty() {
        out.push_str("Recent log entries: none\n");
    } else {
        out.push_str("Recent log entries:\n");
        for line in recent {
            out.push_str("  ");
            out.push_str(&redact_diagnostic_line(&line, config_path, cfg));
            out.push('\n');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{HostConfig, SessionConnection};

    #[test]
    fn appends_reads_and_rotates_log_file() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        append_log(&cfg_path, "INFO", "startup ok\nnext line");
        let lines = read_recent_log(&cfg_path, 10);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains("[INFO] startup ok next line"));

        // Exceed rotation cap and verify old content rolls to iris.log.1.
        fs::write(log_path_beside(&cfg_path), vec![b'x'; MAX_LOG_BYTES as usize]).unwrap();
        append_log(&cfg_path, "WARN", "after rotation");
        assert!(rotated_log_path_beside(&cfg_path).exists());
        let fresh = read_recent_log(&cfg_path, 10);
        assert_eq!(fresh.len(), 1);
        assert!(fresh[0].contains("[WARN] after rotation"));
    }

    #[test]
    fn startup_log_entry_omits_paths_and_serde_values() {
        let bad: Result<IrisConfig, _> =
            serde_json::from_str(r#"{"webAccess":{"port":"https://secret.example.invalid:9999"}}"#);
        let err = ConfigError::Parse {
            path: PathBuf::from(r"C:\Users\alex\AppData\Roaming\Iris\config.json"),
            source: bad.unwrap_err(),
        };
        let line = format_startup_log_entry(&err);
        assert!(line.contains("config.json JSON parse error at line 1"));
        assert!(!line.contains("alex"));
        assert!(!line.contains("AppData"));
        assert!(!line.contains("secret.example.invalid"));
    }

    #[test]
    fn diagnostics_summary_omits_urls_paths_secrets_and_host_names_even_from_log_lines() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("secret-user-dir").join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.hosts.push(HostConfig {
            id: "host-remote".to_string(),
            name: "Private Lab Box".to_string(),
            base_url: "https://private.example.invalid:8642".to_string(),
            secret_ref: "iris:host:remote".to_string(),
            hermes_home: Some("/home/alex/.hermes".to_string()),
            gateway_restart_command: Some("systemctl restart hermes".to_string()),
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Auto,
        });

        // Write both a structured startup error and legacy/dirty lines containing sensitive details.
        let parse_err: Result<IrisConfig, _> =
            serde_json::from_str(r#"{"webAccess":{"port":"https://leaked-val.invalid"}}"#);
        let cfg_err = ConfigError::Parse {
            path: cfg_path.clone(),
            source: parse_err.unwrap_err(),
        };
        append_log(&cfg_path, "ERROR", &format_startup_log_entry(&cfg_err));
        append_log(
            &cfg_path,
            "ERROR",
            &format!(
                "Startup failed: failed parsing config file {}: invalid type: string \"https://typed-wrong.invalid\", expected u16 (host Private Lab Box, token Bearer sk-top-secret-99, home /home/alex/.hermes, win C:\\Users\\alex\\config.json)",
                cfg_path.display()
            ),
        );

        let text = build_diagnostics_summary("0.7.0", "abc1234", "2026-12-31", &cfg, &cfg_path);
        assert!(text.contains("Iris: v0.7.0 (abc1234, 2026-12-31)"));
        assert!(text.contains("2 total (1 local native, 0 local HTTP, 1 remote)"));
        assert!(text.contains("Recent log entries:"));
        assert!(text.contains("config.json JSON parse error"));
        assert!(!text.contains("private.example.invalid"));
        assert!(!text.contains("leaked-val.invalid"));
        assert!(!text.contains("typed-wrong.invalid"));
        assert!(!text.contains("Private Lab Box"));
        assert!(!text.contains("secret-user-dir"));
        assert!(!text.contains("/home/alex"));
        assert!(!text.contains("Users\\alex"));
        assert!(!text.contains("sk-top-secret-99"));
        assert!(!text.contains("iris:host:remote"));
    }

    #[test]
    fn formats_startup_config_error_per_error_kind() {
        let bad_json: Result<IrisConfig, _> = serde_json::from_str("{");
        let parse = ConfigError::Parse {
            path: PathBuf::from("/workspace/iris/config.json"),
            source: bad_json.unwrap_err(),
        };
        let parse_msg = format_startup_config_error(Some(Path::new("/workspace/iris/config.json")), &parse);
        assert!(parse_msg.contains("Fix the JSON syntax"));
        assert!(parse_msg.contains("/workspace/iris/config.json"));

        let read = ConfigError::Read {
            path: PathBuf::from("/workspace/iris/config.json"),
            source: std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied"),
        };
        let read_msg = format_startup_config_error(Some(Path::new("/workspace/iris/config.json")), &read);
        assert!(read_msg.contains("readable by your account"));
        assert!(!read_msg.contains("Fix the JSON syntax"));

        let write = ConfigError::Write {
            path: PathBuf::from("/workspace/iris/config.json"),
            source: std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied"),
        };
        let write_msg = format_startup_config_error(Some(Path::new("/workspace/iris/config.json")), &write);
        assert!(write_msg.contains("folder permissions"));

        let no_dir = ConfigError::NoConfigDir;
        let no_dir_msg = format_startup_config_error(None, &no_dir);
        assert!(no_dir_msg.contains("system configuration folder"));
        assert!(!no_dir_msg.contains("Fix the JSON syntax"));
    }
}
