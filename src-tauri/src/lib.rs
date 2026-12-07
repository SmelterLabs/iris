pub mod config;

use config::{default_config_path, load_or_init_config, IrisConfig};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppBootstrap {
    pub app_version: String,
    pub config_path: String,
    pub config: IrisConfig,
}

#[tauri::command]
fn get_app_bootstrap() -> Result<AppBootstrap, String> {
    let path = default_config_path().map_err(|e| e.to_string())?;
    let cfg = load_or_init_config(&path).map_err(|e| e.to_string())?;
    Ok(AppBootstrap {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        config_path: path.display().to_string(),
        config: cfg,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![get_app_bootstrap])
        .run(tauri::generate_context!())
        .expect("error while running Iris application");
}
