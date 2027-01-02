//! Background tasks a gateway restart stops: what is recorded before Iris restarts its gateway,
//! and the text the owning agent is sent afterwards.
//!
//! Hermes ends every background process (`terminal(background=true)`) when its gateway shuts
//! down, including jobs started with `persist_on_release`. Iris cannot keep them alive without
//! changing Hermes, so it records them and asks the agent that started them to start again the
//! ones that are still needed.

use super::StoppedBackgroundTask;
use serde_json::Value;

/// At most this many stopped tasks are recorded and listed per session; the rest are counted.
pub const MAX_BACKGROUND_TASKS_PER_SESSION: usize = 8;
const MAX_STORED_COMMAND_CHARS: usize = 500;
const MAX_STORED_TEXT_CHARS: usize = 400;
const MASK: &str = "***";

/// Words in a variable or option name that mark its value as a secret.
const SECRET_NAME_PARTS: [&str; 11] = [
    "token",
    "secret",
    "password",
    "passwd",
    "pwd",
    "apikey",
    "api_key",
    "api-key",
    "credential",
    "private_key",
    "access_key",
];

/// Options whose following argument is a secret (`--token abc`).
const SECRET_FLAGS: [&str; 10] = [
    "--token",
    "--password",
    "--passwd",
    "--api-key",
    "--apikey",
    "--secret",
    "--auth",
    "--auth-token",
    "--access-token",
    "--client-secret",
];

/// Prefixes of well-known credential formats.
const SECRET_PREFIXES: [&str; 13] = [
    "sk-",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "github_pat_",
    "glpat-",
    "xoxb-",
    "xoxp-",
    "AKIA",
    "hf_",
    "AIza",
    "npm_",
];

fn clip(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut out: String = text.chars().take(limit.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '+' | '/' | '=' | '.')
}

fn name_is_secret(name: &str) -> bool {
    let lowered = name
        .trim_start_matches('-')
        .trim_start_matches("$env:")
        .to_ascii_lowercase();
    if lowered == "auth" || lowered.ends_with("_auth") || lowered.ends_with("-auth") {
        return true;
    }
    SECRET_NAME_PARTS.iter().any(|part| lowered.contains(part))
}

/// A long run of mixed letters and digits with nothing path-like in it.
fn looks_like_opaque_key(core: &str) -> bool {
    core.len() >= 40
        && core.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '+' | '='))
        && core.chars().any(|c| c.is_ascii_uppercase())
        && core.chars().any(|c| c.is_ascii_lowercase())
        && core.chars().any(|c| c.is_ascii_digit())
}

/// Masks a known credential prefix followed by at least 16 token characters, anywhere in `core`.
fn mask_prefixed_secret(core: &str) -> Option<String> {
    for prefix in SECRET_PREFIXES {
        let mut search_from = 0;
        while let Some(found) = core[search_from..].find(prefix) {
            let start = search_from + found;
            let after = start + prefix.len();
            let tail_len = core[after..]
                .chars()
                .take_while(|c| is_token_char(*c))
                .map(char::len_utf8)
                .sum::<usize>();
            let boundary_ok = core[..start]
                .chars()
                .last()
                .map_or(true, |c| !c.is_ascii_alphanumeric());
            if boundary_ok && tail_len >= 16 {
                return Some(format!("{}{}{}", &core[..start], MASK, &core[after + tail_len..]));
            }
            search_from = after;
        }
    }
    None
}

/// Masks the password of `scheme://user:password@host`.
fn mask_url_password(core: &str) -> Option<String> {
    let scheme_end = core.find("://")? + 3;
    let rest = &core[scheme_end..];
    let at = rest.find('@')?;
    let userinfo = &rest[..at];
    if userinfo.contains('/') {
        return None;
    }
    let colon = userinfo.find(':')?;
    if colon + 1 >= userinfo.len() {
        return None;
    }
    Some(format!(
        "{}{}:{}{}",
        &core[..scheme_end],
        &userinfo[..colon],
        MASK,
        &rest[at..]
    ))
}

