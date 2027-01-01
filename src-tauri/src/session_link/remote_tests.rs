//! Unit and in-process TLS mock-server integration tests for remote native HTTPS/WSS transport.
//!
//! Exercises the real rustls TLS stack (both `reqwest` and `tokio-tungstenite`), ticket minting
//! via `POST /api/webapp/socket-ticket?socket=gateway`, `Sec-WebSocket-Protocol` subprotocol
//! redemption (`hermes-gateway-v1, hermes-gateway-ticket.<ticket>`), `X-Hermes-Session-Token`
//! REST auth, redirect refusal, HTTPS enforcement, 401/403/404/405 & TLS error handling,
//! multi-profile RPC multiplexing over one remote socket, and zero fallback to `:8642`.

use super::*;
use crate::config::{AgentConfig, HostConfig, HostTransportMode, IrisConfig, SessionConnection};
use crate::secrets::{MemorySecretStore, SecretStore};
use crate::session_link::ticket_client::{
    parse_remote_socket_ticket, remote_ws_url_from_base_url, remote_wss_connect_target,
    validate_remote_native_base_url, DialError, HostDialer, HttpTicketGrant, NativeHttpAuth,
    RemoteNativeDialer, REMOTE_SOCKET_TICKET_PATH, SESSION_TOKEN_HEADER,
};
use crate::workspace_settings::{create_host, update_host, HostInput};
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING};
use rustls_pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use std::collections::{HashMap, HashSet};
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::Message;

// ---------------------------------------------------------------------------------------
// Minimal ephemeral self-signed X.509 v3 DER certificate generator (ring P-256, zero static keys)
// ---------------------------------------------------------------------------------------

fn der_len(len: usize) -> Vec<u8> {
    if len < 0x80 {
        vec![len as u8]
    } else if len <= 0xFF {
        vec![0x81, len as u8]
    } else {
        vec![0x82, (len >> 8) as u8, (len & 0xFF) as u8]
    }
}

fn der_tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + 3 + content.len());
    out.push(tag);
    out.extend_from_slice(&der_len(content.len()));
    out.extend_from_slice(content);
    out
}

fn der_seq(parts: &[&[u8]]) -> Vec<u8> {
    let mut body = Vec::new();
    for p in parts {
        body.extend_from_slice(p);
    }
    der_tlv(0x30, &body)
}

fn der_set(parts: &[&[u8]]) -> Vec<u8> {
    let mut body = Vec::new();
    for p in parts {
        body.extend_from_slice(p);
    }
    der_tlv(0x31, &body)
}

fn der_oid(bytes: &[u8]) -> Vec<u8> {
    der_tlv(0x06, bytes)
}

fn der_int(bytes: &[u8]) -> Vec<u8> {
    der_tlv(0x02, bytes)
}

fn der_bit_string(unused_bits: u8, bytes: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(1 + bytes.len());
    body.push(unused_bits);
    body.extend_from_slice(bytes);
    der_tlv(0x03, &body)
}

fn der_octet_string(bytes: &[u8]) -> Vec<u8> {
    der_tlv(0x04, bytes)
}

fn der_explicit(tag_num: u8, inner: &[u8]) -> Vec<u8> {
    der_tlv(0xA0 | tag_num, inner)
}

struct TestTlsIdentity {
    cert_der: Vec<u8>,
    acceptor: TlsAcceptor,
    trusted_http: reqwest::Client,
    trusted_ws_connector: tokio_tungstenite::Connector,
    untrusted_http: reqwest::Client,
    untrusted_ws_connector: tokio_tungstenite::Connector,
}

fn generate_test_tls_identity() -> TestTlsIdentity {
    let rng = SystemRandom::new();
    let ca_pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
        .expect("generate ephemeral CA P-256 key");
    let ca_key =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, ca_pkcs8.as_ref(), &rng)
            .expect("parse ephemeral CA key");
    let leaf_pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
        .expect("generate ephemeral leaf P-256 key");
    let leaf_key =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, leaf_pkcs8.as_ref(), &rng)
            .expect("parse ephemeral leaf key");

    // OIDs
    let oid_ecdsa_sha256 = der_oid(&[0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02]);
    let oid_ec_public_key = der_oid(&[0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01]);
    let oid_prime256v1 = der_oid(&[0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07]);
    let oid_cn = der_oid(&[0x55, 0x04, 0x03]);
    let oid_basic_constraints = der_oid(&[0x55, 0x1D, 0x13]);
    let oid_key_usage = der_oid(&[0x55, 0x1D, 0x0F]);
    let oid_san = der_oid(&[0x55, 0x1D, 0x11]);
    let oid_eku = der_oid(&[0x55, 0x1D, 0x25]);
    let oid_server_auth = der_oid(&[0x2B, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01]);

    let sig_alg = der_seq(&[&oid_ecdsa_sha256]);
    let version = der_explicit(0, &der_int(&[2])); // v3
    let not_before = der_tlv(0x17, b"240101000000Z");
    let not_after = der_tlv(0x17, b"491231235959Z");
    let validity = der_seq(&[&not_before, &not_after]);
    let der_true = der_tlv(0x01, &[0xFF]);

    let make_name = |cn: &[u8]| {
        let cn_val = der_tlv(0x0C, cn);
        der_seq(&[&der_set(&[&der_seq(&[&oid_cn, &cn_val])])])
    };
    let make_spki = |kp: &EcdsaKeyPair| {
        der_seq(&[
            &der_seq(&[&oid_ec_public_key, &oid_prime256v1]),
            &der_bit_string(0, kp.public_key().as_ref()),
        ])
    };

    let ca_name = make_name(b"Iris Test Root CA");
    let leaf_name = make_name(b"localhost");

    // 1. Self-signed CA cert (BasicConstraints CA:TRUE, KeyUsage keyCertSign)
    let ca_bc = der_seq(&[
        &oid_basic_constraints,
        &der_true,
        &der_octet_string(&der_seq(&[&der_true])),
    ]);
    // bit 5 = keyCertSign (0x04), 2 unused bits
    let ca_ku = der_seq(&[
        &oid_key_usage,
        &der_true,
        &der_octet_string(&der_bit_string(2, &[0x04])),
    ]);
    let ca_exts = der_explicit(3, &der_seq(&[&ca_bc, &ca_ku]));
    let ca_tbs = der_seq(&[
        &version,
        &der_int(&[0x01]),
        &sig_alg,
        &ca_name,
        &validity,
        &ca_name,
        &make_spki(&ca_key),
        &ca_exts,
    ]);
    let ca_sig = ca_key.sign(&rng, &ca_tbs).expect("sign CA cert");
    let ca_cert_der = der_seq(&[&ca_tbs, &sig_alg, &der_bit_string(0, ca_sig.as_ref())]);

    // 2. End-entity leaf cert signed by CA (BasicConstraints CA:FALSE, KeyUsage digitalSignature,
    //    EKU serverAuth, SAN DNS:localhost + IP:127.0.0.1)
    let leaf_bc = der_seq(&[
        &oid_basic_constraints,
        &der_true,
        &der_octet_string(&der_seq(&[])),
    ]);
    // bit 0 = digitalSignature (0x80), 7 unused bits
    let leaf_ku = der_seq(&[
        &oid_key_usage,
        &der_true,
        &der_octet_string(&der_bit_string(7, &[0x80])),
    ]);
    let leaf_eku = der_seq(&[
        &oid_eku,
        &der_octet_string(&der_seq(&[&oid_server_auth])),
    ]);
    let san_dns_local = der_tlv(0x82, b"localhost");
    let san_dns_remote = der_tlv(0x82, b"remote-gw.test");
    let san_ip = der_tlv(0x87, &[127, 0, 0, 1]);
    let leaf_san = der_seq(&[
        &oid_san,
        &der_octet_string(&der_seq(&[&san_dns_local, &san_dns_remote, &san_ip])),
    ]);
    let leaf_exts = der_explicit(3, &der_seq(&[&leaf_bc, &leaf_ku, &leaf_eku, &leaf_san]));
    let leaf_tbs = der_seq(&[
        &version,
        &der_int(&[0x02]),
        &sig_alg,
        &ca_name,
        &validity,
        &leaf_name,
        &make_spki(&leaf_key),
        &leaf_exts,
    ]);
    let leaf_sig = ca_key.sign(&rng, &leaf_tbs).expect("sign leaf cert");
    let leaf_cert_der = der_seq(&[&leaf_tbs, &sig_alg, &der_bit_string(0, leaf_sig.as_ref())]);

    let server_config = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(
            vec![
                CertificateDer::from(leaf_cert_der),
                CertificateDer::from(ca_cert_der.clone()),
            ],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_pkcs8.as_ref().to_vec())),
        )
        .expect("build server rustls config");
    let acceptor = TlsAcceptor::from(Arc::new(server_config));

    let mut trusted_roots = rustls::RootCertStore::empty();
    trusted_roots
        .add(CertificateDer::from(ca_cert_der.clone()))
        .expect("add test root cert");
    let trusted_client_tls = Arc::new(
        rustls::ClientConfig::builder()
            .with_root_certificates(trusted_roots)
            .with_no_client_auth(),
    );
    let trusted_http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .add_root_certificate(
            reqwest::Certificate::from_der(&ca_cert_der).expect("reqwest cert from der"),
        )
        .build()
        .expect("build trusted test reqwest client");

    let empty_roots = rustls::RootCertStore::empty();
    let untrusted_client_tls = Arc::new(
        rustls::ClientConfig::builder()
            .with_root_certificates(empty_roots)
            .with_no_client_auth(),
    );
    let untrusted_http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("build untrusted test reqwest client");

    TestTlsIdentity {
        cert_der: ca_cert_der,
        acceptor,
        trusted_http,
        trusted_ws_connector: tokio_tungstenite::Connector::Rustls(trusted_client_tls),
        untrusted_http,
        untrusted_ws_connector: tokio_tungstenite::Connector::Rustls(untrusted_client_tls),
    }
}

// ---------------------------------------------------------------------------------------
// Prefixed stream to replay the peeked HTTP/1.1 upgrade head into tokio-tungstenite
// ---------------------------------------------------------------------------------------

struct PrefixedStream<S> {
    prefix: Vec<u8>,
    pos: usize,
    inner: S,
}

