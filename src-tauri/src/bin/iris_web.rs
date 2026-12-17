//! Headless Iris web/PWA server binary (`iris-web`).
//!
//! Usage:
//!   iris-web [--bind 127.0.0.1:8765] [--dist ./dist] [--config /path/to/config.json] [--pairing]
//!   iris-web pair [--config /path/to/config.json]
//!
//! Environment overrides:
//!   IRIS_WEB_BIND, IRIS_WEB_DIST, IRIS_CONFIG_PATH, IRIS_WEB_PAIRING

use iris_lib::attachment_commands::AttachmentState;
use iris_lib::web_auth::{now_secs, DeviceAuth, CODE_LIFETIME_SECS};
use iris_lib::web_server::{resolve_dist_dir, serve, Frontend, WebContext};
use iris_lib::AppState;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

struct Args {
    addr: SocketAddr,
    dist_dir: Option<PathBuf>,
    config_path: Option<PathBuf>,
    /// Let in paired devices only.
    pairing: bool,
    /// `iris-web pair`: print a pairing code for the server that uses this config, and exit.
    print_code: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut bind_str = std::env::var("IRIS_WEB_BIND").unwrap_or_else(|_| "127.0.0.1:8765".to_string());
    let mut dist_dir = std::env::var("IRIS_WEB_DIST").ok().map(PathBuf::from);
    let mut config_path = std::env::var("IRIS_CONFIG_PATH").ok().map(PathBuf::from);
    let mut pairing = std::env::var("IRIS_WEB_PAIRING")
        .is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    let mut print_code = false;

    let mut args = std::env::args().skip(1).peekable();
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
            "--help" | "-h" => {
                println!(
                    "iris-web {} — Headless Iris web & PWA server\n\n\
                     USAGE:\n  iris-web [--bind 127.0.0.1:8765] [--dist ./dist] [--config /path/to/config.json] [--pairing]\n\
                       iris-web pair [--config /path/to/config.json]\n\n\
                     OPTIONS:\n  --pairing         Let in paired devices only. A browser pairs once with a\n\
                                         six-digit code and is then remembered.\n\
                       pair              Print a pairing code for the running server that uses\n\
                                         the same config, and exit.\n\n\
                     ENV:\n  IRIS_WEB_BIND     Bind address (default: 127.0.0.1:8765)\n\
                       IRIS_WEB_DIST     Path to built frontend dist/ directory\n\
                       IRIS_CONFIG_PATH  Path to Iris config.json\n\
                       IRIS_WEB_PAIRING  Set to 1 for --pairing",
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
    Ok(Args { addr, dist_dir, config_path, pairing, print_code })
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
    let Args { addr, dist_dir, config_path, pairing, print_code } = match parse_args() {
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
                if let Err(err) = print_pairing_code(devices) {
                    eprintln!("iris-web: {err}");
                }
            }
            eprintln!("iris-web: for another code, run `iris-web pair` with the same config.");
        }
        None => eprintln!(
            "iris-web: pairing is off: anyone who can reach this address can use Iris. \
             Pass --pairing unless something else in front of it checks who is asking."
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
        let _ = (state, attachments, addr, dist, devices);
        eprintln!(
            "iris-web must be built without the 'desktop' feature:\n  \
             cargo build --release --no-default-features --features web --bin iris-web"
        );
        std::process::exit(2);
    }

    #[cfg(not(feature = "desktop"))]
    if let Err(err) = serve(addr, ctx, dist.map(Frontend::Dir), devices).await {
        eprintln!("iris-web: {err}");
        std::process::exit(1);
    }
}