/// One word of a command line with any secret it holds masked, or `None` when it holds none.
/// `previous` is the word before it, lowercased without quotes.
fn mask_word(core: &str, previous: Option<&str>) -> Option<String> {
    if core.is_empty() || core == MASK {
        return None;
    }
    let scheme = matches!(core.to_ascii_lowercase().as_str(), "bearer" | "basic" | "token");
    if let Some(prev) = previous {
        if prev.ends_with("authorization:") && scheme {
            return None; // `Authorization: Bearer <secret>`: the secret is the next word
        }
        if SECRET_FLAGS.contains(&prev)
            || prev == "bearer"
            || prev == "basic"
            || prev.ends_with("authorization:")
        {
            return Some(MASK.to_string());
        }
    }
    if let Some(eq) = core.find('=') {
        let (name, value) = (&core[..eq], &core[eq + 1..]);
        // Quotes and a statement separator around the value are kept (`KEY="v";`).
        let edge: &[char] = &['"', '\'', '`', ';', ')', ',', '&', '|'];
        let open = &value[..value.len() - value.trim_start_matches(&['"', '\'', '`'][..]).len()];
        let inner = value.trim_start_matches(&['"', '\'', '`'][..]);
        let close = &inner[inner.trim_end_matches(edge).len()..];
        let secret = inner.trim_end_matches(edge);
        if !name.is_empty() && !secret.is_empty() && secret != MASK && name_is_secret(name) {
            return Some(format!("{name}={open}{MASK}{close}"));
        }
    }
    if let Some(masked) = mask_url_password(core) {
        return Some(masked);
    }
    if let Some(masked) = mask_prefixed_secret(core) {
        return Some(masked);
    }
    looks_like_opaque_key(core).then(|| MASK.to_string())
}

/// Masks what looks like a token, key or password in a command line: secret-named variables and
/// options (`API_KEY=…`, `--token=…`, `--password …`), `Bearer …` values, passwords in URLs,
/// well-known key formats and long opaque keys. Whitespace and quoting are kept. Returns the
/// masked text and whether anything was masked. Deliberately cautious: a false match only means
/// the agent is told the exact command was withheld.
pub fn redact_command_secrets(command: &str) -> (String, bool) {
    let mut out = String::with_capacity(command.len());
    let mut changed = false;
    let mut previous: Option<String> = None;
    let mut rest = command;
    while !rest.is_empty() {
        let ws_len: usize = rest
            .chars()
            .take_while(|c| c.is_whitespace())
            .map(char::len_utf8)
            .sum();
        out.push_str(&rest[..ws_len]);
        rest = &rest[ws_len..];
        if rest.is_empty() {
            break;
        }
        let word_len: usize = rest
            .chars()
            .take_while(|c| !c.is_whitespace())
            .map(char::len_utf8)
            .sum();
        let word = &rest[..word_len];
        rest = &rest[word_len..];

        let quotes: &[char] = &['"', '\'', '`'];
        let core_start = word.len() - word.trim_start_matches(quotes).len();
        let trimmed_end = word.trim_end_matches(quotes).len().max(core_start);
        let core = &word[core_start..trimmed_end];
        match mask_word(core, previous.as_deref()) {
            Some(masked) => {
                changed = true;
                out.push_str(&word[..core_start]);
                out.push_str(&masked);
                out.push_str(&word[trimmed_end..]);
            }
            None => out.push_str(word),
        }
        previous = Some(core.to_ascii_lowercase());
    }
    (out, changed)
}

fn text<'a>(raw: &'a Value, key: &str) -> Option<&'a str> {
    raw.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// The session ids that may own a task, as reported by the bridge: the stored session that
/// started it, then the gateway session key.
pub fn owner_candidates(task: &Value) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for key in ["sessionId", "sessionKey"] {
        if let Some(id) = text(task, key) {
            if !ids.iter().any(|existing| existing == id) {
                ids.push(id.to_string());
            }
        }
    }
    ids
}