impl<S> PrefixedStream<S> {
    fn new(prefix: Vec<u8>, inner: S) -> Self {
        Self {
            prefix,
            pos: 0,
            inner,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for PrefixedStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.pos < self.prefix.len() {
            let remaining = &self.prefix[self.pos..];
            let take = remaining.len().min(buf.remaining());
            buf.put_slice(&remaining[..take]);
            self.pos += take;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for PrefixedStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

// ---------------------------------------------------------------------------------------
// In-process TLS mock remote Hermes webapp gateway
// ---------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RecordedHttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
}

#[derive(Debug, Clone)]
enum TicketFault {
    None,
    Status(u16),
    Redirect(u16, String),
}

#[derive(Debug, Clone)]
enum RestFault {
    None,
    Status(u16),
    Redirect(u16, String),
}

struct MockRemoteState {
    expected_token: String,
    ticket_fault: TicketFault,
    rest_fault: RestFault,
    ticket_seq: usize,
    unused_tickets: HashSet<String>,
    redeemed_tickets: Vec<String>,
    http_requests: Vec<RecordedHttpRequest>,
    ws_targets: Vec<String>,
    ws_protocols: Vec<String>,
    ws_connections: usize,
    rpc_calls: Vec<(String, Value)>,
    bridge_search_enabled: bool,
    bridge_approvals_installed: bool,
    status_gateway_running: bool,
    ws_subprotocol_override: Option<String>,
}

struct MockRemoteGateway {
    addr: std::net::SocketAddr,
    base_url: String,
    remote_hostname_url: String,
    tls: TestTlsIdentity,
    state: Arc<Mutex<MockRemoteState>>,
    ws_active_connections: Arc<AtomicUsize>,
    hangup_tx: tokio::sync::broadcast::Sender<()>,
    ws_push_tx: tokio::sync::broadcast::Sender<String>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for MockRemoteGateway {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl MockRemoteGateway {
    async fn start(expected_token: &str) -> Self {
        let tls = generate_test_tls_identity();
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let base_url = format!("https://127.0.0.1:{}", addr.port());
        let remote_hostname_url = format!("https://remote-gw.test:{}", addr.port());
        let state = Arc::new(Mutex::new(MockRemoteState {
            expected_token: expected_token.to_string(),
            ticket_fault: TicketFault::None,
            rest_fault: RestFault::None,
            ticket_seq: 0,
            unused_tickets: HashSet::new(),
            redeemed_tickets: Vec::new(),
            http_requests: Vec::new(),
            ws_targets: Vec::new(),
            ws_protocols: Vec::new(),
            ws_connections: 0,
            rpc_calls: Vec::new(),
            bridge_search_enabled: true,
            bridge_approvals_installed: true,
            status_gateway_running: true,
            ws_subprotocol_override: None,
        }));
        let (hangup_tx, _) = tokio::sync::broadcast::channel::<()>(16);
        let (ws_push_tx, _) = tokio::sync::broadcast::channel::<String>(64);
        let ws_active_connections = Arc::new(AtomicUsize::new(0));
        let acceptor = tls.acceptor.clone();
        let shared = Arc::clone(&state);
        let active_ws = Arc::clone(&ws_active_connections);
        let hup = hangup_tx.clone();
        let push_tx = ws_push_tx.clone();

        let task = tokio::spawn(async move {
            loop {
                let Ok((tcp, _)) = listener.accept().await else {
                    return;
                };
                let acceptor = acceptor.clone();
                let shared = Arc::clone(&shared);
                let active_ws = Arc::clone(&active_ws);
                let mut hup_rx = hup.subscribe();
                let mut push_rx = push_tx.subscribe();
                tokio::spawn(async move {
                    let Ok(mut stream) = acceptor.accept(tcp).await else {
                        return;
                    };
                    // Read HTTP/1.1 request head up to \r\n\r\n.
                    let mut head = Vec::new();
                    let mut buf = [0u8; 1024];
                    let header_end = loop {
                        let Ok(n) = stream.read(&mut buf).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        head.extend_from_slice(&buf[..n]);
                        if let Some(pos) = head.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                        if head.len() > 16 * 1024 {
                            return;
                        }
                    };
                    let head_str = String::from_utf8_lossy(&head[..header_end]);
                    let mut lines = head_str.lines();
                    let Some(request_line) = lines.next() else {
                        return;
                    };
                    let mut parts = request_line.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let target = parts.next().unwrap_or("").to_string();
                    let mut headers = HashMap::new();
                    for line in lines {
                        if let Some((k, v)) = line.split_once(':') {
                            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                        }
                    }

                    let is_ws = headers
                        .get("upgrade")
                        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));

                    if is_ws {
                        let offered_raw = headers
                            .get("sec-websocket-protocol")
                            .cloned()
                            .unwrap_or_default();
                        let (auth_ok, chosen_subproto) = {
                            let mut st = shared.lock().unwrap();
                            st.ws_targets.push(target.clone());
                            st.ws_protocols.push(offered_raw.clone());
                            let offered: Vec<&str> =
                                offered_raw.split(',').map(str::trim).collect();
                            let has_proto = offered.iter().any(|p| *p == PROTOCOL);
                            let ticket = offered
                                .iter()
                                .find_map(|p| p.strip_prefix("hermes-gateway-ticket."));
                            let ok = match (has_proto, ticket) {
                                (true, Some(tkt)) if st.unused_tickets.remove(tkt) => {
                                    st.redeemed_tickets.push(tkt.to_string());
                                    st.ws_connections += 1;
                                    true
                                }
                                _ => false,
                            };
                            (ok, st.ws_subprotocol_override.clone())
                        };
                        if !auth_ok {
                            let _ = stream
                                .write_all(
                                    b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                )
                                .await;
                            let _ = stream.shutdown().await;
                            return;
                        }
                        let prefixed = PrefixedStream::new(head, stream);
                        let accept = tokio_tungstenite::accept_hdr_async(
                            prefixed,
                            move |_req: &Request, mut resp: Response| {
                                let proto = chosen_subproto.as_deref().unwrap_or(PROTOCOL);
                                if !proto.is_empty() {
                                    resp.headers_mut().insert(
                                        "Sec-WebSocket-Protocol",
                                        proto.parse().expect("header"),
                                    );
                                }
                                Ok(resp)
                            },
                        );
                        let Ok(mut ws) = accept.await else {
                            return;
                        };
                        struct ActiveWsGuard(Arc<AtomicUsize>);
                        impl Drop for ActiveWsGuard {
                            fn drop(&mut self) {
                                self.0.fetch_sub(1, Ordering::SeqCst);
                            }
                        }
                        active_ws.fetch_add(1, Ordering::SeqCst);
                        let _ws_guard = ActiveWsGuard(Arc::clone(&active_ws));
                        loop {
                            tokio::select! {
                                incoming = ws.next() => {
                                    let Some(Ok(Message::Text(text))) = incoming else {
                                        return;
                                    };
                                    let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
                                        continue;
                                    };
                                    let Some(rpc_method) = frame.get("method").and_then(Value::as_str) else {
                                        continue;
                                    };
                                    let params = frame.get("params").cloned().unwrap_or(Value::Null);
                                    let id = frame.get("id").cloned().unwrap_or(Value::Null);
                                    let (bridge_search, bridge_approvals) = {
                                        let mut st = shared.lock().unwrap();
                                        st.rpc_calls.push((rpc_method.to_string(), params.clone()));
                                        (st.bridge_search_enabled, st.bridge_approvals_installed)
                                    };
                                    let answer = match rpc_method {
                                        "runtime.describe" => json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "capabilities": ["durable-admission-v1", "event-replay-v1", "client-identity-v1"],
                                                "session_create": { "sources": ["cli", "tui"], "parameters": ["cwd", "title", "client", "model", "provider", "reasoning"] },
                                            }
                                        }),
                                        "session.list" => {
                                            let profile = params.get("profile").and_then(Value::as_str).unwrap_or("default");
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "result": {
                                                    "profile": profile,
                                                    "sessions": [{ "session_id": format!("sess-{profile}"), "running": false }],
                                                }
                                            })
                                        }
                                        "session.create" => {
                                            let profile = params.get("profile").and_then(Value::as_str).unwrap_or("default");
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "result": {
                                                    "session_id": format!("remote-{profile}-1"),
                                                    "stored_session_id": format!("remote-{profile}-1"),
                                                    "running": false,
                                                    "last_sequence": 0,
                                                    "replay_epoch": "remote-epoch-1",
                                                    "revision": 1,
                                                    "execution_generation": 1,
                                                    "pending": [],
                                                    "prompts": [],
                                                }
                                            })
                                        }
                                        "session.attach" | "session.resume" => {
                                            let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("remote-s1");
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "result": {
                                                    "session_id": sid,
                                                    "stored_session_id": sid,
                                                    "running": false,
                                                    "last_sequence": 0,
                                                    "replay_epoch": "remote-epoch-1",
                                                    "revision": 1,
                                                    "execution_generation": 7,
                                                    "pending": [],
                                                    "prompts": [],
                                                }
                                            })
                                        }
                                        "plugin.iris-gateway-bridge.approvals" => {
                                            if bridge_approvals {
                                                json!({
                                                    "jsonrpc": "2.0",
                                                    "id": id,
                                                    "result": {
                                                        "bridge": {
                                                            "plugin_version": "0.12.0",
                                                            "fingerprint": "abcdef0123456789",
                                                            "self_update": true,
                                                        },
                                                        "pending": [],
                                                    }
                                                })
                                            } else {
                                                json!({
                                                    "jsonrpc": "2.0",
                                                    "id": id,
                                                    "error": { "code": -32601, "message": "method not found" }
                                                })
                                            }
                                        }
                                        "plugin.iris-gateway-bridge.session_search" => {
                                            if bridge_search {
                                                json!({
                                                    "jsonrpc": "2.0",
                                                    "id": id,
                                                    "result": {
                                                        "bridge": { "plugin_version": "0.12.0" },
                                                        "results": [{
                                                            "session_id": "remote-s1",
                                                            "title": "Remote Bridge Hit",
                                                            "snippet": "matched via bridge ws rpc",
                                                            "exact": true,
                                                        }],
                                                    }
                                                })
                                            } else {
                                                json!({
                                                    "jsonrpc": "2.0",
                                                    "id": id,
                                                    "error": { "code": -32601, "message": "method not found" }
                                                })
                                            }
                                        }
                                        "subagent.list" => json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "subagents": [{
                                                    "subagent_id": "sub-live-1",
                                                    "task": "Inspect remote logs",
                                                    "status": "running",
                                                    "started_at": 1735640000.0,
                                                }]
                                            }
                                        }),
                                        "plugin.iris-gateway-bridge.subagents_list" => json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "bridge": { "plugin_version": "0.12.0" },
                                                "subagents": [{
                                                    "subagent_id": "sub-hist-1",
                                                    "task": "Completed audit",
                                                    "status": "completed",
                                                    "started_at": 1735639000.0,
                                                    "ended_at": 1735639120.0,
                                                }]
                                            }
                                        }),
                                        "subagent.steer" => json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "status": "accepted",
                                                "subagent_id": params.get("subagent_id").and_then(Value::as_str).unwrap_or("sub-live-1"),
                                                "text": params.get("text").and_then(Value::as_str).unwrap_or(""),
                                            }
                                        }),
                                        "clarify.respond" => json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "status": "accepted",
                                                "prompt_id": params.get("prompt_id").and_then(Value::as_str).unwrap_or(""),
                                            }
                                        }),
                                        "prompt.submit" => json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "status": "accepted",
                                                "admission_id": "live-adm-1",
                                                "execution_generation": 7,
                                            }
                                        }),
                                        "session.interrupt" | "prompt.cancel" => json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "status": "interrupted",
                                                "cancelled": true,
                                            }
                                        }),
                                        _ => json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } }),
                                    };
                                    if ws.send(Message::text(answer.to_string())).await.is_err() {
                                        return;
                                    }
                                }
                                Ok(pushed) = push_rx.recv() => {
                                    if ws.send(Message::text(pushed)).await.is_err() {
                                        return;
                                    }
                                }
                                _ = hup_rx.recv() => {
                                    let _ = ws.close(None).await;
                                    return;
                                }
                            }
                        }
                    }

                    // HTTP/1.1 REST route
                    let response: Vec<u8> = {
                        let mut st = shared.lock().unwrap();
                        st.http_requests.push(RecordedHttpRequest {
                            method: method.clone(),
                            target: target.clone(),
                            headers: headers.clone(),
                        });
                        let token_ok = headers
                            .get(&SESSION_TOKEN_HEADER.to_ascii_lowercase())
                            .is_some_and(|v| v == &st.expected_token);

                        if method == "POST" && target == REMOTE_SOCKET_TICKET_PATH {
                            match st.ticket_fault.clone() {
                                TicketFault::Redirect(code, loc) => format!(
                                    "HTTP/1.1 {code} Redirect\r\nLocation: {loc}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                ).into_bytes(),
                                TicketFault::Status(code) => {
                                    let body = json!({ "detail": format!("forced {code}") }).to_string();
                                    format!(
                                        "HTTP/1.1 {code} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                        body.len()
                                    ).into_bytes()
                                }
                                TicketFault::None => {
                                    if !token_ok {
                                        let body = r#"{"detail":"invalid session token"}"#;
                                        format!(
                                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    } else {
                                        st.ticket_seq += 1;
                                        let tkt = format!("remote-tkt-{}", st.ticket_seq);
                                        st.unused_tickets.insert(tkt.clone());
                                        let body = json!({ "ticket": tkt, "expires_in": 30 }).to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    }
                                }
                            }
                        } else {
                            match st.rest_fault.clone() {
                                RestFault::Redirect(code, loc) => format!(
                                    "HTTP/1.1 {code} Redirect\r\nLocation: {loc}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                ).into_bytes(),
                                RestFault::Status(code) => {
                                    let body = json!({ "detail": format!("forced {code}") }).to_string();
                                    format!(
                                        "HTTP/1.1 {code} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                        body.len()
                                    ).into_bytes()
                                }
                                RestFault::None => {
                                    if !token_ok {
                                        let body = r#"{"detail":"invalid session token"}"#;
                                        format!(
                                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    } else if target.starts_with("/api/status") {
                                        let body = json!({
                                            "gateway_running": st.status_gateway_running,
                                            "overall": if st.status_gateway_running { "ok" } else { "offline" },
                                            "version": "0.14.0-remote",
                                            "profiles": ["work", "ops"],
                                        })
                                        .to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    } else if target.starts_with("/api/sessions/search") {
                                        let body = json!({
                                            "results": [{
                                                "session_id": "remote-s2",
                                                "title": "Remote Stock Search Hit",
                                                "snippet": "matched via stock /api/sessions/search",
                                            }],
                                        })
                                        .to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    } else if target.starts_with("/api/sessions") {
                                        let archived_only = target.contains("archived=only");
                                        let sessions = if archived_only {
                                            json!([])
                                        } else {
                                            json!([{
                                                "id": "remote-s1",
                                                "title": "Remote Session",
                                                "source": "tui",
                                                "started_at": 1735640000.0,
                                                "last_active": 1735640100.0,
                                                "target": target,
                                            }])
                                        };
                                        let body = json!({
                                            "sessions": sessions,
                                            "total": if archived_only { 0 } else { 1 },
                                            "limit": 100,
                                            "offset": 0,
                                            "has_more": false,
                                        })
                                        .to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    } else if target.starts_with("/api/cron/jobs/") && target.contains("/runs") {
                                        let body = json!({
                                            "runs": [{
                                                "id": "sess-cron-remote-1",
                                                "started_at": 1735640000.0,
                                                "ended_at": 1735640012.0,
                                                "is_active": false,
                                            }]
                                        })
                                        .to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    } else if target.starts_with("/api/iris/fs/read") {
                                        let body = b"hello from remote workspace";
                                        let mut out = format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                            body.len()
                                        ).into_bytes();
                                        out.extend_from_slice(body);
                                        out
                                    } else if target.starts_with("/api/iris/fs/tree") {
                                        let body = json!({
                                            "path": "/srv/app",
                                            "name": "app",
                                            "entries": [{
                                                "name": "README.md",
                                                "path": "/srv/app/README.md",
                                                "kind": "file",
                                                "size": 27,
                                            }],
                                            "truncated": false,
                                        })
                                        .to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    } else if target.starts_with("/api/iris/attachments/capabilities") {
                                        let body = json!({
                                            "bridge": { "plugin_version": "0.12.0" },
                                            "uploads": { "enabled": true, "max_bytes": 10_485_760 },
                                            "files": true,
                                            "vision": true,
                                        })
                                        .to_string();
                                        format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    } else {
                                        let body = r#"{"detail":"not found"}"#;
                                        format!(
                                            "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                            body.len()
                                        ).into_bytes()
                                    }
                                }
                            }
                        }
                    };
                    let _ = stream.write_all(&response).await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        Self {
            addr,
            base_url,
            remote_hostname_url,
            tls,
            state,
            ws_active_connections,
            hangup_tx,
            ws_push_tx,
            task,
        }
    }

    fn remote_https_client(&self) -> reqwest::Client {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .add_root_certificate(
                reqwest::Certificate::from_der(&self.tls.cert_der).expect("reqwest cert from der"),
            )
            .resolve("remote-gw.test", self.addr)
            .build()
            .expect("build remote-hostname test reqwest client")
    }

    fn trusted_dialer(
        &self,
        secret_ref: &str,
        secrets: Arc<dyn SecretStore>,
    ) -> Arc<RemoteNativeDialer> {
        Arc::new(RemoteNativeDialer::with_test_tls(
            self.base_url.clone(),
            secret_ref.to_string(),
            secrets,
            self.tls.trusted_http.clone(),
            self.tls.trusted_ws_connector.clone(),
        ))
    }

    fn untrusted_dialer(
        &self,
        secret_ref: &str,
        secrets: Arc<dyn SecretStore>,
    ) -> Arc<RemoteNativeDialer> {
        Arc::new(RemoteNativeDialer::with_test_tls(
            self.base_url.clone(),
            secret_ref.to_string(),
            secrets,
            self.tls.untrusted_http.clone(),
            self.tls.untrusted_ws_connector.clone(),
        ))
    }
}

async fn spawn_canary_http_server() -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind canary");
    let addr = listener.local_addr().expect("canary addr");
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            hits_clone.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"status\":\"ok\"}",
                )
                .await;
        }
    });
    (format!("http://{addr}"), hits, task)
}

