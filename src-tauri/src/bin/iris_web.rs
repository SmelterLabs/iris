//! Headless Iris web/PWA server binary (`iris-web`).
//!
//! Usage:
//!   iris-web [--bind 127.0.0.1:8765] [--dist ./dist] [--config /path/to/config.json] [--trust-proxy]
//!   iris-web --no-pairing [--allow-host iris.example] [--trust-proxy] [...]
//!   iris-web pair [--config /path/to/config.json]
//!
//! Environment overrides:
//!   IRIS_WEB_BIND, IRIS_WEB_DIST, IRIS_CONFIG_PATH, IRIS_WEB_PAIRING, IRIS_WEB_ALLOW_HOST

use iris_lib::attachment_commands::AttachmentState;
use iris_lib::web_auth::{host_of, now_secs, DeviceAuth, CODE_LIFETIME_SECS};
use iris_lib::web_server::{resolve_dist_dir, serve, Frontend, WebContext};
use iris_lib::AppState;
use std::io::IsTerminal;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

struct Args {
    addr: SocketAddr,
    dist_dir: Option<PathBuf>,
    config_path: Option<PathBuf>,
    /// Let in paired devices only. On unless it was turned off explicitly: the address is
    /// within reach of every account on this computer, a loopback one included.
    pairing: bool,
    /// Honor `X-Forwarded-For` on loopback connections (default: false). Enable only behind a
    /// trusted local reverse proxy.
    trust_proxy: bool,
    /// Names a browser may open the server by over plain http when pairing is off.
    own_names: Vec<String>,
    /// `iris-web pair`: print a pairing code for the server that uses this config, and exit.
    print_code: bool,
}

/// `args` without the program name; `pairing_env` is the value of `IRIS_WEB_PAIRING`.
fn parse_args(
    args: impl IntoIterator<Item = String>,
    pairing_env: Option<&str>,
) -> Result<Args, String> {
    let mut bind_str = std::env::var("IRIS_WEB_BIND").unwrap_or_else(|_| "127.0.0.1:8765".to_string());
    let mut dist_dir = std::env::var("IRIS_WEB_DIST").ok().map(PathBuf::from);
    let mut config_path = std::env::var("IRIS_CONFIG_PATH").ok().map(PathBuf::from);
    // Only a clear "off" turns pairing off; an empty or misspelled value leaves it on.
    let mut pairing = !pairing_env.is_some_and(|v| {
        matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no" | "off")
    });
    let mut trust_proxy = false;
    let mut own_names = std::env::var("IRIS_WEB_ALLOW_HOST")
        .unwrap_or_default()
        .split(',')
        .filter(|name| !name.trim().is_empty())
        .map(own_name)
        .collect::<Result<Vec<_>, _>>()?;
    let mut print_code = false;

    let mut args = args.into_iter().peekable();
    if args.peek().map(String::as_str) == Some("pair") {
        print_code = true;
        args.next();
    }
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--bind" | "-b" => {
                bind_str = args
                    .next()
                    .ok_or_else(|| "missing value for --bind".to_string())?;
            }
            "--dist" | "-d" => {
                dist_dir = Some(PathBuf::from(
                    args.next()
                        .ok_or_else(|| "missing value for --dist".to_string())?,
                ));
            }
            "--config" | "-c" => {
                config_path = Some(PathBuf::from(
                    args.next()
                        .ok_or_else(|| "missing value for --config".to_string())?,
                ));
            }
            "--pairing" => pairing = true,
            "--no-pairing" => pairing = false,
            "--trust-proxy" => trust_proxy = true,
            "--allow-host" => {
                let name = args.next().ok_or_else(|| "missing value for --allow-host".to_string())?;
                own_names.push(own_name(&name)?);
            }
            "--help" | "-h" => {
                println!(
                    "iris-web {} — Headless Iris web & PWA server\n\n\
                     USAGE:\n  iris-web [--bind 127.0.0.1:8765] [--dist ./dist] [--config /path/to/config.json] [--trust-proxy]\n\
                       iris-web --no-pairing [--allow-host iris.example] [--trust-proxy] [...]\n\
                       iris-web pair [--config /path/to/config.json]\n\n\
                     OPTIONS:\n  --pairing         Let in paired devices only (the default). A browser pairs\n\
                                         once with a six-digit code and is then remembered.\n\
                       --no-pairing      Let in anyone who can reach the address, every account\n\
                                         on this computer included. Only for a server with its\n\
                                         own access check in front of it.\n\
                       --trust-proxy     Honor X-Forwarded-For on loopback connections (default: off).\n\
                                         Enable only when iris-web runs behind a trusted local reverse\n\
                                         proxy so pairing lockouts and rate limits track client IPs.\n\
                       --allow-host NAME With --no-pairing: a name browsers open this server by\n\
                                         over plain http. Not needed for an IP address,\n\
                                         localhost or https. May be repeated.\n\
                       pair              Print a pairing code for the running server that uses\n\
                                         the same config, and exit.\n\n\
                     ENV:\n  IRIS_WEB_BIND     Bind address (default: 127.0.0.1:8765)\n\
                       IRIS_WEB_DIST     Path to built frontend dist/ directory\n\
                       IRIS_CONFIG_PATH  Path to Iris config.json\n\
                       IRIS_WEB_PAIRING  Set to 0 for --no-pairing\n\
                       IRIS_WEB_ALLOW_HOST  Names for --allow-host, separated by commas",
                    env!("CARGO_PKG_VERSION")
                );
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument '{other}' (try --help)")),
        }
    }

    let addr: SocketAddr = bind_str
        .parse()
        .map_err(|e| format!("invalid bind address '{bind_str}': {e}"))?;
    Ok(Args { addr, dist_dir, config_path, pairing, trust_proxy, own_names, print_code })
}