fn collapse_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// True when `label` looks like an auto-generated label derived from `command` (ignoring repeated
/// whitespace and a trailing clip ellipsis). When `check_all_lines` is true (used for withheld
/// commands), every non-comment line is checked; otherwise only the first non-empty line — the
/// one the bridge builds automatic labels from — is checked so an explicit label matching a later
/// line of an ordinary multi-line command is preserved.
fn label_derived_from_command(label: &str, command: &str, check_all_lines: bool) -> bool {
    let collapsed_label = collapse_ws(label);
    let needle = collapsed_label
        .trim_end_matches(|c| c == '…')
        .trim_end_matches("...")
        .trim_end();
    if needle.is_empty() {
        return true;
    }
    let needle_is_comment = needle.starts_with('#');
    let collapsed_command = collapse_ws(command);
    if !collapsed_command.is_empty()
        && (needle_is_comment || !collapsed_command.starts_with('#'))
        && collapsed_command.starts_with(needle)
    {
        return true;
    }
    let mut lines = command
        .lines()
        .map(collapse_ws)
        .filter(|line| !line.is_empty());
    if check_all_lines {
        lines.any(|normalized| {
            (needle_is_comment || !normalized.starts_with('#')) && normalized.starts_with(needle)
        })
    } else {
        lines.next().is_some_and(|first| {
            (needle_is_comment || !first.starts_with('#')) && first.starts_with(needle)
        })
    }
}

/// True when `label` (with trailing clip ellipsis removed) matches a `#` comment line of
/// `raw_command` (after stripping `#`) that itself contained a secret masked by
/// `redact_command_secrets`. Catches a commented-out command whose secret was cut mid-token by
/// the bridge's 80-character label clip while preserving genuine human comment titles.
fn label_from_secret_comment_line(label: &str, raw_command: &str) -> bool {
    let collapsed_label = collapse_ws(label);
    let needle = collapsed_label
        .trim_end_matches(|c| c == '…')
        .trim_end_matches("...")
        .trim_end();
    if needle.is_empty() {
        return true;
    }
    raw_command.lines().any(|line| {
        let trimmed = line.trim_start();
        if !trimmed.starts_with('#') {
            return false;
        }
        let stripped = collapse_ws(trimmed.trim_start_matches('#'));
        !stripped.is_empty() && stripped.starts_with(needle) && redact_command_secrets(line).1
    })
}

/// One normalized task of `background_tasks::list_running_for_restart` as a journal record, with
/// secrets masked. `None` for a row without an id or a command.
pub fn stopped_task_from_listing(task: &Value) -> Option<StoppedBackgroundTask> {
    let task_id = text(task, "id")?;
    let raw_command = text(task, "command")?;
    let (command, masked) = redact_command_secrets(raw_command);
    let bridge_redacted = task
        .get("commandRedacted")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let command_withheld = masked || bridge_redacted;
    let label = text(task, "label").and_then(|raw_label| {
        // Compare against the command as received before Iris masks it so a label cut mid-secret
        // (e.g., at the bridge's 80-char clip limit) or collapsed across repeated spaces is
        // dropped instead of surviving masking as an unmasked prefix.
        if label_derived_from_command(raw_label, raw_command, command_withheld)
            || (command_withheld && label_from_secret_comment_line(raw_label, raw_command))
        {
            return None;
        }
        let (redacted_label, _) = redact_command_secrets(raw_label);
        if label_derived_from_command(&redacted_label, &command, command_withheld) {
            return None;
        }
        Some(redacted_label)
    });
    Some(StoppedBackgroundTask {
        task_id: clip(task_id, 120),
        command: clip(&command, MAX_STORED_COMMAND_CHARS),
        cwd: text(task, "cwd").map(|c| clip(c, MAX_STORED_TEXT_CHARS)),
        label: label.map(|l| clip(&l, MAX_STORED_TEXT_CHARS)),
        started_at_secs: task
            .get("startedAt")
            .and_then(Value::as_f64)
            .filter(|t| t.is_finite() && *t > 0.0)
            .map(|t| t as u64),
        persist_on_release: task.get("persistOnRelease").and_then(Value::as_bool),
        command_withheld,
    })
}

