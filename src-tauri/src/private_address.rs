//! A private https address for Web and mobile access.
//!
//! A phone installs a web app, and keeps a `Secure` cookie, only on an `https` address.
//! This module asks a private-network tool already on the computer to give the embedded
//! server one that only the person's own devices can open. It never asks for a public one.
//!
//! The interface is `detect`, `set_up`, `remove` and `move_port`, each answering with a
//! `PrivateAddress`. Everything about the one provider there is today, Tailscale, is inside
//! this file: which commands are run and how their output is read. The tool is run through
//! a `Run` function, so tests hand in a fake and never start the real tool. A tool that is
//! missing, signed out, refuses or answers in a way this file does not understand is a
//! state with words for the person, never an error to guess at.

use serde::Serialize;
use serde_json::Value;
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The provider's name, for labels.
pub const PROVIDER: &str = "Tailscale";
/// Where a person turns on https addresses for their account.
pub const PROVIDER_SETTINGS_URL: &str = "https://login.tailscale.com/admin/dns";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum PrivateAddress {
    /// The tool is not installed on this computer.
    Missing,
    /// Installed, but not signed in or not connected.
    SignedOut,
    /// Signed in, but the account does not hand out https addresses yet.
    NotPermitted,
    /// Everything is in place: one request sets the address up.
    Available,
    /// Set up, and pointing at this server.
    Ready { address: String },
    /// The tool lets only an administrator of this computer change what it shares, and
    /// Iris does not run as one. `command` is what the person runs once, as administrator.
    NeedsAdmin { command: String },
    /// The tool is there but did not answer in a way Iris understands. `detail` is shown
    /// as it is, beside the written guide.
    Unreadable { detail: String },
}

/// What one run of the tool gave back.
pub struct Ran {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Runs the tool with these arguments. `None` when the tool is not on this computer.
pub type Run<'a> = &'a dyn Fn(&[&str]) -> Option<Ran>;

/// What the tool said in one line, for showing to the person.
fn said(ran: &Ran) -> String {
    let text = if ran.stderr.trim().is_empty() { &ran.stdout } else { &ran.stderr };
    let line = text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("no answer");
    line.chars().take(200).collect()
}

/// What is known once the tool has answered both questions.
struct Survey {
    /// This computer's name on the private network.
    host: String,
    /// Every https port the tool already serves something on.
    taken: Vec<u16>,
    /// The https port that serves this server, when one does.
    ours: Option<u16>,
    /// Whether this server is all that is served there.
    alone: bool,
}

impl Survey {
    fn address(&self, https_port: u16) -> String {
        match https_port {
            443 => format!("https://{}", self.host),
            port => format!("https://{}:{port}", self.host),
        }
    }
}

/// Ask the tool who this computer is and what it serves. Any state other than "ready to be
/// asked" comes back as the `PrivateAddress` to show.
fn survey(run: Run, port: u16) -> Result<Survey, PrivateAddress> {
    let unreadable = |detail: String| PrivateAddress::Unreadable { detail };

    let status = run(&["status", "--json"]).ok_or(PrivateAddress::Missing)?;
    let parsed: Value = serde_json::from_str(&status.stdout).map_err(|_| unreadable(said(&status)))?;
    let state = parsed["BackendState"]
        .as_str()
        .ok_or_else(|| unreadable("its status has no BackendState".to_string()))?;
    if state != "Running" {
        return Err(PrivateAddress::SignedOut);
    }
    let host = parsed["Self"]["DNSName"]
        .as_str()
        .map(|name| name.trim_end_matches('.').to_string())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| unreadable("its status has no name for this computer".to_string()))?;
    // The names the account can get an https certificate for. Empty until the person
    // turns https addresses on for the account.
    let certified = parsed["CertDomains"]
        .as_array()
        .is_some_and(|names| names.iter().any(|name| name.as_str() == Some(host.as_str())));
    if !certified {
        return Err(PrivateAddress::NotPermitted);
    }

    let serving = run(&["serve", "status", "--json"]).ok_or(PrivateAddress::Missing)?;
    let config: Value = match serving.stdout.trim() {
        "" if serving.ok => Value::Null,
        text => serde_json::from_str(text).map_err(|_| unreadable(said(&serving)))?,
    };
    let taken: Vec<u16> = config["TCP"]
        .as_object()
        .map(|ports| ports.keys().filter_map(|port| port.parse().ok()).collect())
        .unwrap_or_default();
    let targets = [format!("http://127.0.0.1:{port}"), format!("http://localhost:{port}")];
    let ours = config["Web"].as_object().and_then(|sites| {
        sites.iter().find_map(|(site, web)| {
            let https_port = site.strip_prefix(&host)?.strip_prefix(':')?.parse().ok()?;
            let target = web["Handlers"]["/"]["Proxy"].as_str()?;
            let alone = web["Handlers"].as_object().is_some_and(|handlers| handlers.len() == 1);
            targets.iter().any(|ours| ours == target).then_some((https_port, alone))
        })
    });
    Ok(Survey { host, taken, ours: ours.map(|(port, _)| port), alone: ours.is_some_and(|(_, alone)| alone) })
}

/// Whether the tool refused because the person running Iris may not change what it shares:
/// on Windows once anything is shared as a file ("must be a Windows local admin"), elsewhere
/// until the person is made the tool's operator ("Access denied ... use 'sudo ...'").
fn wants_admin(answer: &str) -> bool {
    let answer = answer.to_lowercase();
    ["admin", "access denied", "sudo", "permission denied"].iter().any(|sign| answer.contains(sign))
}

