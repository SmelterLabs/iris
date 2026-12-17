//! Headless Iris web/PWA server binary (`iris-web`).
//!
//! Usage:
//!   iris-web [--bind 127.0.0.1:8765] [--dist ./dist] [--config /path/to/config.json]
//!
//! Environment overrides:
//!   IRIS_WEB_BIND, IRIS_WEB_DIST, IRIS_CONFIG_PATH

use iris_lib::attachment_commands::AttachmentState;
use iris_lib::web_server::{resolve_dist_dir, serve, WebContext};
use iris_lib::AppState;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

fn parse_args() -> Result<(SocketAddr, Option<PathBuf>, Option<PathBuf>), String> {
    let mut bind_str = std::env::var("IRIS_WEB_BIND").unwrap_or_else(|_| "127.0.0.1:8765".to_string());
    let mut dist_dir = std::env::var("IRIS_WEB_DIST").ok().map(PathBuf::from);
    let mut config_path = std::env::var("IRIS_CONFIG_PATH").ok().map(PathBuf::from);

    let mut args = std::env::args().skip(1);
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
            "--help" | "-h" => {
                println!(
                    "iris-web {} — Headless Iris web & PWA server\n\n\
                     USAGE:\n  iris-web [--bind 127.0.0.1:8765] [--dist ./dist] [--config /path/to/config.json]\n\n\
                     ENV:\n  IRIS_WEB_BIND     Bind address (default: 127.0.0.1:8765)\n\
                       IRIS_WEB_DIST     Path to built frontend dist/ directory\n\
                       IRIS_CONFIG_PATH  Path to Iris config.json",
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
    Ok((addr, dist_dir, config_path))
}

#[tokio::main]
async fn main() {
    let (addr, explicit_dist, config_path) = match parse_args() {
        Ok(v) => v,
        Err(err) => {
            eprintln!("iris-web: {err}");
            std::process::exit(2);
        }
    };

    let state = match AppState::load_headless(config_path) {
        Ok(s) => Arc::new(s),
        Err(err) => {
            eprintln!("iris-web: failed to load config: {err}");
            std::process::exit(1);
        }
    };
    let attachments = Arc::new(AttachmentState::beside_config(&state.config_path));
    let dist = resolve_dist_dir(explicit_dist);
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
        let _ = (state, attachments, addr, dist);
        eprintln!(
            "iris-web must be built without the 'desktop' feature:\n  \
             cargo build --release --no-default-features --features web --bin iris-web"
        );
        std::process::exit(2);
    }

    #[cfg(not(feature = "desktop"))]
    if let Err(err) = serve(addr, ctx, dist.map(iris_lib::web_server::Frontend::Dir)).await {
        eprintln!("iris-web: {err}");
        std::process::exit(1);
    }
}