// ---------------------------------------------------------------------------------------
// Continuation text
// ---------------------------------------------------------------------------------------

fn inline_code(text: &str) -> String {
    let longest_run = text
        .split(|c| c != '`')
        .map(str::len)
        .max()
        .unwrap_or(0);
    let fence = "`".repeat(longest_run + 1);
    if longest_run == 0 {
        format!("`{text}`")
    } else {
        format!("{fence} {text} {fence}")
    }
}

fn describe_age(started_at: Option<u64>, captured_at: u64) -> Option<String> {
    let started = started_at?;
    let secs = captured_at.checked_sub(started)?;
    Some(if secs < 90 {
        "had run for about a minute".to_string()
    } else if secs < 90 * 60 {
        format!("had run for about {} minutes", (secs + 30) / 60)
    } else {
        format!("had run for about {} hours", (secs + 1800) / 3600)
    })
}

fn task_line(index: usize, task: &StoppedBackgroundTask, captured_at: u64) -> String {
    let single_line = !task.command.contains('\n');
    let mut line = format!("{}. ", index + 1);
    if task.command_withheld {
        line.push_str("Exact command withheld because it looked like it contained a secret; with the secret masked it was ");
    }
    if single_line {
        line.push_str(&inline_code(&task.command));
    } else {
        line.push_str("a multi-line command starting ");
        line.push_str(&inline_code(task.command.lines().next().unwrap_or("").trim()));
    }
    if let Some(label) = task.label.as_deref() {
        line.push_str(&format!(" (\"{label}\")"));
    }
    if let Some(cwd) = task.cwd.as_deref() {
        line.push_str(&format!(" in {}", inline_code(cwd)));
    }
    let mut notes: Vec<String> = Vec::new();
    if let Some(age) = describe_age(task.started_at_secs, captured_at) {
        notes.push(age);
    }
    if task.persist_on_release == Some(true) {
        notes.push("started with persist_on_release".to_string());
    }
    if !notes.is_empty() {
        line.push_str(&format!("; {}", notes.join(", ")));
    }
    line
}

/// The list of stopped tasks and what the agent should do about them, or `None` when the
/// session owned none.
pub fn background_tasks_section(
    tasks: &[StoppedBackgroundTask],
    omitted: u32,
    captured_at: u64,
) -> Option<String> {
    if tasks.is_empty() && omitted == 0 {
        return None;
    }
    let mut lines = vec![
        "The restart also stopped these background tasks that this session had started. They were stopped by the gateway restart, not because they failed:".to_string(),
    ];
    lines.extend(
        tasks
            .iter()
            .enumerate()
            .map(|(i, task)| task_line(i, task, captured_at)),
    );
    if omitted > 0 {
        lines.push(format!(
            "{omitted} more {} not listed here.",
            if omitted == 1 { "was" } else { "were" }
        ));
    }
    if tasks.iter().any(|t| t.command_withheld) {
        lines.push("Where a command was withheld, rebuild it from your earlier messages in this conversation rather than from the masked text.".to_string());
    }
    lines.push("Start again any of them that are still needed, such as dev servers or file watchers, in the same folder. Do not repeat one-shot jobs that should not run twice, such as builds, installs, migrations, deployments or test runs that already ran. Check first whether one is already running again before starting it.".to_string());
    Some(lines.join("\n"))
}