/// The tool's command line for `arguments`, as an administrator types it.
fn as_admin(arguments: &str) -> String {
    let sudo = if cfg!(windows) { "" } else { "sudo " };
    format!("{sudo}tailscale {arguments}")
}

/// What this computer has, for the server on `port`. Changes nothing.
pub fn detect(run: Run, port: u16) -> PrivateAddress {
    match survey(run, port) {
        Ok(found) => match found.ours {
            Some(https_port) => PrivateAddress::Ready { address: found.address(https_port) },
            None => PrivateAddress::Available,
        },
        Err(state) => state,
    }
}

/// Give the server on `port` a private https address. Does nothing when it has one. The
/// address is served on https port 443 when that is free, and otherwise on the server's
/// own port number, so nothing the tool already serves is replaced.
pub fn set_up(run: Run, port: u16) -> Result<PrivateAddress, String> {
    let found = match survey(run, port) {
        Ok(found) => found,
        Err(state) => return Ok(state),
    };
    if let Some(https_port) = found.ours {
        return Ok(PrivateAddress::Ready { address: found.address(https_port) });
    }
    let https_port = [443, port]
        .into_iter()
        .find(|candidate| !found.taken.contains(candidate))
        .ok_or_else(|| {
            format!(
                "{PROVIDER} already shares something else on ports 443 and {port} of this computer. \
                 Change the port number below, then try again."
            )
        })?;
    let asked = run(&["serve", "--bg", &format!("--https={https_port}"), &format!("http://127.0.0.1:{port}")])
        .ok_or_else(|| format!("{PROVIDER} is no longer on this computer."))?;
    if !asked.ok {
        let answer = said(&asked);
        if wants_admin(&answer) {
            return Ok(PrivateAddress::NeedsAdmin {
                command: as_admin(&format!("serve --bg --https={https_port} http://127.0.0.1:{port}")),
            });
        }
        return Err(format!(
            "{PROVIDER} did not set up the address. It answered: \u{201c}{answer}\u{201d}. \
             You can set it up yourself with the guide."
        ));
    }
    match detect(run, port) {
        ready @ PrivateAddress::Ready { .. } => Ok(ready),
        _ => Err(format!(
            "{PROVIDER} accepted the request, but the address did not appear. Choose Check again \
             in a moment, or set it up yourself with the guide."
        )),
    }
}

/// Take the private address of the server on `port` away again. Removes only the entry
/// that points at this server; does nothing when there is none.
pub fn remove(run: Run, port: u16) -> Result<PrivateAddress, String> {
    let found = match survey(run, port) {
        Ok(found) => found,
        Err(state) => return Ok(state),
    };
    let Some(https_port) = found.ours else {
        return Ok(PrivateAddress::Available);
    };
    let asked = run(&["serve", &format!("--https={https_port}"), "off"])
        .ok_or_else(|| format!("{PROVIDER} is no longer on this computer."))?;
    if !asked.ok {
        let answer = said(&asked);
        if wants_admin(&answer) {
            return Err(format!(
                "{PROVIDER} lets only an administrator of this computer change what it shares. To \
                 remove the address, run this in a terminal opened as administrator, then choose \
                 Check again: {}",
                as_admin(&format!("serve --https={https_port} off"))
            ));
        }
        return Err(format!("{PROVIDER} did not remove the address. It answered: \u{201c}{answer}\u{201d}."));
    }
    Ok(detect(run, port))
}

/// Take the private address of the server on `port` along to port `to`, which the server holds
/// already, before it gives up `port`. The old entry is removed first, which frees its https
/// port for the new one, so the address usually stays the same. An error means that the server
/// has to stay: something may still lead to `port`.
pub fn move_port(run: Run, port: u16, to: u16) -> Result<PrivateAddress, String> {
    match detect(run, port) {
        PrivateAddress::Ready { .. } => {}
        _ => {
            nothing_leads_to(run, port)?;
            return Ok(detect(run, to));
        }
    }
    remove(run, port)?;
    let refused = match set_up(run, to) {
        Ok(moved @ PrivateAddress::Ready { .. }) => return Ok(moved),
        Ok(PrivateAddress::NeedsAdmin { command }) => format!(
            "{PROVIDER} lets only an administrator of this computer change what it shares. Run \
             this in a terminal opened as administrator: {command}"
        ),
        Ok(_) => format!("{PROVIDER} stopped answering."),
        Err(why) => why,
    };
    // The server stays, so its address comes back if the provider lets it.
    let _ = set_up(run, port);
    Err(refused)
}

/// Take the private address of the server on `port` away because the server is about to give
/// up that port. Unlike `remove`, which the person asks for, this leaves an https port alone
/// that serves other things of theirs as well. An error means something may still lead there.
pub fn withdraw(run: Run, port: u16) -> Result<(), String> {
    match survey(run, port) {
        Ok(Survey { ours: Some(_), alone: false, .. }) => {
            Err(format!("{PROVIDER} serves other things at the same address, so Iris left it alone."))
        }
        Ok(Survey { ours: Some(_), .. }) => remove(run, port).map(|_| ()),
        _ => nothing_leads_to(run, port),
    }
}