fn own_name(name: &str) -> Result<String, String> {
    host_of(name).ok_or_else(|| format!("'{name}' is not a name for --allow-host (such as iris.example)"))
}

/// Issue a pairing code and say it. The running server reads it from beside the config file.
fn print_pairing_code(devices: &DeviceAuth) -> Result<(), String> {
    let code = devices.new_code(now_secs())?.code;
    println!(
        "Pairing code: {} {}\nIt works once, for {} minutes. Open the server's address in the \
         browser you want to pair and type it there.",
        &code[..3],
        &code[3..],
        CODE_LIFETIME_SECS / 60
    );
    Ok(())
}

#[tokio::main]
async fn main() {
    let pairing_env = std::env::var("IRIS_WEB_PAIRING").ok();
    let parsed = parse_args(std::env::args().skip(1), pairing_env.as_deref());
    let Args { addr, dist_dir, config_path, pairing, trust_proxy, own_names, print_code } = match parsed {
        Ok(v) => v,
        Err(err) => {
            eprintln!("iris-web: {err}");
            std::process::exit(2);
        }
    };

    if print_code {
        let issued = config_path
            .map_or_else(|| iris_lib::config::default_config_path().map_err(|e| e.to_string()), Ok)
            .and_then(|path| print_pairing_code(&DeviceAuth::beside_config(&path, || {})));
        if let Err(err) = issued {
            eprintln!("iris-web: {err}");
            std::process::exit(1);
        }
        return;
    }

    let state = match AppState::load_headless(config_path) {
        Ok(s) => Arc::new(s),
        Err(err) => {
            eprintln!("iris-web: failed to load config: {err}");
            std::process::exit(1);
        }
    };
    let attachments = Arc::new(AttachmentState::beside_config(&state.config_path));
    let dist = resolve_dist_dir(dist_dir);
    match &dist {
        Some(dir) => eprintln!(
            "iris-web {} listening on http://{addr} (serving {})",
            env!("CARGO_PKG_VERSION"),
            dir.display()
        ),
        None => eprintln!(
            "iris-web {} listening on http://{addr} (API only — pass --dist to serve frontend)",
            env!("CARGO_PKG_VERSION")
        ),
    }

    let devices = pairing.then(|| DeviceAuth::beside_config(&state.config_path, || {}));
    match &devices {
        Some(devices) => {
            eprintln!("iris-web: pairing is on. Only paired devices can use this server.");
            if devices.devices().is_empty() {
                eprintln!("iris-web: no device is paired yet.");
                // Only on a terminal. A service's output goes to a log that other accounts may
                // read, and whoever reads a good code can pair with it.
                if std::io::stdout().is_terminal() {
                    if let Err(err) = print_pairing_code(devices) {
                        eprintln!("iris-web: {err}");
                    }
                }
            }
            eprintln!("iris-web: for a pairing code, run `iris-web pair` with the same config.");
        }
        None => eprintln!(
            "iris-web: pairing is off: anyone who can reach this address, every account on this \
             computer included, can use Iris and run commands as this user. Start without \
             --no-pairing (or IRIS_WEB_PAIRING=0) unless something else checks who is asking."
        ),
    }

    #[cfg(not(feature = "desktop"))]
    let ctx = {
        let resume_ctx = iris_lib::restart_resume::RestartResumeContext::from_app_state(&state);
        let events_rx = state.web_events.subscribe();
        iris_lib::restart_resume::spawn_startup_resume_listener(resume_ctx, events_rx);
        if let Ok(cfg) = state.snapshot_config() {
            state.links.warm_local_hosts(&cfg);
        }
        WebContext::from_headless(state, attachments)
    };

    #[cfg(feature = "desktop")]
    {
        let _ = (state, attachments, addr, dist, devices, own_names, trust_proxy);
        eprintln!(
            "iris-web must be built without the 'desktop' feature:\n  \
             cargo build --release --no-default-features --features web --bin iris-web"
        );
        std::process::exit(2);
    }

    #[cfg(not(feature = "desktop"))]
    if let Err(err) = serve(addr, ctx, dist.map(Frontend::Dir), devices, own_names, trust_proxy).await {
        eprintln!("iris-web: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairing(args: &[&str], env: Option<&str>) -> bool {
        parse_args(args.iter().map(|arg| arg.to_string()), env).unwrap().pairing
    }

    #[test]
    fn pairing_is_on_at_every_address_unless_it_is_turned_off() {
        assert!(pairing(&[], None));
        assert!(pairing(&["--bind", "127.0.0.1:8765"], None));
        assert!(pairing(&["--bind", "0.0.0.0:8765"], None));
        assert!(pairing(&["--pairing"], None));

        assert!(!pairing(&["--no-pairing"], None));
        assert!(!pairing(&["--bind", "0.0.0.0:8765", "--no-pairing"], None));
    }

    #[test]
    fn only_a_clear_off_in_the_environment_turns_pairing_off_and_an_option_outranks_it() {
        for on in ["", " ", "1", "true", "yes", "on", "flase"] {
            assert!(pairing(&[], Some(on)), "{on:?}");
        }
        for off in ["0", "false", "no", "off", " OFF "] {
            assert!(!pairing(&[], Some(off)), "{off:?}");
        }
        assert!(pairing(&["--pairing"], Some("0")));
        assert!(!pairing(&["--no-pairing"], Some("1")));
    }

    #[test]
    fn names_to_allow_are_hosts_without_a_scheme_or_path() {
        let names = |args: &[&str]| parse_args(args.iter().map(|arg| arg.to_string()), None).map(|args| args.own_names);
        assert_eq!(names(&["--allow-host", "Iris.Example:8765", "--allow-host", "demo"]).unwrap(), ["iris.example", "demo"]);
        for bad in ["https://iris.example", "iris.example/app", ""] {
            assert!(names(&["--allow-host", bad]).is_err(), "{bad:?}");
        }
        assert!(names(&["--allow-host"]).is_err());
    }

    #[test]
    fn trust_proxy_defaults_to_false_and_requires_explicit_flag() {
        let parsed = |args: &[&str]| parse_args(args.iter().map(|arg| arg.to_string()), None).unwrap();
        assert!(!parsed(&[]).trust_proxy);
        assert!(!parsed(&["--bind", "127.0.0.1:8765"]).trust_proxy);
        assert!(parsed(&["--trust-proxy"]).trust_proxy);
        assert!(parsed(&["--no-pairing", "--trust-proxy"]).trust_proxy);
    }
}