/// The message for a session whose turn had already finished: only the stopped tasks.
pub fn idle_background_prompt(
    tasks: &[StoppedBackgroundTask],
    omitted: u32,
    captured_at: u64,
) -> Option<String> {
    let section = background_tasks_section(tasks, omitted, captured_at)?;
    let section = section.replacen("The restart also stopped", "The Hermes gateway was restarted from Iris (for an update or maintenance). The restart stopped", 1);
    Some(format!(
        "{section}\nIf none of them is needed any more, reply with one short sentence and do nothing else."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn task(command: &str) -> StoppedBackgroundTask {
        StoppedBackgroundTask {
            task_id: "proc_aaaaaaaaaaaa".into(),
            command: command.into(),
            cwd: Some("/workspace/demo-app".into()),
            label: None,
            started_at_secs: Some(1_000),
            persist_on_release: None,
            command_withheld: false,
        }
    }

    #[test]
    fn redaction_masks_secret_shapes_and_keeps_ordinary_commands() {
        let cases = [
            ("API_KEY=abc123 node server.js", "API_KEY=*** node server.js"),
            ("deploy --token=abc123", "deploy --token=***"),
            ("deploy --password hunter2 --verbose", "deploy --password *** --verbose"),
            (
                "curl -H \"Authorization: Bearer abc.def\" https://example.test",
                "curl -H \"Authorization: Bearer ***\" https://example.test",
            ),
            (
                "git clone https://alex:s3cret@example.test/repo.git",
                "git clone https://alex:***@example.test/repo.git",
            ),
            (
                "run --key sk-abcdefghijklmnopqrstuvwx",
                "run --key ***",
            ),
            (
                "export TOKEN='ghp_abcdefghijklmnopqrstuvwxyz0123' && go",
                "export TOKEN='***' && go",
            ),
            ("$env:OPENAI_API_KEY=\"x1\"; py app.py", "$env:OPENAI_API_KEY=\"***\"; py app.py"),
        ];
        for (input, expected) in cases {
            let (out, changed) = redact_command_secrets(input);
            assert!(changed, "{input} should be masked");
            assert_eq!(out, expected, "{input}");
        }
        for ordinary in [
            "pnpm run dev --port 5173",
            "python -m http.server 8000",
            "git checkout 3f2a9c1d4e5b6a7f8091a2b3c4d5e6f708192a3b",
            "cargo watch -x 'test --lib'",
            "NODE_ENV=development npm start",
            "ls /workspace/demo-app/keys",
        ] {
            let (out, changed) = redact_command_secrets(ordinary);
            assert!(!changed, "{ordinary} must not be masked");
            assert_eq!(out, ordinary);
        }
    }

    #[test]
    fn redaction_keeps_whitespace_and_handles_multiline_text() {
        let (out, changed) =
            redact_command_secrets("# start api\nSECRET_TOKEN=xyz  uvicorn app:app\n");
        assert!(changed);
        assert_eq!(out, "# start api\nSECRET_TOKEN=***  uvicorn app:app\n");
    }

    #[test]
    fn listing_row_becomes_a_masked_record() {
        let row = json!({
            "id": "proc_aaaaaaaaaaaa",
            "command": "API_TOKEN=abc python -m http.server 8000",
            "label": "API_TOKEN=abc python -m http.server 8000",
            "cwd": "/workspace/demo-app",
            "startedAt": 1000.7,
            "persistOnRelease": true,
            "commandRedacted": false,
            "env": { "API_TOKEN": "abc" },
        });
        let rec = stopped_task_from_listing(&row).expect("record");
        assert_eq!(rec.command, "API_TOKEN=*** python -m http.server 8000");
        assert!(rec.command_withheld);
        assert_eq!(rec.label, None, "a label equal to the command is not repeated");
        assert_eq!(rec.started_at_secs, Some(1000));
        assert_eq!(rec.persist_on_release, Some(true));
        let stored = serde_json::to_string(&rec).unwrap();
        assert!(!stored.contains("abc"), "no secret or environment is stored: {stored}");

        // The bridge already masked it: the record says so even when Iris finds nothing more.
        let bridge_masked = json!({ "id": "p2", "command": "deploy ***", "commandRedacted": true });
        let rec = stopped_task_from_listing(&bridge_masked).unwrap();
        assert!(rec.command_withheld);
        assert_eq!(rec.persist_on_release, None, "absent from an older bridge");

        assert!(stopped_task_from_listing(&json!({ "id": "p3" })).is_none());
        assert!(stopped_task_from_listing(&json!({ "command": "x" })).is_none());
    }

    #[test]
    fn withheld_label_cut_mid_key_by_80_char_bridge_limit_is_dropped() {
        let opaque = "Aa1".repeat(16);
        assert_eq!(opaque.len(), 48);
        let raw_command = format!("./agent-sync --workspace demo --key {opaque}");
        // Mirrors background_processes._clip_label (79 chars + '…').
        let cut_prefix: String = raw_command.chars().take(79).collect();
        let bridge_label = format!("{cut_prefix}…");
        assert_eq!(bridge_label.chars().count(), 80);

        let row = json!({
            "id": "proc_cutkey",
            "command": raw_command,
            "label": bridge_label,
            "commandRedacted": false,
        });
        let rec = stopped_task_from_listing(&row).expect("record");
        assert!(rec.command_withheld);
        assert_eq!(rec.command, "./agent-sync --workspace demo --key ***");
        assert_eq!(rec.label, None, "auto-label cut mid-key must be dropped");
        let stored = serde_json::to_string(&rec).unwrap();
        assert!(
            !stored.contains(&opaque[..12]),
            "no unmasked key prefix may survive in the record: {stored}"
        );
    }

    #[test]
    fn withheld_multiline_command_with_repeated_spaces_drops_derived_label_and_keeps_titles() {
        // Multi-line command with repeated spaces on line 1 where bridge collapsed spaces.
        let multi_raw = json!({
            "id": "proc_multi_ws",
            "command": "SECRET_TOKEN=xyz  uvicorn app:app\n--reload --port 8000",
            "label": "SECRET_TOKEN=xyz uvicorn app:app",
            "commandRedacted": false,
        });
        let rec = stopped_task_from_listing(&multi_raw).expect("record");
        assert!(rec.command_withheld);
        assert_eq!(rec.label, None, "collapsed first-line label must be dropped");
        assert!(!serde_json::to_string(&rec).unwrap().contains("xyz"));

        // Already-redacted multi-line command with repeated spaces.
        let multi_masked = json!({
            "id": "proc_multi_masked",
            "command": "SECRET_TOKEN=***  uvicorn app:app\n--reload",
            "label": "SECRET_TOKEN=*** uvicorn app:app",
            "commandRedacted": true,
        });
        let rec = stopped_task_from_listing(&multi_masked).expect("record");
        assert!(rec.command_withheld);
        assert_eq!(rec.label, None, "masked first-line label with collapsed spaces must be dropped");

        // Leading human `#` comment title is preserved (and still redacted).
        let comment_titled = json!({
            "id": "proc_comment_title",
            "command": "# Staging deploy watcher\nSECRET_TOKEN=xyz  ./deploy.sh",
            "label": "Staging deploy watcher",
            "commandRedacted": false,
        });
        let rec = stopped_task_from_listing(&comment_titled).expect("record");
        assert!(rec.command_withheld);
        assert_eq!(rec.label.as_deref(), Some("Staging deploy watcher"));

        // Explicit human label on a withheld command is preserved, with secrets masked.
        let explicit = json!({
            "id": "proc_explicit",
            "command": "API_KEY=topsecret ./worker.sh",
            "label": "Sync worker token=topsecret",
            "commandRedacted": false,
        });
        let rec = stopped_task_from_listing(&explicit).expect("record");
        assert!(rec.command_withheld);
        assert_eq!(rec.label.as_deref(), Some("Sync worker token=***"));
        assert!(!serde_json::to_string(&rec).unwrap().contains("topsecret"));
    }

    #[test]
    fn withheld_label_cut_mid_key_inside_leading_comment_is_dropped() {
        let opaque = "Aa1".repeat(16);
        assert_eq!(opaque.len(), 48);
        let comment_body = format!("./agent-sync --workspace demo --key {opaque}");
        let raw_command = format!("# {comment_body}\nnpm run watch");
        // Mirrors background_processes._label stripping `#` and clipping to 79 chars + '…'.
        let cut_prefix: String = comment_body.chars().take(79).collect();
        let bridge_label = format!("{cut_prefix}…");
        assert_eq!(bridge_label.chars().count(), 80);

        let row = json!({
            "id": "proc_comment_cutkey",
            "command": raw_command,
            "label": bridge_label,
            "commandRedacted": false,
        });
        let rec = stopped_task_from_listing(&row).expect("record");
        assert!(rec.command_withheld);
        assert_eq!(rec.label, None, "comment-derived label cut mid-key must be dropped");
        let stored = serde_json::to_string(&rec).unwrap();
        assert!(
            !stored.contains(&opaque[..12]),
            "no unmasked key prefix from a comment line may survive: {stored}"
        );
    }

    #[test]
    fn explicit_label_matching_later_line_of_ordinary_command_is_kept() {
        let row = json!({
            "id": "proc_multiline_explicit",
            "command": "cd /workspace/demo-app\nnpm run dev",
            "label": "npm run dev",
            "commandRedacted": false,
        });
        let rec = stopped_task_from_listing(&row).expect("record");
        assert!(!rec.command_withheld);
        assert_eq!(
            rec.label.as_deref(),
            Some("npm run dev"),
            "explicit label matching a later line of a non-withheld command must be kept"
        );

        let first_line_auto = json!({
            "id": "proc_multiline_first",
            "command": "cd /workspace/demo-app\nnpm run dev",
            "label": "cd /workspace/demo-app",
            "commandRedacted": false,
        });
        let rec = stopped_task_from_listing(&first_line_auto).expect("record");
        assert!(!rec.command_withheld);
        assert_eq!(
            rec.label, None,
            "automatic label duplicating the first line is still omitted"
        );
    }

    #[test]
    fn owner_candidates_prefer_the_stored_session_then_the_key() {
        let row = json!({ "sessionId": "sess-a", "sessionKey": "sess-b" });
        assert_eq!(owner_candidates(&row), vec!["sess-a", "sess-b"]);
        let same = json!({ "sessionId": "sess-a", "sessionKey": "sess-a" });
        assert_eq!(owner_candidates(&same), vec!["sess-a"]);
        assert!(owner_candidates(&json!({ "sessionId": null })).is_empty());
    }

    #[test]
    fn section_lists_tasks_and_tells_the_agent_what_to_do() {
        let mut withheld = task("deploy --token ***");
        withheld.command_withheld = true;
        withheld.persist_on_release = Some(true);
        let mut multi = task("# watcher\nnpm run watch");
        multi.label = Some("watcher".into());
        let text = background_tasks_section(
            &[task("python -m http.server 8000"), withheld, multi],
            2,
            1_000 + 12 * 60,
        )
        .expect("section");
        assert!(text.contains("stopped by the gateway restart, not because they failed"));
        assert!(text.contains("1. `python -m http.server 8000` in `/workspace/demo-app`; had run for about 12 minutes"));
        assert!(text.contains("2. Exact command withheld"));
        assert!(text.contains("started with persist_on_release"));
        assert!(text.contains("3. a multi-line command starting `# watcher` (\"watcher\")"));
        assert!(text.contains("2 more were not listed here."));
        assert!(text.contains("rebuild it from your earlier messages"));
        assert!(text.contains("Start again any of them that are still needed"));
        assert!(text.contains("Do not repeat one-shot jobs"));
        assert!(background_tasks_section(&[], 0, 0).is_none());
    }

    #[test]
    fn idle_prompt_explains_the_restart_on_its_own() {
        let text = idle_background_prompt(&[task("npm run dev")], 0, 1_000).unwrap();
        assert!(text.starts_with("The Hermes gateway was restarted from Iris"));
        assert!(text.contains("`npm run dev`"));
        assert!(text.ends_with("reply with one short sentence and do nothing else."));
        assert!(idle_background_prompt(&[], 0, 0).is_none());
    }

    #[test]
    fn inline_code_survives_backticks() {
        assert_eq!(inline_code("echo `date`"), "`` echo `date` ``");
        assert_eq!(inline_code("ls"), "`ls`");
    }
}
