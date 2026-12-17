//! Profile-scoped custom provider configuration and discovery through the authenticated bridge.
use crate::{AppState, IrisState as State};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub(crate) fn validate_url(value: &str) -> Result<String, String> {
    let invalid = || "Enter an HTTP(S) base URL without credentials, query or fragment.".to_string();
    if value.len() > 2048 || value.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\') {
        return Err(invalid());
    }
    let url = reqwest::Url::parse(value).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port() == Some(0)
        || value.split("://").nth(1).and_then(|v| v.split('/').next()).is_some_and(|v| v.contains('@'))
    {
        return Err(invalid());
    }
    if let Some(ip) = url.host_str().and_then(|host| host.trim_matches(|c| c == '[' || c == ']').parse::<std::net::IpAddr>().ok()) {
        let unsupported = match ip {
            std::net::IpAddr::V4(ip) => ip.is_link_local() || ip.is_multicast() || ip.is_unspecified() || ip.is_broadcast(),
            std::net::IpAddr::V6(ip) => ip.is_unicast_link_local() || ip.is_multicast() || ip.is_unspecified()
                || ip.to_ipv4_mapped().is_some_and(|v| v.is_link_local() || v.is_multicast() || v.is_unspecified() || v.is_broadcast()),
        };
        if unsupported {
            return Err("Endpoint address is not supported.".into());
        }
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

pub(crate) fn valid_identity(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 256
        && !matches!(value.trim(), "." | "..")
        && value.chars().all(|c| c.is_alphanumeric() || " :._-()[]".contains(c))
}

fn valid_display_name(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

fn valid_model(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 512 && !value.chars().any(char::is_control)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum EndpointRequest {
    List,
    Save { id: Option<String>, name: String, api_url: String, model: String },
    Delete { id: String },
    Discover { api_url: String },
    Status { ids: Vec<String> },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) api_url: String,
    pub(crate) model: String,
    pub(crate) models: Option<Vec<String>>,
    /// Declared in the profile's named `providers` mapping: usable, not editable from Iris.
    pub(crate) read_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointReply {
    pub(crate) bridge_available: bool,
    pub(crate) writable: bool,
    pub(crate) endpoints: Vec<Endpoint>,
    pub(crate) models: Vec<String>,
}

fn models(raw: Option<&Value>) -> Vec<String> {
    raw.and_then(Value::as_array).into_iter().flatten()
        .filter_map(Value::as_str).filter(|v| valid_model(v))
        .take(500).map(str::to_string).collect()
}

fn parse(raw: &Value) -> EndpointReply {
    let endpoints = raw.get("endpoints").and_then(Value::as_array).into_iter().flatten()
        .filter_map(|row| {
            let id = row.get("id")?.as_str()?;
            let name = row.get("name")?.as_str()?;
            let model = row.get("model")?.as_str()?;
            // The name is display text only. Named providers in the Hermes configuration may use
            // any punctuation there (a comma, for one), and rejecting it hides the endpoint.
            if !valid_identity(id) || !valid_display_name(name) || (!model.is_empty() && !valid_model(model)) { return None; }
            Some(Endpoint {
                id: id.into(), name: name.into(), model: model.into(),
                api_url: validate_url(row.get("api_url")?.as_str()?).ok()?,
                models: row.get("models").map(|v| models(Some(v))),
                read_only: row.get("read_only").and_then(Value::as_bool).unwrap_or(false),
            })
        }).collect();
    EndpointReply {
        bridge_available: true,
        writable: raw.get("writable").and_then(Value::as_bool).unwrap_or(false),
        endpoints, models: models(raw.get("models")),
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn custom_endpoints(
    state: State<'_, AppState>,
    agent_id: String,
    request: EndpointRequest,
) -> Result<EndpointReply, String> {
    let local = state.snapshot_config()?.host_for_agent(&agent_id).is_some_and(|(_, host)| crate::deploy::is_local_base_url(&host.base_url));
    let _guard = if local && matches!(&request, EndpointRequest::Save { .. } | EndpointRequest::Delete { .. }) {
        Some(state.local_model_lock.write().await)
    } else { None };
    request_endpoints(&state, agent_id, request).await
}

pub(crate) async fn request_endpoints(
    state: &AppState,
    agent_id: String,
    request: EndpointRequest,
) -> Result<EndpointReply, String> {
    let cfg = state.snapshot_config()?;
    if !cfg.agents.iter().any(|agent| agent.id == agent_id) {
        return Err("Unknown agent profile.".into());
    }
    let body = match request {
        EndpointRequest::List => json!({"action": "list"}),
        EndpointRequest::Save { id, name, api_url, model } => {
            if !valid_identity(&name) || !valid_model(&model) || id.as_deref().is_some_and(|v| !valid_identity(v)) {
                return Err("Enter a valid endpoint name and model ID.".into());
            }
            json!({"action":"save", "id":id, "name":name.trim(), "api_url":validate_url(&api_url)?, "model":model.trim()})
        }
        EndpointRequest::Delete { id } if valid_identity(&id) => json!({"action":"delete", "id":id}),
        EndpointRequest::Discover { api_url } => json!({"action":"discover", "api_url":validate_url(&api_url)?}),
        EndpointRequest::Status { ids } if ids.len() <= 100 && ids.iter().all(|id| valid_identity(id)) =>
            json!({"action":"status", "ids":ids}),
        _ => return Err("Invalid endpoint request.".into()),
    };
    let discovery = body.get("action").and_then(Value::as_str) == Some("discover");
    let raw = if let Some((link, profile)) = state.links.host_link_for_agent(&cfg, &agent_id) {
        match link.rpc_call(profile.as_deref(), &crate::native_gateway::bridge_method("custom_endpoints"),
            body, std::time::Duration::from_secs(20)).await {
            Ok(raw) => Some(raw),
            Err(err) if crate::native_gateway::is_method_not_found(&err) => None,
            Err(_) => return Err("Custom endpoint request failed on the gateway.".into()),
        }
    } else {
        match state.gateway.custom_endpoints_json(&cfg, &agent_id, &body).await {
            Ok(raw) => Some(raw),
            Err(err) if crate::provider_auth::is_bridge_absent(&err) => None,
            Err(_) => return Err("Custom endpoint request failed on the gateway.".into()),
        }
    };
    Ok(match raw {
        Some(raw) => {
            let field = if discovery { "models" } else { "endpoints" };
            if !raw.get(field).is_some_and(Value::is_array) {
                return Err("The gateway returned an invalid custom endpoint response.".into());
            }
            parse(&raw)
        }
        None => EndpointReply { bridge_available: false, writable: false, endpoints: vec![], models: vec![] },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_and_identity_fields_are_checked() {
        for url in ["http://user:pass@localhost/v1", "http://localhost/v1?key=x", "file:///tmp/file", "http://localhost/#x", "http://169.254.169.254/v1"] {
            assert!(validate_url(url).is_err());
        }
        assert_eq!(validate_url("http://127.0.0.1:8000/v1/").unwrap(), "http://127.0.0.1:8000/v1");
        assert!(valid_identity("custom:demo-model"));
        let response = parse(&json!({"endpoints":[
            {"id":"custom:demo","name":"Demo","model":"demo/a","api_url":"http://localhost:8000/v1","api_key":"hidden"},
            {"id":"custom:bad","name":"Bad","model":"demo/a","api_url":"https://user:secret@example.com"}
        ]}));
        assert_eq!(response.endpoints.len(), 1);
        assert!(!serde_json::to_string(&response).unwrap().contains("hidden"));
        let named = parse(&json!({"endpoints":[
            {"id":"lab-local","name":"Lab 35B (local GPU, trial)","model":"demo/a","api_url":"http://127.0.0.1:8002/v1","read_only":true},
            {"id":"lab-bad","name":"Bad\nname","model":"demo/a","api_url":"http://127.0.0.1:8003/v1"}
        ]}));
        assert_eq!(named.endpoints.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["lab-local"]);
    }

    #[test]
    fn model_options_decoder_keeps_safe_urls_and_aliases_without_rejecting_old_catalogs() {
        let options = crate::gateway::GatewayClient::parse_model_options_value(json!({
            "providers": [
                {"slug":"custom:demo","name":"Demo","api_url":"http://localhost:8080/v1",
                 "aliases":["custom:demo","demo",{"api_key":"hidden"},"../bad"]},
                {"slug":"custom:bad","name":"Bad","api_url":"https://user:secret@example.com","aliases":false},
                {"slug":"legacy","name":"Legacy"}
            ]
        })).unwrap();
        assert_eq!(options.providers[0].api_url.as_deref(), Some("http://localhost:8080/v1"));
        assert_eq!(options.providers[0].aliases, vec!["custom:demo", "demo"]);
        assert!(options.providers[1].api_url.is_none());
        assert!(options.providers[2].aliases.is_empty());
    }

    #[tokio::test]
    async fn legacy_requests_are_authenticated_profile_scoped_and_do_not_follow_redirects() {
        use crate::{config::IrisConfig, gateway::{GatewayClient, GatewayError}, secrets::MemorySecretStore};
        use std::sync::Arc;
        use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpListener};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            while !buf.windows(4).any(|window| window == b"\r\n\r\n") {
                let mut chunk = [0; 1024];
                let read = stream.read(&mut chunk).await.unwrap();
                assert!(read > 0);
                buf.extend_from_slice(&chunk[..read]);
            }
            let request = String::from_utf8_lossy(&buf);
            assert!(request.starts_with("POST /p/demo/api/iris/model/custom-endpoints "));
            assert!(request.to_ascii_lowercase().contains("authorization: bearer example-token"));
            stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: /unexpected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
            assert!(tokio::time::timeout(std::time::Duration::from_millis(200), listener.accept()).await.is_err());
        });
        let mut cfg = IrisConfig::default();
        cfg.hosts[0].base_url = format!("http://{addr}");
        cfg.agents[0].profile = Some("demo".into());
        let gateway = GatewayClient::new(Arc::new(MemorySecretStore::new().with_secret(
            cfg.hosts[0].secret_ref.clone(), "example-token",
        )));
        let result = gateway.custom_endpoints_json(&cfg, &cfg.agents[0].id, &json!({"action":"list"})).await;
        assert!(matches!(result, Err(GatewayError::Api { status: 302, .. })));
        server.await.unwrap();
    }
}