// ---------------------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------------------

#[test]
fn remote_native_url_validation_requires_https_and_rejects_bad_urls() {
    assert_eq!(
        validate_remote_native_base_url("https://gateway.example:9120/").unwrap(),
        "https://gateway.example:9120"
    );
    assert_eq!(
        validate_remote_native_base_url("https://gateway.example/hermes/").unwrap(),
        "https://gateway.example/hermes"
    );
    assert_eq!(
        remote_ws_url_from_base_url("https://gateway.example:9120/").unwrap(),
        "wss://gateway.example:9120/api/ws"
    );
    assert_eq!(
        remote_ws_url_from_base_url("https://gateway.example/hermes").unwrap(),
        "wss://gateway.example/hermes/api/ws"
    );
    assert_eq!(
        remote_wss_connect_target("wss://gateway.example/api/ws").unwrap(),
        "gateway.example:443"
    );
    assert_eq!(
        remote_wss_connect_target("wss://gateway.example:9120/hermes/api/ws").unwrap(),
        "gateway.example:9120"
    );
    assert_eq!(
        remote_wss_connect_target("wss://[::1]:9120/api/ws").unwrap(),
        "[::1]:9120"
    );

    // Plain http:// MUST be refused for remote native credentials.
    let err = validate_remote_native_base_url("http://gateway.example:9120").unwrap_err();
    assert!(err.contains("https://"), "{err}");

    // Bad schemes, userinfo, queries, fragments, and empty URLs are refused.
    let unencrypted_ws_scheme = ["w", "s://"].concat();
    let bad_ws_base = format!("{unencrypted_ws_scheme}gateway.example:9120");
    for bad in [
        "",
        bad_ws_base.as_str(),
        "wss://gateway.example:9120",
        "https://user:pass@gateway.example:9120",
        "https://gateway.example:9120?token=secret",
        "https://gateway.example:9120#frag",
    ] {
        assert!(
            validate_remote_native_base_url(bad).is_err(),
            "expected refusal for {bad:?}"
        );
    }

    // WS target validator refuses unencrypted WebSocket schemes and query strings (session token must never be in WS URL).
    let bad_ws_target = format!("{unencrypted_ws_scheme}gateway.example:9120/api/ws");
    assert!(remote_wss_connect_target(&bad_ws_target).is_err());
    assert!(remote_wss_connect_target("wss://gateway.example/api/ws?token=secret").is_err());
}