fn nothing_leads_to(run: Run, port: u16) -> Result<(), String> {
    match survey(run, port) {
        Err(PrivateAddress::Missing) => Ok(()),
        Ok(_) if is_gone(run, port) => Ok(()),
        Ok(_) => Err(format!("Something else that {PROVIDER} serves leads to port {port}.")),
        Err(_) => Err(format!("{PROVIDER} is not connected, or did not answer as expected.")),
    }
}

/// What to tell the person when the port could not change from `port` to `to` because of the
/// private address.
pub fn not_moved(port: u16, to: u16, why: &str) -> String {
    format!(
        "The port stays {port}: your private address could not move to {to} with it. {why} You can \
         also remove the private address first, under \u{201c}How will you connect?\u{201d}."
    )
}

/// What to tell the person when access was turned off and the private address could not be
/// taken away.
pub fn still_leads(port: u16, why: &str) -> String {
    format!(
        "Web and mobile access is off, but the private address still leads to port {port} of this \
         computer. Until you turn access on again, another program here could answer at that \
         address, so do not open Iris on your devices meanwhile. {why}"
    )
}

/// Whether the server keeps to its private address and stays off the home network, and the
/// port that address last led to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Kept {
    pub only: bool,
    pub port: Option<u16>,
}

/// Who asked for a look at the private address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Asked {
    /// Iris itself, when it starts.
    AtLaunch,
    /// The person has the Settings section open.
    InSettings,
    /// The person chose to do without the private address.
    ToGiveUp,
}

/// What the server on `port` should do after a look that found `answer`.
///
/// A private address in use closes the home network, where nothing is encrypted. It opens
/// again only when the person gives the address up, or, while they look at Settings, when the
/// tool says clearly that no entry leads to Iris any more. Any other answer can be a passing
/// one: the tool is still starting, is signed out, or serves the port Iris had before.
pub fn keep(run: Run, before: Kept, port: u16, asked: Asked, answer: &PrivateAddress) -> Kept {
    const OPEN: Kept = Kept { only: false, port: None };
    if matches!(answer, PrivateAddress::Ready { .. }) {
        return Kept { only: true, port: Some(port) };
    }
    match (asked, before) {
        (Asked::ToGiveUp, _) | (_, Kept { only: false, .. }) => OPEN,
        (Asked::InSettings, Kept { port: Some(led_to), .. }) if is_gone(run, led_to) => OPEN,
        _ => before,
    }
}

/// Whether the tool runs, says what it serves, and none of it leads to `port`: on any
/// address, under any path, or as a plain forward.
fn is_gone(run: Run, port: u16) -> bool {
    fn leads_to(served: &Value, port: &str) -> bool {
        match served {
            Value::String(target) => target
                .match_indices(port)
                .any(|(at, _)| !target[at + port.len()..].starts_with(|c: char| c.is_ascii_digit())),
            Value::Array(all) => all.iter().any(|one| leads_to(one, port)),
            Value::Object(all) => all.values().any(|one| leads_to(one, port)),
            _ => false,
        }
    }
    if survey(run, port).is_err() {
        return false;
    }
    let Some(serving) = run(&["serve", "status", "--json"]).filter(|serving| serving.ok) else {
        return false;
    };
    match serving.stdout.trim() {
        "" => true,
        text => serde_json::from_str::<Value>(text)
            .is_ok_and(|served| (served.is_object() || served.is_null()) && !leads_to(&served, &format!(":{port}"))),
    }
}