#[test]
fn parse_remote_socket_ticket_validates_and_never_leaks_secret() {
    let (ticket, exp) =
        parse_remote_socket_ticket(br#"{"ticket":"tkt_Abc-123.xyz","expires_in":30}"#).unwrap();
    assert_eq!(ticket, "tkt_Abc-123.xyz");
    assert_eq!(exp, 30);

    // Malformed tickets (header injection / whitespace / empty) are rejected without echoing them.
    for bad in [
        br#"{"ticket":""}"#.as_slice(),
        br#"{"ticket":"SECRET_VAL, injected"}"#.as_slice(),
        br#"{"ticket":"SECRET_VAL\r\nX-Evil: 1"}"#.as_slice(),
        br#"not-json SECRET_VAL"#.as_slice(),
    ] {
        let err = parse_remote_socket_ticket(bad).unwrap_err();
        assert!(!err.contains("SECRET_VAL"), "ticket leaked in error: {err}");
    }

    // Debug representations never expose token/ticket credentials.
    let auth = NativeHttpAuth::SessionToken("SUPER_SECRET_TOKEN".to_string());
    assert!(!format!("{auth:?}").contains("SUPER_SECRET_TOKEN"));
    let http_grant =
        HttpTicketGrant::session_token("https://gateway.example".into(), "SUPER_SECRET_TOKEN".into());
    assert!(!format!("{http_grant:?}").contains("SUPER_SECRET_TOKEN"));
}

#[test]
fn workspace_settings_rejects_plain_http_for_remote_native_and_rotates_secret_ref_on_url_change() {
    let mut cfg = IrisConfig::default();

    // Plain http:// remote host with sessionConnection: native is rejected at config validation.
    let err = create_host(
        &mut cfg,
        &HostInput {
            name: "Remote Plain".into(),
            base_url: "http://remote.example:9120".into(),
            session_connection: Some("native".into()),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(
        err.fields
            .iter()
            .any(|f| f.field == "baseUrl" && f.message.contains("https://")),
        "{err:?}"
    );

    // Valid https:// remote native host is accepted and gets RemoteNative transport mode.
    let host_id = create_host(
        &mut cfg,
        &HostInput {
            name: "Remote Native".into(),
            base_url: "https://remote-a.example:9120".into(),
            session_connection: Some("native".into()),
            ..Default::default()
        },
    )
    .expect("create https remote native host");
    let before = cfg.hosts.iter().find(|h| h.id == host_id).unwrap().clone();
    assert_eq!(before.session_connection, SessionConnection::Native);
    assert_eq!(before.transport_mode(), HostTransportMode::RemoteNative);
    assert!(!before.uses_legacy_http_api());

    // Changing the host URL rotates secret_ref so the old token is never sent to the new URL.
    update_host(
        &mut cfg,
        &host_id,
        &HostInput {
            name: "Remote Native".into(),
            base_url: "https://remote-b.example:9120".into(),
            session_connection: Some("native".into()),
            ..Default::default()
        },
    )
    .expect("update remote native URL");
    let after = cfg.hosts.iter().find(|h| h.id == host_id).unwrap();
    assert_ne!(before.secret_ref, after.secret_ref);
    assert!(after.secret_ref.contains("https://remote-b.example:9120"));

    // Existing remote host with `auto` keeps LegacyHttpApi for backward compatibility.
    let legacy_id = create_host(
        &mut cfg,
        &HostInput {
            name: "Legacy Remote".into(),
            base_url: "https://legacy.example:8642".into(),
            session_connection: Some("auto".into()),
            ..Default::default()
        },
    )
    .expect("create legacy remote host");
    let legacy = cfg.hosts.iter().find(|h| h.id == legacy_id).unwrap();
    assert_eq!(legacy.transport_mode(), HostTransportMode::LegacyHttpApi);
    assert!(legacy.uses_legacy_http_api());
}

// ---------------------------------------------------------------------------------------
// End-to-end TLS mock-server integration tests
// ---------------------------------------------------------------------------------------

#[tokio::test]
async fn remote_native_full_handshake_mints_ticket_redeems_subprotocol_and_multiplexes_profiles() {
    let token = "session-token-valid-123";
    let gw = MockRemoteGateway::start(token).await;
    let secrets = Arc::new(MemorySecretStore::new().with_secret("iris:host:remote", token));
    let dialer = gw.trusted_dialer("iris:host:remote", secrets);

    let (tx, _rx) = broadcast::channel(32);
    let host_link = Arc::new(HostLink::new(
        "host-remote",
        None,
        EventEmitter::for_channel(tx),
        dialer,
    ));

    // 1. Multi-profile JSON-RPC over ONE shared remote WSS connection.
    let root_list = host_link
        .rpc_call(None, "session.list", json!({ "scope": "live" }), Duration::from_secs(5))
        .await
        .expect("root profile rpc");
    let work_list = host_link
        .rpc_call(
            Some("work"),
            "session.list",
            json!({ "scope": "live" }),
            Duration::from_secs(5),
        )
        .await
        .expect("work profile rpc");
    let ops_list = host_link
        .rpc_call(
            Some("ops"),
            "session.list",
            json!({ "scope": "live" }),
            Duration::from_secs(5),
        )
        .await
        .expect("ops profile rpc");

    assert_eq!(root_list["profile"], "default");
    assert_eq!(work_list["profile"], "work");
    assert_eq!(ops_list["profile"], "ops");

    // 2. REST native_http calls send X-Hermes-Session-Token (never X-Hermes-Gateway-Ticket).
    let status_resp = host_link
        .native_http(
            &gw.tls.trusted_http,
            reqwest::Method::GET,
            "/api/status",
            None,
            None,
            None,
            Duration::from_secs(5),
        )
        .await
        .expect("remote native /api/status");
    assert_eq!(status_resp.status, 200);
    assert!(status_resp.body.contains("0.14.0-remote"));

    let sessions_resp = host_link
        .native_http(
            &gw.tls.trusted_http,
            reqwest::Method::GET,
            "/api/sessions?profile=work&limit=50",
            Some("work"),
            None,
            None,
            Duration::from_secs(5),
        )
        .await
        .expect("remote native /api/sessions?profile=work");
    assert_eq!(sessions_resp.status, 200);

    // Verify wire contract invariants!
    let st = gw.state.lock().unwrap();
    // Exactly ONE socket-ticket minted and ONE WS connection opened for all 3 profiles.
    assert_eq!(st.ws_connections, 1);
    assert_eq!(st.redeemed_tickets, vec!["remote-tkt-1"]);
    // WebSocket URL NEVER carries the session token or ticket.
    assert_eq!(st.ws_targets, vec!["/api/ws"]);
    assert!(!st.ws_targets[0].contains(token));
    assert!(!st.ws_targets[0].contains("remote-tkt-1"));
    // Subprotocol carried hermes-gateway-v1 and hermes-gateway-ticket.<ticket>.
    assert_eq!(
        st.ws_protocols[0],
        format!("{PROTOCOL}, hermes-gateway-ticket.remote-tkt-1")
    );
    // Ticket minting POSTed to /api/webapp/socket-ticket?socket=gateway with X-Hermes-Session-Token.
    let ticket_req = st
        .http_requests
        .iter()
        .find(|r| r.method == "POST" && r.target == REMOTE_SOCKET_TICKET_PATH)
        .expect("socket-ticket POST recorded");
    assert_eq!(
        ticket_req
            .headers
            .get(&SESSION_TOKEN_HEADER.to_ascii_lowercase())
            .map(String::as_str),
        Some(token)
    );
    // REST calls carried X-Hermes-Session-Token and NEVER X-Hermes-Gateway-Ticket.
    let status_req = st
        .http_requests
        .iter()
        .find(|r| r.method == "GET" && r.target == "/api/status")
        .expect("status GET recorded");
    assert_eq!(
        status_req
            .headers
            .get(&SESSION_TOKEN_HEADER.to_ascii_lowercase())
            .map(String::as_str),
        Some(token)
    );
    assert!(!status_req.headers.contains_key("x-hermes-gateway-ticket"));

    // RPC calls: root omitted "profile", named profiles included "profile".
    let list_calls: Vec<&Value> = st
        .rpc_calls
        .iter()
        .filter(|(m, _)| m == "session.list")
        .map(|(_, p)| p)
        .collect();
    assert_eq!(list_calls.len(), 3);
    assert!(list_calls[0].get("profile").is_none());
    assert_eq!(list_calls[1]["profile"], "work");
    assert_eq!(list_calls[2]["profile"], "ops");
}

#[tokio::test]
async fn remote_native_refuses_plain_http_without_sending_token_or_falling_back() {
    let (canary_url, canary_hits, canary_task) = spawn_canary_http_server().await;
    let secrets = Arc::new(
        MemorySecretStore::new().with_secret("iris:host:plain", "never-send-over-http"),
    );
    let dialer = Arc::new(RemoteNativeDialer::new(
        canary_url.clone(),
        "iris:host:plain".into(),
        secrets,
    ));

    // Must refuse both WS dial and HTTP mint BEFORE touching the network.
    let ws_err = dialer.dial_ws().await.unwrap_err();
    assert!(matches!(ws_err, DialError::Refused(_)), "{ws_err:?}");
    assert!(ws_err.message().contains("https://"), "{ws_err}");
    assert!(!ws_err.message().contains("never-send-over-http"));

    let http_err = dialer.mint_http(None).await.unwrap_err();
    assert!(matches!(http_err, DialError::Refused(_)), "{http_err:?}");
    assert!(http_err.message().contains("https://"), "{http_err}");

    // Zero bytes sent over cleartext HTTP.
    assert_eq!(canary_hits.load(Ordering::SeqCst), 0);
    // probe_succeeded() stays true so HostLink never falls back to :8642.
    assert!(dialer.probe_succeeded());

    canary_task.abort();
}

#[tokio::test]
async fn remote_native_refuses_redirects_without_following_or_leaking_token() {
    let token = "session-token-no-leak";
    let gw = MockRemoteGateway::start(token).await;
    let (canary_url, canary_hits, canary_task) = spawn_canary_http_server().await;
    let secrets = Arc::new(MemorySecretStore::new().with_secret("iris:host:remote", token));
    let dialer = gw.trusted_dialer("iris:host:remote", secrets);

    // 1. Redirect on POST /api/webapp/socket-ticket?socket=gateway
    {
        let mut st = gw.state.lock().unwrap();
        st.ticket_fault = TicketFault::Redirect(307, format!("{canary_url}/steal-ticket"));
        st.rest_fault = RestFault::Redirect(302, format!("{canary_url}/steal-rest"));
    }

    let ws_err = dialer.dial_ws().await.unwrap_err();
    assert!(matches!(ws_err, DialError::Refused(_)), "{ws_err:?}");
    assert!(
        ws_err.message().to_ascii_lowercase().contains("redirect"),
        "{ws_err}"
    );
    assert!(!ws_err.message().contains(token));

    // 2. Redirect on native_http REST route
    let (tx, _rx) = broadcast::channel(8);
    let host_link = Arc::new(HostLink::new(
        "host-remote",
        None,
        EventEmitter::for_channel(tx),
        dialer,
    ));
    let rest_err = host_link
        .native_http(
            &gw.tls.trusted_http,
            reqwest::Method::GET,
            "/api/status",
            None,
            None,
            None,
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
    assert!(
        rest_err.to_string().to_ascii_lowercase().contains("redirect"),
        "{rest_err}"
    );

    // Canary redirect target MUST receive 0 requests (token never forwarded).
    assert_eq!(canary_hits.load(Ordering::SeqCst), 0);
    canary_task.abort();
}

#[tokio::test]
async fn remote_native_handles_401_and_403_invalid_session_token_cleanly() {
    let gw = MockRemoteGateway::start("expected-good-token").await;
    let secrets =
        Arc::new(MemorySecretStore::new().with_secret("iris:host:remote", "wrong-expired-token"));
    let dialer = gw.trusted_dialer("iris:host:remote", secrets);

    // 401 on socket-ticket
    let err_401 = dialer.dial_ws().await.unwrap_err();
    assert!(matches!(err_401, DialError::Refused(_)), "{err_401:?}");
    assert!(err_401.message().contains("401"), "{err_401}");
    assert!(!err_401.message().contains("wrong-expired-token"));

    // 403 on socket-ticket
    gw.state.lock().unwrap().ticket_fault = TicketFault::Status(403);
    let err_403 = dialer.dial_ws().await.unwrap_err();
    assert!(matches!(err_403, DialError::Refused(_)), "{err_403:?}");
    assert!(err_403.message().contains("403"), "{err_403}");

    // 401 on native_http does NOT retry unnecessarily and returns Refused with status 401.
    let (tx, _rx) = broadcast::channel(8);
    let host_link = Arc::new(HostLink::new(
        "host-remote",
        None,
        EventEmitter::for_channel(tx),
        dialer,
    ));
    let before_reqs = gw.state.lock().unwrap().http_requests.len();
    let rest_err = host_link
        .native_http(
            &gw.tls.trusted_http,
            reqwest::Method::GET,
            "/api/status",
            None,
            None,
            None,
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
    let after_reqs = gw.state.lock().unwrap().http_requests.len();
    assert_eq!(after_reqs - before_reqs, 1, "401 session token must not loop");
    match rest_err {
        LinkError::Refused { reason, data } => {
            assert!(reason.contains("401"), "{reason}");
            assert_eq!(data["status"], 401);
        }
        other => panic!("expected LinkError::Refused, got {other:?}"),
    }
}

#[tokio::test]
async fn remote_native_handles_404_and_405_webapp_disabled_with_guidance() {
    let token = "valid-token";
    let gw = MockRemoteGateway::start(token).await;
    let secrets = Arc::new(MemorySecretStore::new().with_secret("iris:host:remote", token));
    let dialer = gw.trusted_dialer("iris:host:remote", secrets);

    for code in [404u16, 405u16] {
        gw.state.lock().unwrap().ticket_fault = TicketFault::Status(code);
        let err = dialer.dial_ws().await.unwrap_err();
        assert!(matches!(err, DialError::Refused(_)), "{err:?}");
        assert!(
            err.message().contains("webapp.enabled: true") && err.message().contains("HTTP API"),
            "expected actionable webapp/HTTP API guidance for {code}, got: {err}"
        );
    }

    // Also verify /api/status 404/405 via native_http gives the same actionable guidance.
    let (tx, _rx) = broadcast::channel(8);
    let host_link = Arc::new(HostLink::new(
        "host-remote",
        None,
        EventEmitter::for_channel(tx),
        dialer,
    ));
    for code in [404u16, 405u16] {
        gw.state.lock().unwrap().rest_fault = RestFault::Status(code);
        let err = host_link
            .native_http(
                &gw.tls.trusted_http,
                reqwest::Method::GET,
                "/api/status",
                None,
                None,
                None,
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("webapp.enabled: true") && msg.contains("HTTP API"),
            "expected guidance for status {code}, got: {msg}"
        );
    }
}

#[tokio::test]
async fn remote_native_handles_tls_untrusted_cert_without_hanging_sibling_hosts() {
    let token = "valid-token";
    let broken_gw = MockRemoteGateway::start(token).await;
    let healthy_gw = MockRemoteGateway::start(token).await;

    let secrets = Arc::new(
        MemorySecretStore::new()
            .with_secret("iris:host:broken", token)
            .with_secret("iris:host:healthy", token),
    );
    let broken_dialer = broken_gw.untrusted_dialer("iris:host:broken", Arc::clone(&secrets) as Arc<dyn SecretStore>);
    let healthy_dialer = healthy_gw.trusted_dialer("iris:host:healthy", secrets);

    let (tx, _rx) = broadcast::channel(16);
    let broken_link = Arc::new(HostLink::new(
        "host-broken",
        None,
        EventEmitter::for_channel(tx.clone()),
        broken_dialer,
    ));
    let healthy_link = Arc::new(HostLink::new(
        "host-healthy",
        None,
        EventEmitter::for_channel(tx),
        healthy_dialer,
    ));

    // Run both hosts concurrently: TLS failure on broken host must fail cleanly and never block healthy sibling.
    let (broken_res, healthy_res) = tokio::join!(
        broken_link.ensure_connected(),
        healthy_link.rpc_call(
            Some("work"),
            "session.list",
            json!({ "scope": "live" }),
            Duration::from_secs(5),
        )
    );

    let err = broken_res.unwrap_err();
    match &err {
        LinkError::Refused { reason, .. } => {
            assert!(
                reason.to_ascii_lowercase().contains("tls")
                    || reason.to_ascii_lowercase().contains("certificate"),
                "expected TLS verification error, got: {reason}"
            );
        }
        other => panic!("expected LinkError::Refused for TLS failure, got {other:?}"),
    }
    let ok = healthy_res.expect("healthy sibling remote host must succeed");
    assert_eq!(ok["profile"], "work");
}

#[tokio::test]
async fn remote_native_reconnect_mints_fresh_single_use_ticket() {
    let token = "valid-token";
    let gw = MockRemoteGateway::start(token).await;
    let secrets = Arc::new(MemorySecretStore::new().with_secret("iris:host:remote", token));
    let dialer = gw.trusted_dialer("iris:host:remote", secrets);

    let (tx, _rx) = broadcast::channel(32);
    let host_link = Arc::new(HostLink::new(
        "host-remote",
        None,
        EventEmitter::for_channel(tx),
        dialer,
    ));

    // Initial connect redeems ticket #1.
    host_link.ensure_connected().await.expect("initial connect");
    assert_eq!(gw.state.lock().unwrap().redeemed_tickets, vec!["remote-tkt-1"]);

    // Drop the remote WebSocket; recovery must mint and redeem a brand-new single-use ticket #2.
    let _ = gw.hangup_tx.send(());
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if gw.state.lock().unwrap().redeemed_tickets.len() >= 2 && host_link.is_connected() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "remote host did not reconnect with a fresh ticket in time; redeemed={:?}",
            gw.state.lock().unwrap().redeemed_tickets
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    assert_eq!(
        gw.state.lock().unwrap().redeemed_tickets,
        vec!["remote-tkt-1", "remote-tkt-2"]
    );
    // RPC continues working smoothly on the reconnected socket.
    let res = host_link
        .rpc_call(Some("work"), "session.list", json!({}), Duration::from_secs(5))
        .await
        .expect("rpc after reconnect");
    assert_eq!(res["profile"], "work");
    host_link.shutdown();
}

#[tokio::test]
async fn remote_native_zero_fallback_to_8642_on_failure() {
    let token = "valid-token";
    let gw = MockRemoteGateway::start(token).await;
    gw.state.lock().unwrap().ticket_fault = TicketFault::Status(404);
    gw.state.lock().unwrap().rest_fault = RestFault::Status(404);

    let (canary_url, canary_hits, canary_task) = spawn_canary_http_server().await;
    let dir = tempfile::tempdir().expect("tempdir");
    let mut state = crate::media_stream::tests::fixture(&dir, &canary_url);

    // Configure a non-loopback host with sessionConnection: native.
    // Even though the remote native endpoint fails with 404, Iris must NEVER fall back to :8642.
    let mut cfg = IrisConfig::default();
    cfg.hosts = vec![HostConfig {
        id: "host-remote-native".into(),
        name: "Remote Native".into(),
        base_url: "https://remote-gw.example:9120".into(),
        secret_ref: "iris:host:remote-native".into(),
        hermes_home: None,
        gateway_restart_command: None,
        gateway_restart_timeout_secs: None,
        session_connection: SessionConnection::Native,
    }];
    cfg.agents = vec![AgentConfig {
        id: "agent-remote-native".into(),
        host_id: "host-remote-native".into(),
        profile: Some("work".into()),
        name: "Remote Work".into(),
        color: "#10b981".into(),
        default_project: None,
    }];
    assert_eq!(
        cfg.host_transport_mode("host-remote-native"),
        HostTransportMode::RemoteNative
    );
    assert!(!cfg.host_uses_legacy_http_api("host-remote-native"));
    assert!(!cfg.agent_uses_legacy_http_api("agent-remote-native"));

    let secrets = Arc::new(MemorySecretStore::new().with_secret("iris:host:remote-native", token));
    let dialer = gw.trusted_dialer("iris:host:remote-native", secrets);
    state.links = Arc::new(SessionLinks::with_spec_dialer_factory(
        EventEmitter::for_channel(state.web_events.clone()),
        Arc::new(move |spec| {
            assert_eq!(spec.transport_mode, HostTransportMode::RemoteNative);
            Arc::clone(&dialer) as Arc<dyn HostDialer>
        }),
    ));

    // create_session returns Err (NOT Ok(None) fallback to legacy HTTP API!).
    let req = crate::gateway::CreateSessionRequest {
        cwd: None,
        title: Some("Should Not Fallback".into()),
        model: None,
        provider: None,
        source: None,
        system_prompt: None,
    };
    let err = create_session(&state, &cfg, "agent-remote-native", &req)
        .await
        .expect_err("failing RemoteNative host must error, never return Ok(None) fallback");
    assert!(
        err.contains("webapp.enabled: true") && err.contains("HTTP API"),
        "{err}"
    );

    // Health check stays in native mode (returns Some(offline), never None fallback).
    let health = crate::native_gateway::host_health_native(&state, &cfg, "host-remote-native")
        .await
        .expect("RemoteNative health must stay on native transport");
    assert!(!health.online);
    assert!(health
        .error
        .as_deref()
        .is_some_and(|e| e.contains("webapp.enabled: true")));

    // Statuses report session mode (never silently flipped to api).
    let statuses = state.links.statuses(&cfg);
    assert_eq!(statuses[0].mode, "session");
    assert_eq!(statuses[0].state, "refused");
    assert!(statuses[0].refused);

    // Legacy HTTP canary received 0 requests.
    assert_eq!(canary_hits.load(Ordering::SeqCst), 0);
    canary_task.abort();
}

// ---------------------------------------------------------------------------------------
// Plan Step 2/3 tests: full RemoteNative data-plane parity, remote workspace files,
// mode-aware Test connection handshake, and strict local-only OS isolation
// ---------------------------------------------------------------------------------------

fn remote_native_fixture_config(base_url: &str, hermes_home: Option<String>) -> IrisConfig {
    let mut cfg = IrisConfig::default();
    cfg.hosts = vec![HostConfig {
        id: "host-remote-native".into(),
        name: "Remote Native".into(),
        base_url: base_url.to_string(),
        secret_ref: "iris:host:remote-native".into(),
        hermes_home,
        gateway_restart_command: Some("echo should-never-run".into()),
        gateway_restart_timeout_secs: None,
        session_connection: SessionConnection::Native,
    }];
    cfg.agents = vec![AgentConfig {
        id: "agent-remote-work".into(),
        host_id: "host-remote-native".into(),
        profile: Some("work".into()),
        name: "Remote Work".into(),
        color: "#10b981".into(),
        default_project: None,
    }];
    cfg
}

#[tokio::test]
async fn remote_native_data_plane_full_parity_sessions_search_subagents_clarify_compaction_and_job_runs() {
    let token = "remote-parity-token-123";
    let gw = MockRemoteGateway::start(token).await;
    let (canary_url, canary_hits, canary_task) = spawn_canary_http_server().await;

    let dir = tempfile::tempdir().expect("tempdir");
    let mut state = crate::media_stream::tests::fixture(&dir, &canary_url);
    let cfg = remote_native_fixture_config(&gw.remote_hostname_url, None);
    crate::config::save_config(&state.config_path, &cfg).expect("save fixture config");
    *state.config.write().unwrap() = cfg.clone();

    let secrets: Arc<dyn SecretStore> =
        Arc::new(MemorySecretStore::new().with_secret("iris:host:remote-native", token));
    state.gateway = Arc::new(crate::gateway::GatewayClient::with_test_http(
        Arc::clone(&secrets),
        gw.remote_https_client(),
    ));
    let dialer = gw.trusted_dialer("iris:host:remote-native", Arc::clone(&secrets));
    state.links = Arc::new(SessionLinks::with_spec_dialer_factory(
        EventEmitter::for_channel(state.web_events.clone()),
        Arc::new(move |spec| {
            assert_eq!(spec.transport_mode, HostTransportMode::RemoteNative);
            Arc::clone(&dialer) as Arc<dyn HostDialer>
        }),
    ));
    let mut events_rx = state.web_events.subscribe();

    // 1. Sessions list over native-http (`X-Hermes-Session-Token` + `?profile=work`).
    let page = crate::native_gateway::list_sessions_native(
        &state,
        &cfg,
        "agent-remote-work",
        &crate::gateway::SessionListQuery::default(),
    )
    .await
    .expect("list_sessions_native")
    .expect("RemoteNative must use native_gateway");
    assert_eq!(page.sessions.len(), 1);
    assert_eq!(page.sessions[0].id, "remote-s1");

    // 2. Live session attach (`session.resume`) over the remote WSS HostLink.
    let link = state
        .links
        .link(&cfg, "agent-remote-work")
        .expect("RemoteNative link");
    link.watch(Some("remote-s1"))
        .await
        .expect("watch remote session");

    // 3. Ctrl+K message search: WS bridge RPC fast path, then stock `/api/sessions/search` fallback.
    let bridge_search =
        crate::native_gateway::search_messages(&state, &cfg, "agent-remote-work", "remote phrase")
            .await
            .expect("bridge search_messages");
    assert!(bridge_search.supported);
    assert_eq!(bridge_search.hits.len(), 1);
    assert_eq!(bridge_search.hits[0].session_id, "remote-s1");

    gw.state.lock().unwrap().bridge_search_enabled = false;
    let stock_search =
        crate::native_gateway::search_messages(&state, &cfg, "agent-remote-work", "fallback phrase")
            .await
            .expect("stock search_messages fallback");
    assert!(stock_search.supported);
    assert_eq!(stock_search.hits.len(), 1);
    assert_eq!(stock_search.hits[0].session_id, "remote-s2");

    // 4. Sub-agent inspection (live + bridge historical merge) and steer over HostLink.
    let subagents = crate::native_gateway::list_session_subagents_native(
        &state,
        &cfg,
        "agent-remote-work",
        "remote-s1",
    )
    .await
    .expect("list_session_subagents_native");
    assert_eq!(subagents["supported"], true);
    let sub_ids: Vec<&str> = subagents["subagents"]
        .as_array()
        .expect("subagents array")
        .iter()
        .filter_map(|s| s.get("subagentId").and_then(Value::as_str))
        .collect();
    assert!(sub_ids.contains(&"sub-live-1"), "{sub_ids:?}");
    assert!(sub_ids.contains(&"sub-hist-1"), "{sub_ids:?}");

    let steered = crate::native_gateway::steer_subagent_native(
        &state,
        &cfg,
        "agent-remote-work",
        "remote-s1",
        "sub-live-1",
        "focus on error logs",
    )
    .await
    .expect("steer_subagent_native");
    assert_eq!(steered["status"], "accepted");
    assert_eq!(steered["subagentId"], "sub-live-1");

    // 5. Push automatic continuation turn (`message.start` with `origin: "automation"`),
    //    mid-turn `clarify.request`, and live compaction (`compacting` -> `compacted`).
    let _ = gw.ws_push_tx.send(
        json!({
            "jsonrpc": "2.0",
            "method": "event",
            "params": {
                "type": "message.start",
                "session_id": "remote-s1",
                "seq": 1,
                "replay_epoch": "remote-epoch-1",
                "execution_generation": 8,
                "admission_id": "auto-1",
                "payload": {
                    "origin": "automation",
                    "display_kind": "async_delegation_complete",
                    "text": "Sub-agent finished inspecting logs.",
                }
            }
        })
        .to_string(),
    );

    // Wait for `iris://session-turn` (automatic continuation), then subscribe to its run
    // so live frames (including `clarify.request`) stream out on `iris://run-event`.
    let mut saw_automation_turn = false;
    let turn_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !saw_automation_turn {
        let now = tokio::time::Instant::now();
        assert!(now < turn_deadline, "timed out waiting for iris://session-turn");
        if let Ok(Ok(ev)) = tokio::time::timeout(turn_deadline - now, events_rx.recv()).await {
            if ev.event == "iris://session-turn"
                && ev.payload.get("origin").and_then(Value::as_str) == Some("automation")
                && ev.payload.get("runId").and_then(Value::as_str) == Some("adm_auto-1")
            {
                saw_automation_turn = true;
            }
        }
    }
    link.subscribe("adm_auto-1", false)
        .await
        .expect("subscribe remote automation run");

    let _ = gw.ws_push_tx.send(
        json!({
            "jsonrpc": "2.0",
            "method": "event",
            "params": {
                "type": "clarify.request",
                "session_id": "remote-s1",
                "seq": 2,
                "replay_epoch": "remote-epoch-1",
                "execution_generation": 8,
                "admission_id": "auto-1",
                "payload": {
                    "prompt_id": "clarify-1",
                    "execution_generation": 8,
                    "question": "Deploy to staging?",
                    "choices": ["Yes", "No"],
                }
            }
        })
        .to_string(),
    );
    let _ = gw.ws_push_tx.send(
        json!({
            "jsonrpc": "2.0",
            "method": "event",
            "params": {
                "type": "status.update",
                "session_id": "remote-s1",
                "seq": 3,
                "replay_epoch": "remote-epoch-1",
                "execution_generation": 8,
                "admission_id": "auto-1",
                "payload": {
                    "kind": "compacting",
                    "text": "Compacting conversation...",
                }
            }
        })
        .to_string(),
    );
    let _ = gw.ws_push_tx.send(
        json!({
            "jsonrpc": "2.0",
            "method": "event",
            "params": {
                "type": "status.update",
                "session_id": "remote-s1",
                "seq": 4,
                "replay_epoch": "remote-epoch-1",
                "execution_generation": 8,
                "admission_id": "auto-1",
                "payload": {
                    "kind": "compacted",
                    "text": "Context compacted.",
                }
            }
        })
        .to_string(),
    );

    let mut saw_clarify = false;
    let mut saw_compacting = false;
    let mut saw_compacted = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !(saw_clarify && saw_compacting && saw_compacted) {
        let now = tokio::time::Instant::now();
        assert!(
            now < deadline,
            "missing live remote events: clarify={saw_clarify} compacting={saw_compacting} compacted={saw_compacted}"
        );
        if let Ok(Ok(ev)) = tokio::time::timeout(deadline - now, events_rx.recv()).await {
            if ev.event == "iris://run-event"
                && ev
                    .payload
                    .pointer("/frame/json/event")
                    .and_then(Value::as_str)
                    == Some("clarify.request")
            {
                saw_clarify = true;
            }
            if ev.event == "iris://session-compaction" {
                match ev.payload.get("state").and_then(Value::as_str) {
                    Some("running") => saw_compacting = true,
                    Some("completed") => saw_compacted = true,
                    _ => {}
                }
            }
        }
    }

    // Respond to the mid-turn clarify question over HostLink.
    link.respond("adm_auto-1", "clarify", "clarify-1", Some(8), "Yes")
        .await
        .expect("clarify.respond over remote HostLink");

    // 6. Full job run history over native-http `/api/cron/jobs/{id}/runs`.
    let job_runs =
        crate::native_gateway::list_job_runs(&state, &cfg, "agent-remote-work", "job-daily")
            .await
            .expect("list_job_runs");
    assert!(job_runs.supported);
    assert_eq!(job_runs.runs.len(), 1);
    assert_eq!(
        job_runs.runs[0].session_id.as_deref(),
        Some("sess-cron-remote-1")
    );

    // Verify ONE shared remote WSS socket handled all RPCs & events, with zero `:8642` traffic.
    let st = gw.state.lock().unwrap();
    assert_eq!(st.ws_connections, 1);
    assert!(st.rpc_calls.iter().any(|(m, p)| {
        m == "clarify.respond"
            && p.get("prompt_id").and_then(Value::as_str) == Some("clarify-1")
            && p.get("answer").and_then(Value::as_str) == Some("Yes")
            && p.get("profile").and_then(Value::as_str) == Some("work")
    }));
    assert!(st.rpc_calls.iter().any(|(m, p)| {
        m == "subagent.steer"
            && p.get("subagent_id").and_then(Value::as_str) == Some("sub-live-1")
            && p.get("profile").and_then(Value::as_str) == Some("work")
    }));
    assert_eq!(canary_hits.load(Ordering::SeqCst), 0);
    canary_task.abort();
}

#[tokio::test]
async fn remote_native_workspace_files_secret_rules_capabilities_and_honest_voice_refusal() {
    let token = "remote-files-token-456";
    let gw = MockRemoteGateway::start(token).await;
    let dir = tempfile::tempdir().expect("tempdir");
    let mut state = crate::media_stream::tests::fixture(&dir, &gw.remote_hostname_url);
    let cfg = remote_native_fixture_config(&gw.remote_hostname_url, None);
    crate::config::save_config(&state.config_path, &cfg).expect("save fixture config");
    *state.config.write().unwrap() = cfg.clone();

    let secrets: Arc<dyn SecretStore> =
        Arc::new(MemorySecretStore::new().with_secret("iris:host:remote-native", token));
    state.gateway = Arc::new(crate::gateway::GatewayClient::with_test_http(
        Arc::clone(&secrets),
        gw.remote_https_client(),
    ));

    // 1. Remote file preview & folder listing use HTTPS + X-Hermes-Session-Token + ?profile=work.
    let preview = crate::workspace_files::preview_file(
        &state.gateway,
        &cfg,
        "agent-remote-work",
        "/srv/app/README.md",
        Some("/srv/app"),
    )
    .await
    .expect("remote preview_file");
    assert_eq!(preview.status, "ok", "{preview:?}");
    assert_eq!(preview.content.as_deref(), Some("hello from remote workspace"));
    assert!(!preview.local);

    let listing = crate::workspace_files::list_dir(
        &state.gateway,
        &cfg,
        "agent-remote-work",
        "/srv/app",
    )
    .await
    .expect("remote list_dir");
    assert_eq!(listing.status, "ok", "{listing:?}");
    assert!(!listing.local);
    assert_eq!(listing.entries.len(), 1);
    assert_eq!(listing.entries[0].name, "README.md");

    // Verify wire auth: X-Hermes-Session-Token + ?profile=work, NEVER Authorization: Bearer or /p/.
    {
        let st = gw.state.lock().unwrap();
        let read_req = st
            .http_requests
            .iter()
            .find(|r| r.target.starts_with("/api/iris/fs/read"))
            .expect("fs/read request");
        assert!(read_req.target.contains("profile=work"), "{}", read_req.target);
        assert!(!read_req.target.starts_with("/p/"), "{}", read_req.target);
        assert_eq!(
            read_req
                .headers
                .get(&SESSION_TOKEN_HEADER.to_ascii_lowercase())
                .map(String::as_str),
            Some(token)
        );
        assert!(!read_req.headers.contains_key("authorization"));
    }

    // 2. SecretRule blocks secret paths client-side BEFORE hitting the remote gateway.
    let reqs_before = gw.state.lock().unwrap().http_requests.len();
    let denied_env = crate::workspace_files::preview_file(
        &state.gateway,
        &cfg,
        "agent-remote-work",
        "/srv/app/.env",
        Some("/srv/app"),
    )
    .await
    .expect("secret preview_file returns denied outcome");
    assert_eq!(denied_env.status, "denied");
    let denied_ssh = crate::workspace_files::list_dir(
        &state.gateway,
        &cfg,
        "agent-remote-work",
        "/home/user/.ssh",
    )
    .await
    .expect("secret list_dir returns denied outcome");
    assert_eq!(denied_ssh.status, "denied");
    assert_eq!(
        gw.state.lock().unwrap().http_requests.len(),
        reqs_before,
        "secret paths must be refused client-side with zero network requests"
    );

    // 3. RemoteNative attachment capabilities report local=false, real bridge uploads, and native steer/vision.
    let caps = crate::attachment_commands::attachments_capabilities_inner(&state, "agent-remote-work")
        .await
        .expect("attachments_capabilities");
    assert!(!caps.local);
    assert!(caps.reachable);
    assert!(caps.bridge);
    assert!(caps.uploads);
    assert!(caps.project_files);
    assert!(caps.vision_lookup);
    assert!(caps.steer_attachments);

    // 4. Plain http:// RemoteNative host is refused in GatewayClient before sending any token.
    let plain_cfg = remote_native_fixture_config("http://remote-gw.test:9120", None);
    let plain_err = state
        .gateway
        .agent_call_raw(&plain_cfg, "agent-remote-work", reqwest::Method::GET, "/api/iris/fs/tree", &[])
        .await
        .unwrap_err();
    assert!(
        plain_err.to_string().contains("https://"),
        "expected https:// refusal, got: {plain_err}"
    );

    // 5. Voice calls fail honestly on RemoteNative hosts.
    let voice_err = crate::voice::voice_live_inner(&state, "agent-remote-work", "status", None)
        .await
        .unwrap_err();
    assert!(
        voice_err.contains("remote native"),
        "expected clear remote native voice message, got: {voice_err}"
    );
}

#[tokio::test]
async fn remote_native_test_connection_performs_full_ws_handshake_bridge_probe_and_status() {
    let token = "test-conn-token-789";
    let gw = MockRemoteGateway::start(token).await;
    let secrets = MemorySecretStore::new().with_secret("iris:host:remote-native", token);
    let cfg = remote_native_fixture_config(&gw.base_url, None);

    // 1. Full happy path: ticket mint -> WSS /api/ws -> runtime.describe -> bridge probe -> /api/status.
    let ready = crate::workspace_settings::probe_remote_native_connection_with(
        &gw.tls.trusted_http,
        &secrets,
        &cfg,
        &gw.base_url,
        None,
        Some("host-remote-native"),
        Some(gw.tls.trusted_ws_connector.clone()),
    )
    .await;
    assert_eq!(
        ready.outcome,
        crate::workspace_settings::ConnectionOutcome::NativeReady,
        "{ready:?}"
    );
    assert_eq!(ready.transport_mode, "native");
    assert!(ready.token_checked);
    assert_eq!(ready.version.as_deref(), Some("0.14.0-remote"));
    assert_eq!(ready.profiles, vec!["ops", "work"]);
    assert_eq!(ready.bridge_installed, Some(true));
    assert_eq!(ready.bridge_version.as_deref(), Some("0.12.0"));
    assert!(ready.message.contains("ops, work"), "{}", ready.message);
    assert!(ready.message.contains("Bridge v0.12.0"), "{}", ready.message);
    assert_eq!(gw.state.lock().unwrap().ws_connections, 1);

    // 2. Bridge not installed (-32601) still reports NativeReady with bridge_installed = Some(false).
    gw.state.lock().unwrap().bridge_approvals_installed = false;
    let no_bridge = crate::workspace_settings::probe_remote_native_connection_with(
        &gw.tls.trusted_http,
        &secrets,
        &cfg,
        &gw.base_url,
        None,
        Some("host-remote-native"),
        Some(gw.tls.trusted_ws_connector.clone()),
    )
    .await;
    assert_eq!(
        no_bridge.outcome,
        crate::workspace_settings::ConnectionOutcome::NativeReady
    );
    assert_eq!(no_bridge.bridge_installed, Some(false));
    assert_eq!(no_bridge.bridge_version, None);
    assert!(
        no_bridge.message.contains("Bridge plugin not installed"),
        "{}",
        no_bridge.message
    );

    // 3. Gateway reports gateway_running: false -> Degraded.
    gw.state.lock().unwrap().status_gateway_running = false;
    let degraded = crate::workspace_settings::probe_remote_native_connection_with(
        &gw.tls.trusted_http,
        &secrets,
        &cfg,
        &gw.base_url,
        None,
        Some("host-remote-native"),
        Some(gw.tls.trusted_ws_connector.clone()),
    )
    .await;
    assert_eq!(
        degraded.outcome,
        crate::workspace_settings::ConnectionOutcome::Degraded
    );
    gw.state.lock().unwrap().status_gateway_running = true;

    // 4. Server negotiates wrong WS subprotocol -> NativeUnsupportedUseHttp.
    gw.state.lock().unwrap().ws_subprotocol_override = Some("other-proto".into());
    let wrong_proto = crate::workspace_settings::probe_remote_native_connection_with(
        &gw.tls.trusted_http,
        &secrets,
        &cfg,
        &gw.base_url,
        None,
        Some("host-remote-native"),
        Some(gw.tls.trusted_ws_connector.clone()),
    )
    .await;
    assert_eq!(
        wrong_proto.outcome,
        crate::workspace_settings::ConnectionOutcome::NativeUnsupportedUseHttp,
        "{wrong_proto:?}"
    );
    gw.state.lock().unwrap().ws_subprotocol_override = None;

    // 5. Invalid token (401), webapp disabled (404), redirect (307), and plain http://.
    let bad_tok = crate::workspace_settings::probe_remote_native_connection_with(
        &gw.tls.trusted_http,
        &secrets,
        &cfg,
        &gw.base_url,
        Some("wrong-token"),
        Some("host-remote-native"),
        Some(gw.tls.trusted_ws_connector.clone()),
    )
    .await;
    assert_eq!(
        bad_tok.outcome,
        crate::workspace_settings::ConnectionOutcome::TokenRejected
    );

    gw.state.lock().unwrap().ticket_fault = TicketFault::Status(404);
    let no_webapp = crate::workspace_settings::probe_remote_native_connection_with(
        &gw.tls.trusted_http,
        &secrets,
        &cfg,
        &gw.base_url,
        None,
        Some("host-remote-native"),
        Some(gw.tls.trusted_ws_connector.clone()),
    )
    .await;
    assert_eq!(
        no_webapp.outcome,
        crate::workspace_settings::ConnectionOutcome::NativeUnsupportedUseHttp
    );

    let plain = crate::workspace_settings::probe_remote_native_connection_with(
        &gw.tls.trusted_http,
        &secrets,
        &cfg,
        "http://remote-gw.example:9120",
        Some(token),
        None,
        None,
    )
    .await;
    assert_eq!(
        plain.outcome,
        crate::workspace_settings::ConnectionOutcome::InvalidUrl
    );
}

#[tokio::test]
async fn remote_native_strictly_rejects_local_only_os_operations() {
    // Create a real local temp Hermes home with a profile to prove RemoteNative NEVER reads it.
    let fake_home = tempfile::tempdir().expect("temp hermes home");
    std::fs::create_dir_all(fake_home.path().join("profiles").join("local-secret-profile"))
        .expect("create fake profile dir");
    std::fs::write(fake_home.path().join("state.db"), b"sqlite").expect("create fake state.db");

    let cfg = remote_native_fixture_config(
        "https://remote-gw.example:9120",
        Some(fake_home.path().display().to_string()),
    );
    let remote_host = &cfg.hosts[0];
    assert_eq!(remote_host.transport_mode(), HostTransportMode::RemoteNative);

    // 1. Local hermesHome profile discovery is strictly refused for non-loopback hosts.
    let suggestions = crate::workspace_settings::profile_suggestions(remote_host);
    assert_eq!(suggestions.source, "none");
    assert!(
        suggestions.profiles.is_empty(),
        "remote host must never read local hermes_home: {:?}",
        suggestions.profiles
    );

    // 2. Local state.db lookup is strictly refused for non-loopback hosts.
    assert!(
        crate::gateway::local_state_db_path(remote_host, &cfg.agents[0]).is_none(),
        "remote host must never resolve a local state.db path"
    );

    // 3. Local gateway restart & one-click local bridge install are strictly refused.
    let dir = tempfile::tempdir().expect("state dir");
    let state = crate::media_stream::tests::fixture(&dir, "https://remote-gw.example:9120");
    let restart_err = state
        .deploy
        .restart_local_gateway(
            &cfg,
            Some("host-remote-native"),
            &state.gateway,
            &state.links,
            None,
        )
        .await
        .unwrap_err();
    assert!(
        restart_err.contains("only available for gateways on this computer"),
        "{restart_err}"
    );
    let install_err = state
        .deploy
        .install_local_bridge_plugin(
            &cfg,
            Some("host-remote-native"),
            &state.gateway,
            &state.links,
            None,
        )
        .await
        .unwrap_err();
    assert!(
        install_err.contains("only available for gateways on this computer"),
        "{install_err}"
    );

    // 4. Local OS file-manager reveal & local file open are strictly refused.
    let reveal_err = crate::workspace_files::open_folder_in_file_manager(
        &cfg,
        "agent-remote-work",
        fake_home.path().to_str().unwrap(),
        None,
        None,
    )
    .unwrap_err();
    assert!(reveal_err.contains("this computer"), "{reveal_err}");

    let open_err = crate::inline_media::open_local_file(
        &cfg,
        "agent-remote-work",
        fake_home.path().join("state.db").to_str().unwrap(),
    )
    .unwrap_err();
    assert!(open_err.contains("this computer"), "{open_err}");
}

#[tokio::test]
async fn remote_native_host_rename_and_token_update_keep_live_run_controllable() {
    let token = "live-run-token-1";
    let gw = MockRemoteGateway::start(token).await;
    let dir = tempfile::tempdir().expect("tempdir");
    let mut state = crate::media_stream::tests::fixture(&dir, &gw.remote_hostname_url);
    let cfg = remote_native_fixture_config(&gw.remote_hostname_url, None);
    crate::config::save_config(&state.config_path, &cfg).expect("save fixture config");
    *state.config.write().unwrap() = cfg.clone();

    let secrets: Arc<dyn SecretStore> =
        Arc::new(MemorySecretStore::new().with_secret("iris:host:remote-native", token));
    state.gateway = Arc::new(crate::gateway::GatewayClient::with_test_http(
        Arc::clone(&secrets),
        gw.remote_https_client(),
    ));
    let dialer = gw.trusted_dialer("iris:host:remote-native", Arc::clone(&secrets));
    state.links = Arc::new(SessionLinks::with_spec_dialer_factory(
        EventEmitter::for_channel(state.web_events.clone()),
        Arc::new(move |_| Arc::clone(&dialer) as Arc<dyn HostDialer>),
    ));

    // 1. Start a live turn on the RemoteNative host.
    let link = state
        .links
        .link(&cfg, "agent-remote-work")
        .expect("RemoteNative link");
    let (run_id, status) = link
        .send_turn("remote-s1", "hello", Vec::new(), None, "sub-rename-1")
        .await
        .expect("send_turn");
    assert_eq!(run_id, "adm_live-adm-1");
    assert!(
        matches!(status.as_str(), "queued" | "running"),
        "unexpected initial run status: {status}"
    );
    assert_eq!(gw.state.lock().unwrap().ws_connections, 1);

    // 2. Rename the host (same URL, mode, secret_ref, hermes_home): must keep live link + run!
    let renamed = crate::workspace_settings::update_host_checked(
        &state,
        "host-remote-native",
        &HostInput {
            name: "Remote Native Renamed".into(),
            base_url: gw.remote_hostname_url.clone(),
            session_connection: Some("native".into()),
            ..Default::default()
        },
        |_| Ok::<(), ()>(()),
    )
    .expect("check allowed")
    .expect("rename saved");
    assert!(renamed
        .hosts
        .iter()
        .any(|h| h.id == "host-remote-native" && h.name == "Remote Native Renamed"));

    // 3. Updating or clearing a token also keeps the live link + active run intact.
    crate::workspace_settings::set_host_token_inner(
        &state,
        "host-remote-native",
        token,
        Some(&gw.remote_hostname_url),
    )
    .expect("set_host_token_inner");

    // 4. Stopping the active run via a fresh lookup against the updated config still works!
    let updated_cfg = state.snapshot_config().expect("snapshot updated config");
    let link_after = state
        .links
        .link_of_run(&updated_cfg, "agent-remote-work", &run_id)
        .expect("run link after rename");
    link_after
        .stop(&run_id)
        .await
        .expect("stop_run must succeed after non-transport host rename & token save");
    assert_eq!(
        gw.state.lock().unwrap().ws_connections,
        1,
        "rename & token save must not tear down or re-dial the live socket"
    );
    assert!(gw
        .state
        .lock()
        .unwrap()
        .rpc_calls
        .iter()
        .any(|(m, _)| m == "session.interrupt" || m == "prompt.cancel"));

    // 5. Switching the host to LegacyHttpApi DOES tear down and close the old HostLink.
    crate::workspace_settings::update_host_checked(
        &state,
        "host-remote-native",
        &HostInput {
            name: "Remote Native Renamed".into(),
            base_url: gw.remote_hostname_url.clone(),
            session_connection: Some("api".into()),
            ..Default::default()
        },
        |_| Ok::<(), ()>(()),
    )
    .expect("check allowed")
    .expect("switch to api saved");
    let deadline = Instant::now() + Duration::from_secs(3);
    while gw.ws_active_connections.load(Ordering::SeqCst) > 0 {
        assert!(
            Instant::now() < deadline,
            "switching to api mode did not close old HostLink socket"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn remote_native_shutdown_during_inflight_dial_closes_socket_and_never_stores_it() {
    struct GatedDialer {
        inner: Arc<RemoteNativeDialer>,
        entered: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
    }

    impl HostDialer for GatedDialer {
        fn dial_ws(&self) -> crate::session_link::ticket_client::DialWsFuture {
            let inner = Arc::clone(&self.inner);
            let entered = Arc::clone(&self.entered);
            let release = Arc::clone(&self.release);
            Box::pin(async move {
                entered.notify_one();
                release.notified().await;
                inner.dial_ws().await
            })
        }

        fn mint_http(
            &self,
            profile: Option<String>,
        ) -> crate::session_link::ticket_client::MintHttpFuture {
            let inner = Arc::clone(&self.inner);
            Box::pin(async move { inner.mint_http(profile).await })
        }

        fn invalidate_channel(&self) {
            self.inner.invalidate_channel();
        }

        fn probe_succeeded(&self) -> bool {
            self.inner.probe_succeeded()
        }

        fn transport_kind(&self) -> crate::session_link::ticket_client::NativeTransportKind {
            self.inner.transport_kind()
        }

        fn tls_connector(&self) -> Option<tokio_tungstenite::Connector> {
            self.inner.tls_connector()
        }
    }

    let token = "shutdown-race-token";
    let gw = MockRemoteGateway::start(token).await;
    let secrets = Arc::new(MemorySecretStore::new().with_secret("iris:host:remote", token));
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let gated = Arc::new(GatedDialer {
        inner: gw.trusted_dialer("iris:host:remote", secrets),
        entered: Arc::clone(&entered),
        release: Arc::clone(&release),
    });

    let (tx, _rx) = broadcast::channel(16);
    let host_link = Arc::new(HostLink::new(
        "host-remote-race",
        None,
        EventEmitter::for_channel(tx),
        gated,
    ));

    // Start dial in background; wait until connection() holds self.conn and is inside dial_ws().
    let dial_task = tokio::spawn({
        let link = Arc::clone(&host_link);
        async move { link.ensure_connected().await }
    });
    entered.notified().await;

    // Trigger shutdown() while dial is in flight (try_lock on self.conn misses), then let dial finish.
    host_link.shutdown();
    release.notify_one();

    let res = dial_task.await.expect("dial task joined");
    assert!(
        matches!(res, Err(LinkError::Closed)),
        "stopped link must reject completed dial with LinkError::Closed, got {res:?}"
    );
    assert!(!host_link.is_connected());

    // The newly opened server-side WebSocket MUST be closed promptly (never left alive on a stopped link).
    let deadline = Instant::now() + Duration::from_secs(3);
    while gw.ws_active_connections.load(Ordering::SeqCst) > 0 {
        assert!(
            Instant::now() < deadline,
            "stopped link left a live WebSocket open on the mock server"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