/// Run the real tool: the one on the `PATH`, or where its installer puts it. Gives up on a
/// run that takes longer than a person would wait for a button.
pub fn run_tool(args: &[&str]) -> Option<Ran> {
    const PATIENCE: Duration = Duration::from_secs(20);
    let mut places = vec!["tailscale".to_string()];
    if cfg!(windows) {
        let programs = std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string());
        places.push(format!(r"{programs}\Tailscale\tailscale.exe"));
    } else if cfg!(target_os = "macos") {
        places.push("/Applications/Tailscale.app/Contents/MacOS/Tailscale".to_string());
    }
    let mut child = places.iter().find_map(|place| {
        let mut command = Command::new(place);
        command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // no console window
        }
        command.spawn().ok()
    })?;

    // Both pipes are read on threads of their own, so a talkative tool cannot fill one
    // and stall while this waits for it to end.
    let read = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut text = String::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_string(&mut text);
            }
            text
        })
    };
    let stdout = read(child.stdout.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>));
    let stderr = read(child.stderr.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>));
    let started = Instant::now();
    let ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status.success()),
            Ok(None) if started.elapsed() < PATIENCE => std::thread::sleep(Duration::from_millis(40)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let (stdout, stderr) = (stdout.join().unwrap_or_default(), stderr.join().unwrap_or_default());
    Some(match ok {
        Some(ok) => Ran { ok, stdout, stderr },
        None => Ran { ok: false, stdout, stderr: format!("{PROVIDER} did not answer in time") },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    const HOST: &str = "my-computer.example-net.ts.net";

    /// A stand-in for the tool: it answers from what it "serves" and remembers every run.
    struct FakeTool {
        installed: bool,
        status: Option<Ran>,
        /// The serve config, changed by `serve --bg` and `serve … off` as the real tool does.
        serving: RefCell<Value>,
        /// Answer for a request to change what is served; `None` carries it out.
        refuse: Option<&'static str>,
        runs: RefCell<Vec<String>>,
    }

    fn ran(ok: bool, stdout: &str, stderr: &str) -> Option<Ran> {
        Some(Ran { ok, stdout: stdout.to_string(), stderr: stderr.to_string() })
    }

    fn status(state: &str, cert_domains: Value) -> Option<Ran> {
        let body = json!({
            "Version": "1.0.0",
            "BackendState": state,
            "Self": { "DNSName": format!("{HOST}."), "Online": true },
            "CertDomains": cert_domains,
        });
        ran(true, &body.to_string(), "")
    }

    impl FakeTool {
        fn signed_in() -> Self {
            Self {
                installed: true,
                status: status("Running", json!([HOST])),
                serving: RefCell::new(json!({})),
                refuse: None,
                runs: RefCell::new(Vec::new()),
            }
        }

        /// Already serving something else of the person's on this https port.
        fn sharing(self, https_port: u16, target: &str) -> Self {
            {
                let mut serving = self.serving.borrow_mut();
                serving["TCP"][https_port.to_string()] = json!({ "HTTPS": true });
                serving["Web"][format!("{HOST}:{https_port}")] = json!({ "Handlers": { "/": { "Proxy": target } } });
            }
            self
        }

        fn run(&self, args: &[&str]) -> Option<Ran> {
            self.runs.borrow_mut().push(args.join(" "));
            if !self.installed {
                return None;
            }
            let https_port = |flag: &&str| flag.strip_prefix("--https=").unwrap().to_string();
            match args {
                ["status", "--json"] => self.status.as_ref().map(|r| Ran { ok: r.ok, stdout: r.stdout.clone(), stderr: r.stderr.clone() }),
                ["serve", "status", "--json"] => ran(true, &self.serving.borrow().to_string(), ""),
                ["serve", "--bg", flag, target] => match self.refuse {
                    Some(answer) => ran(false, "", answer),
                    None => {
                        let port = https_port(flag);
                        let mut serving = self.serving.borrow_mut();
                        serving["TCP"][&port] = json!({ "HTTPS": true });
                        serving["Web"][format!("{HOST}:{port}")] = json!({ "Handlers": { "/": { "Proxy": target } } });
                        ran(true, "Available within your tailnet:\n", "")
                    }
                },
                ["serve", flag, "off"] => match self.refuse {
                    Some(answer) => ran(false, "", answer),
                    None => {
                        let port = https_port(flag);
                        let mut serving = self.serving.borrow_mut();
                        serving["TCP"].as_object_mut().unwrap().remove(&port);
                        serving["Web"].as_object_mut().unwrap().remove(&format!("{HOST}:{port}"));
                        ran(true, "", "")
                    }
                },
                other => panic!("unexpected run: {other:?}"),
            }
        }

        fn changes(&self) -> Vec<String> {
            self.runs.borrow().iter().filter(|run| !run.ends_with("--json")).cloned().collect()
        }
    }

    fn ready(address: &str) -> PrivateAddress {
        PrivateAddress::Ready { address: address.to_string() }
    }

    #[test]
    fn a_computer_without_the_tool_has_no_private_address_to_offer() {
        let tool = FakeTool { installed: false, ..FakeTool::signed_in() };
        assert_eq!(detect(&|args| tool.run(args), 8760), PrivateAddress::Missing);
        assert_eq!(set_up(&|args| tool.run(args), 8760), Ok(PrivateAddress::Missing));
        assert_eq!(remove(&|args| tool.run(args), 8760), Ok(PrivateAddress::Missing));
        // Looking is all that was tried.
        assert!(tool.changes().is_empty());
        assert_eq!(tool.runs.borrow()[0], "status --json");
    }

    #[test]
    fn a_tool_that_is_signed_out_stopped_or_still_starting_says_so() {
        for state in ["NeedsLogin", "Stopped", "NoState", "Starting", "NeedsMachineAuth"] {
            let tool = FakeTool { status: status(state, json!([HOST])), ..FakeTool::signed_in() };
            assert_eq!(detect(&|args| tool.run(args), 8760), PrivateAddress::SignedOut, "{state}");
            assert_eq!(set_up(&|args| tool.run(args), 8760), Ok(PrivateAddress::SignedOut), "{state}");
            // It is not asked what it serves, and nothing is changed.
            assert!(tool.runs.borrow().iter().all(|run| run == "status --json"), "{state}");
        }
    }

    #[test]
    fn an_account_without_https_addresses_is_not_permitted() {
        for cert_domains in [json!([]), json!(null), json!(["another-computer.example-net.ts.net"])] {
            let tool = FakeTool { status: status("Running", cert_domains.clone()), ..FakeTool::signed_in() };
            assert_eq!(detect(&|args| tool.run(args), 8760), PrivateAddress::NotPermitted, "{cert_domains}");
            assert_eq!(set_up(&|args| tool.run(args), 8760), Ok(PrivateAddress::NotPermitted));
            assert!(tool.changes().is_empty());
        }
    }

    #[test]
    fn unexpected_output_is_shown_as_it_is_and_never_acted_on() {
        let cases = [
            (ran(true, "", ""), "no answer"),
            (ran(true, "Tailscale is stopped.\n", ""), "Tailscale is stopped."),
            (ran(false, "", "failed to connect to local Tailscale service; is Tailscale running?\n"), "failed to connect to local Tailscale service; is Tailscale running?"),
            (ran(true, "<html>captive portal</html>", ""), "<html>captive portal</html>"),
            (ran(true, r#"{"Version":"9.9"}"#, ""), "its status has no BackendState"),
            (ran(true, r#"{"BackendState":"Running","Self":{}}"#, ""), "its status has no name for this computer"),
            (ran(true, r#"{"BackendState":"Running","Self":{"DNSName":"."}}"#, ""), "its status has no name for this computer"),
            (ran(true, r#"["Running"]"#, ""), "its status has no BackendState"),
        ];
        for (answer, detail) in cases {
            let tool = FakeTool { status: answer, ..FakeTool::signed_in() };
            let unreadable = PrivateAddress::Unreadable { detail: detail.to_string() };
            assert_eq!(detect(&|args| tool.run(args), 8760), unreadable);
            assert_eq!(set_up(&|args| tool.run(args), 8760), Ok(unreadable.clone()));
            assert_eq!(remove(&|args| tool.run(args), 8760), Ok(unreadable));
            assert!(tool.changes().is_empty(), "{detail}");
        }

        // The same for an answer about what it serves that cannot be read.
        let tool = FakeTool::signed_in();
        let garbled = |args: &[&str]| match args {
            ["serve", "status", "--json"] => ran(true, "not json at all", ""),
            other => tool.run(other),
        };
        assert_eq!(detect(&garbled, 8760), PrivateAddress::Unreadable { detail: "not json at all".to_string() });
        // A long answer is cut to something a person can read.
        let long = "x".repeat(900);
        let shouting = |_: &[&str]| ran(false, "", &long);
        let PrivateAddress::Unreadable { detail } = detect(&shouting, 8760) else { panic!() };
        assert_eq!(detail.len(), 200);
    }

    #[test]
    fn a_signed_in_tool_sets_the_address_up_on_443_and_takes_it_away_again() {
        let tool = FakeTool::signed_in();
        let run = |args: &[&str]| tool.run(args);
        assert_eq!(detect(&run, 8760), PrivateAddress::Available);

        assert_eq!(set_up(&run, 8760), Ok(ready(&format!("https://{HOST}"))));
        assert_eq!(tool.changes(), ["serve --bg --https=443 http://127.0.0.1:8760"]);
        assert_eq!(detect(&run, 8760), ready(&format!("https://{HOST}")));
        // Asking again changes nothing.
        assert_eq!(set_up(&run, 8760), Ok(ready(&format!("https://{HOST}"))));
        assert_eq!(tool.changes().len(), 1);
        // It is this server's address only: a server on another port has none.
        assert_eq!(detect(&run, 9100), PrivateAddress::Available);

        assert_eq!(remove(&run, 8760), Ok(PrivateAddress::Available));
        assert_eq!(tool.changes()[1], "serve --https=443 off");
        assert_eq!(*tool.serving.borrow(), json!({ "TCP": {}, "Web": {} }));
        // Removing again asks for nothing.
        assert_eq!(remove(&run, 8760), Ok(PrivateAddress::Available));
        assert_eq!(tool.changes().len(), 2);
    }

    #[test]
    fn what_the_tool_already_shares_is_never_replaced_or_removed() {
        // 443 serves something else of the person's: the address goes on the server's own port.
        let tool = FakeTool::signed_in()
            .sharing(443, "http://127.0.0.1:3000")
            .sharing(8446, "http://127.0.0.1:8805");
        let run = |args: &[&str]| tool.run(args);
        let before = tool.serving.borrow().clone();
        assert_eq!(detect(&run, 8760), PrivateAddress::Available);

        assert_eq!(set_up(&run, 8760), Ok(ready(&format!("https://{HOST}:8760"))));
        assert_eq!(tool.changes(), ["serve --bg --https=8760 http://127.0.0.1:8760"]);
        assert_eq!(tool.serving.borrow()["Web"][format!("{HOST}:443")], before["Web"][format!("{HOST}:443")]);

        assert_eq!(remove(&run, 8760), Ok(PrivateAddress::Available));
        assert_eq!(tool.changes()[1], "serve --https=8760 off");
        assert_eq!(*tool.serving.borrow(), before);

        // With both candidates taken there is nothing to ask for, and the person is told why.
        let full = FakeTool::signed_in()
            .sharing(443, "http://127.0.0.1:3000")
            .sharing(8760, "http://127.0.0.1:3001");
        let refused = set_up(&|args| full.run(args), 8760).unwrap_err();
        assert!(refused.contains("ports 443 and 8760") && refused.contains("Change the port number"), "{refused}");
        assert!(full.changes().is_empty());
        // And removing never touches an entry that points somewhere else.
        assert_eq!(remove(&|args| full.run(args), 8760), Ok(PrivateAddress::Available));
        assert!(full.changes().is_empty());
    }

    #[test]
    fn a_server_that_moves_to_another_port_takes_its_private_address_along() {
        // On 443: the address stays the same, and nothing points at the old port any more.
        let tool = FakeTool::signed_in();
        let run = |args: &[&str]| tool.run(args);
        set_up(&run, 8760).unwrap();
        assert_eq!(move_port(&run, 8760, 8765), Ok(ready(&format!("https://{HOST}"))));
        assert_eq!(
            tool.changes()[1..],
            ["serve --https=443 off", "serve --bg --https=443 http://127.0.0.1:8765"]
        );
        assert_eq!(detect(&run, 8760), PrivateAddress::Available);
        assert_eq!(
            *tool.serving.borrow(),
            json!({ "TCP": { "443": { "HTTPS": true } }, "Web": { format!("{HOST}:443"): { "Handlers": { "/": { "Proxy": "http://127.0.0.1:8765" } } } } })
        );

        // With 443 taken by something else, the address was on the server's own port number
        // and moves with it; the other entry is untouched.
        let shared = FakeTool::signed_in().sharing(443, "http://127.0.0.1:3000");
        let run = |args: &[&str]| shared.run(args);
        set_up(&run, 8760).unwrap();
        assert_eq!(move_port(&run, 8760, 8765), Ok(ready(&format!("https://{HOST}:8765"))));
        let serving = shared.serving.borrow().clone();
        assert!(serving["Web"][format!("{HOST}:8760")].is_null());
        assert_eq!(serving["Web"][format!("{HOST}:443")]["Handlers"]["/"]["Proxy"], "http://127.0.0.1:3000");

        // No private address on the old port: nothing is changed, whatever the tool's state.
        let plain = FakeTool::signed_in();
        assert_eq!(move_port(&|args| plain.run(args), 8760, 8765), Ok(PrivateAddress::Available));
        assert!(plain.changes().is_empty());
        let absent = FakeTool { installed: false, ..FakeTool::signed_in() };
        assert_eq!(move_port(&|args| absent.run(args), 8760, 8765), Ok(PrivateAddress::Missing));

        // A refusal to remove leaves the old entry as it was and says so.
        let stuck = FakeTool { refuse: Some("handler is locked"), ..FakeTool::signed_in().sharing(443, "http://127.0.0.1:8760") };
        let why = move_port(&|args| stuck.run(args), 8760, 8765).unwrap_err();
        assert!(why.contains("did not remove the address"), "{why}");
        assert_eq!(detect(&|args| stuck.run(args), 8760), ready(&format!("https://{HOST}")));
        // What the person is told then: what happened, the tool's own words, what to do.
        let told = not_moved(8760, 8765, &why);
        assert!(told.starts_with("The port stays 8760: your private address could not move to 8765"), "{told}");
        assert!(told.contains("handler is locked"), "{told}");
        assert!(told.contains("remove the private address first"), "{told}");
    }

    /// The server gives its port up only when nothing can lead there afterwards.
    #[test]
    fn a_port_something_may_still_lead_to_is_not_given_up() {
        let off = || status("Stopped", json!([HOST]));
        let elsewhere = |path: &str| {
            let tool = FakeTool::signed_in().sharing(443, "http://127.0.0.1:3000");
            tool.serving.borrow_mut()["Web"][format!("{HOST}:443")]["Handlers"][path] =
                json!({ "Proxy": "http://127.0.0.1:8760" });
            tool
        };
        for tool in [FakeTool { status: off(), ..FakeTool::signed_in().sharing(443, "http://127.0.0.1:8760") }, elsewhere("/iris")] {
            let run = |args: &[&str]| tool.run(args);
            assert!(move_port(&run, 8760, 8765).is_err());
            assert!(withdraw(&run, 8760).is_err());
            assert!(tool.changes().is_empty(), "{:?}", tool.changes());
        }
        // Nothing leads there, or there is no tool to lead anywhere.
        for tool in [FakeTool::signed_in(), FakeTool { installed: false, ..FakeTool::signed_in() }] {
            assert_eq!(withdraw(&|args| tool.run(args), 8760), Ok(()));
        }
    }

    #[test]
    fn the_address_is_taken_away_when_access_goes_off_and_is_the_same_when_it_comes_back() {
        let tool = FakeTool::signed_in();
        let run = |args: &[&str]| tool.run(args);
        let before = set_up(&run, 8760).unwrap();
        assert_eq!(withdraw(&run, 8760), Ok(()));
        assert_eq!(*tool.serving.borrow(), json!({ "TCP": {}, "Web": {} }));
        assert_eq!(set_up(&run, 8760).unwrap(), before);

        // An https port that serves something else of the person's too is left alone.
        tool.serving.borrow_mut()["Web"][format!("{HOST}:443")]["Handlers"]["/notes"] =
            json!({ "Proxy": "http://127.0.0.1:3000" });
        let shared = tool.serving.borrow().clone();
        let why = withdraw(&run, 8760).unwrap_err();
        assert_eq!(*tool.serving.borrow(), shared);
        let told = still_leads(8760, &why);
        assert!(told.contains("still leads to port 8760") && told.contains("serves other things"), "{told}");

        // A refusal is passed on with what an administrator can run.
        let locked = FakeTool {
            refuse: Some("401 Unauthorized: must be a Windows local admin"),
            ..FakeTool::signed_in().sharing(443, "http://127.0.0.1:8760")
        };
        let why = withdraw(&|args| locked.run(args), 8760).unwrap_err();
        assert!(why.contains("tailscale serve --https=443 off"), "{why}");
    }

    #[test]
    fn an_address_that_cannot_move_comes_back_where_it_was() {
        // The new entry is refused after the old one was removed.
        let tool = FakeTool::signed_in();
        set_up(&|args| tool.run(args), 8760).unwrap();
        let run = |args: &[&str]| match args {
            ["serve", "--bg", _, "http://127.0.0.1:8765"] => ran(false, "", "try later"),
            _ => tool.run(args),
        };
        assert!(move_port(&run, 8760, 8765).unwrap_err().contains("try later"));
        assert_eq!(detect(&run, 8760), ready(&format!("https://{HOST}")));
    }

    const CLOSED: Kept = Kept { only: true, port: Some(8760) };
    const OPEN: Kept = Kept { only: false, port: None };

    /// One look, from the answer of the tool to what the server does then.
    fn look(tool: &FakeTool, before: Kept, port: u16, asked: Asked) -> Kept {
        let run = |args: &[&str]| tool.run(args);
        keep(&run, before, port, asked, &detect(&run, port))
    }

    #[test]
    fn a_private_address_in_use_closes_the_home_network() {
        let tool = FakeTool::signed_in().sharing(443, "http://127.0.0.1:8760");
        for before in [OPEN, CLOSED, Kept { only: true, port: None }, Kept { only: true, port: Some(9100) }] {
            for asked in [Asked::AtLaunch, Asked::InSettings, Asked::ToGiveUp] {
                assert_eq!(look(&tool, before, 8760, asked), CLOSED, "{before:?} {asked:?}");
            }
        }
        // Without one, a home network that was open stays open.
        assert_eq!(look(&FakeTool::signed_in(), OPEN, 8760, Asked::AtLaunch), OPEN);
    }

    #[test]
    fn a_private_address_that_cannot_be_found_leaves_the_home_network_closed() {
        let silent = |status: Option<Ran>| FakeTool { status, ..FakeTool::signed_in() };
        let passing = [
            FakeTool { installed: false, ..FakeTool::signed_in() },
            silent(status("Starting", json!([HOST]))),
            silent(status("NeedsLogin", json!([HOST]))),
            silent(status("Running", json!([]))),
            silent(ran(false, "", "not running")),
            // It still leads to the port this Iris had before, however that was written.
            FakeTool::signed_in().sharing(443, "http://127.0.0.1:8760"),
            FakeTool::signed_in().sharing(443, "https+insecure://192.0.2.20:8760/app"),
        ];
        for tool in &passing {
            for asked in [Asked::AtLaunch, Asked::InSettings] {
                assert_eq!(look(tool, CLOSED, 8761, asked), CLOSED, "{asked:?}");
            }
            // The person may always choose the home network.
            assert_eq!(look(tool, CLOSED, 8761, Asked::ToGiveUp), OPEN);
        }
        // Entries of other kinds that lead to the port.
        for served in [
            json!({ "TCP": { "443": { "TCPForward": "127.0.0.1:8760" } } }),
            json!({ "Web": { "x:443": { "Handlers": { "/iris": { "Proxy": "http://localhost:8760" } } } } }),
            json!({ "Foreground": { "session": { "Web": { "x:443": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:8760/" } } } } } } }),
        ] {
            let tool = FakeTool { serving: RefCell::new(served.clone()), ..FakeTool::signed_in() };
            assert_eq!(look(&tool, CLOSED, 8761, Asked::InSettings), CLOSED, "{served}");
        }
        // An answer about what it serves that failed or cannot be read says nothing.
        let tool = FakeTool::signed_in();
        for answer in [(false, "{}"), (true, "not json"), (true, "[]")] {
            let run = |args: &[&str]| match args {
                ["serve", "status", "--json"] => ran(answer.0, answer.1, ""),
                other => tool.run(other),
            };
            assert_eq!(keep(&run, CLOSED, 8760, Asked::InSettings, &PrivateAddress::Available), CLOSED, "{answer:?}");
        }
    }

    #[test]
    fn a_private_address_taken_away_outside_iris_opens_the_home_network_only_while_the_person_looks() {
        for tool in [
            FakeTool::signed_in(),
            FakeTool::signed_in().sharing(443, "http://127.0.0.1:3000"),
            FakeTool::signed_in().sharing(443, "http://127.0.0.1:87600"),
        ] {
            assert_eq!(look(&tool, CLOSED, 8760, Asked::AtLaunch), CLOSED);
            assert_eq!(look(&tool, CLOSED, 8760, Asked::InSettings), OPEN);
            // Where the address led is not known: it cannot be told whether it is gone.
            let unknown = Kept { only: true, port: None };
            assert_eq!(look(&tool, unknown, 8760, Asked::InSettings), unknown);
            assert!(tool.changes().is_empty());
        }
        // Nothing served at all, as the tool says it in one of two ways.
        for nothing in ["", "null"] {
            let tool = FakeTool::signed_in();
            let run = |args: &[&str]| match args {
                ["serve", "status", "--json"] => ran(true, nothing, ""),
                other => tool.run(other),
            };
            assert_eq!(keep(&run, CLOSED, 8760, Asked::InSettings, &PrivateAddress::Available), OPEN);
        }
    }

    #[test]
    fn an_address_set_up_by_hand_is_recognised_however_the_target_was_written() {
        for target in ["http://127.0.0.1:8760", "http://localhost:8760"] {
            let tool = FakeTool::signed_in().sharing(8443, target);
            assert_eq!(detect(&|args| tool.run(args), 8760), ready(&format!("https://{HOST}:8443")), "{target}");
        }
        // Not this server: another port, another path, a file, another computer's name.
        let other = FakeTool::signed_in().sharing(443, "http://127.0.0.1:87600");
        other.serving.borrow_mut()["Web"][format!("{HOST}:8444")] = json!({ "Handlers": { "/app": { "Proxy": "http://127.0.0.1:8760" } } });
        other.serving.borrow_mut()["Web"][format!("{HOST}:8445")] = json!({ "Handlers": { "/": { "Path": "/workspace/demo-app/index.html" } } });
        other.serving.borrow_mut()["Web"]["elsewhere.example-net.ts.net:8446"] = json!({ "Handlers": { "/": { "Proxy": "http://127.0.0.1:8760" } } });
        assert_eq!(detect(&|args| other.run(args), 8760), PrivateAddress::Available);
    }

    #[test]
    fn a_refusal_is_told_in_the_tools_own_words_with_the_way_out() {
        let tool = FakeTool {
            refuse: Some("sending serve config: 401 Unauthorized: must be a Windows local admin to serve a path or Unix socket\n"),
            ..FakeTool::signed_in()
        };
        // Only an administrator may: the person gets the one command to run, for the https
        // port Iris would have used, and not a guide that would be refused the same way.
        let sudo = if cfg!(windows) { "" } else { "sudo " };
        assert_eq!(
            set_up(&|args| tool.run(args), 8760),
            Ok(PrivateAddress::NeedsAdmin {
                command: format!("{sudo}tailscale serve --bg --https=443 http://127.0.0.1:8760"),
            })
        );
        assert_eq!(detect(&|args| tool.run(args), 8760), PrivateAddress::Available);
        let denied = FakeTool {
            refuse: Some("Access denied: serve config denied\n\nUse 'sudo tailscale serve --bg 8760' or 'tailscale up --operator=$USER' to not require root.\n"),
            ..FakeTool::signed_in().sharing(443, "http://127.0.0.1:3000")
        };
        assert_eq!(
            set_up(&|args| denied.run(args), 8760),
            Ok(PrivateAddress::NeedsAdmin {
                command: format!("{sudo}tailscale serve --bg --https=8760 http://127.0.0.1:8760"),
            })
        );
        let locked = FakeTool {
            refuse: Some("401 Unauthorized: must be a Windows local admin"),
            ..FakeTool::signed_in().sharing(8443, "http://127.0.0.1:8760")
        };
        let refused = remove(&|args| locked.run(args), 8760).unwrap_err();
        assert!(refused.contains(&format!("{sudo}tailscale serve --https=8443 off")), "{refused}");
        assert!(refused.contains("administrator"), "{refused}");
        let refused = move_port(&|args| tool.run(args), 8760, 8761);
        assert_eq!(refused, Ok(PrivateAddress::Available), "nothing to move when none was set up");

        let plain = FakeTool { refuse: Some("\n  error: something else went wrong\n"), ..FakeTool::signed_in() };
        let refused = set_up(&|args| plain.run(args), 8760).unwrap_err();
        assert!(refused.contains("\u{201c}error: something else went wrong\u{201d}"), "{refused}");
        assert!(!refused.contains("administrator"), "{refused}");

        // Removal that is refused leaves the address in place and says so.
        let stuck = FakeTool { refuse: Some("handler is locked"), ..FakeTool::signed_in().sharing(443, "http://127.0.0.1:8760") };
        let refused = remove(&|args| stuck.run(args), 8760).unwrap_err();
        assert!(refused.contains("did not remove the address") && refused.contains("handler is locked"), "{refused}");
        assert_eq!(detect(&|args| stuck.run(args), 8760), ready(&format!("https://{HOST}")));
    }

    #[test]
    fn a_request_that_is_accepted_but_changes_nothing_is_not_called_ready() {
        let tool = FakeTool::signed_in();
        let ignoring = |args: &[&str]| match args {
            ["serve", "--bg", ..] => ran(true, "", ""),
            other => tool.run(other),
        };
        let told = set_up(&ignoring, 8760).unwrap_err();
        assert!(told.contains("the address did not appear"), "{told}");
    }

    #[test]
    fn only_these_commands_are_ever_built_and_none_of_them_is_public() {
        let tool = FakeTool::signed_in().sharing(443, "http://127.0.0.1:3000");
        let run = |args: &[&str]| tool.run(args);
        set_up(&run, 8760).unwrap();
        remove(&run, 8760).unwrap();
        let mut runs = tool.runs.borrow().clone();
        runs.sort();
        runs.dedup();
        assert_eq!(
            runs,
            [
                "serve --bg --https=8760 http://127.0.0.1:8760",
                "serve --https=8760 off",
                "serve status --json",
                "status --json",
            ]
        );
        // Sharing with the whole internet, and wiping everything the tool shares, are other
        // commands of the tool. Neither is ever run.
        assert!(runs.iter().all(|run| !run.contains("funnel") && !run.contains("reset")));
    }

    #[test]
    fn states_are_reported_in_the_shape_the_settings_section_reads() {
        let json = |state: PrivateAddress| serde_json::to_value(state).unwrap();
        assert_eq!(json(PrivateAddress::Missing), json!({ "state": "missing" }));
        assert_eq!(json(PrivateAddress::SignedOut), json!({ "state": "signedOut" }));
        assert_eq!(json(PrivateAddress::NotPermitted), json!({ "state": "notPermitted" }));
        assert_eq!(json(PrivateAddress::Available), json!({ "state": "available" }));
        assert_eq!(json(ready("https://x")), json!({ "state": "ready", "address": "https://x" }));
        assert_eq!(
            json(PrivateAddress::Unreadable { detail: "d".into() }),
            json!({ "state": "unreadable", "detail": "d" })
        );
    }
}
